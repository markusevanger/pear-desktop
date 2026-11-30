import { createRenderer } from '@/utils';

import { BeatTracker, beatsPerLoop, frameAt, nextState, phaseAligned, stepWarp, TempoLock, type DanceState } from './beat';

import type { DancerManifest, DancersConfig } from './types';
import type { RendererContext } from '@/types/contexts';

// Dancers bottom-right, just above the progress bar (or wherever they were dragged),
// stepping through their spritesheets in time with the music. Sheets load lazily: only for
// dancers that are switched on.

const BASS_LOW_HZ = 40;
const BASS_HIGH_HZ = 160;
const IDLE_POLL_MS = 500;

type Dancer = {
  manifest: DancerManifest;
  el: HTMLElement;
  cumulative: number[]; // end of each frame within the loop, 0..1
  loopSeconds: number;
  frame: number;
  /** Position in the dance, in loops (fractional). Integers are the rest pose (frame 0). */
  position: number;
  /** Loop-time fractions where steps land; warp rebuilt when the loop's beat span changes. */
  stepTimes: number[];
  warp: { span: number; at: (beat: number) => number } | null;
  loaded: boolean;
  url: string | null;
};

const state = {
  ctx: null as RendererContext<DancersConfig> | null,
  config: null as DancersConfig | null,
  manifests: null as DancerManifest[] | null,
  dancers: new Map<string, Dancer>(),
  stage: null as HTMLElement | null,
  analyser: null as AnalyserNode | null,
  source: null as MediaElementAudioSourceNode | null,
  bins: null as Float32Array<ArrayBuffer> | null,
  tracker: new BeatTracker(),
  frame: 0,
  idle: 0,
  dance: 'resting' as DanceState,
  songBpm: null as number | null,
  silentSince: 0,
  booting: false,
  groupBeats: 0,
  /** Re-align the beat count to the audio at the next confident moment (lock, swap, resume). */
  alignPending: true,
  tempoLock: new TempoLock(),
  lastSrc: '',
  lastTick: 0,
  lastReadout: 0,
  running: false,
};

// Cached: a document-wide querySelector per frame was a measurable cost on big pages.
let videoEl: HTMLVideoElement | null = null;
const video = () => (videoEl?.isConnected ? videoEl : (videoEl = document.querySelector('video')));
let layoutEl: Element | null = null;
const appLayout = () => (layoutEl?.isConnected ? layoutEl : (layoutEl = document.querySelector('ytmusic-app-layout')));

const stage = () => {
  if (state.stage?.isConnected) return state.stage;
  const el = document.createElement('div');
  el.className = 'pear-dancers';
  document.body.append(el);
  state.stage = el;
  return el;
};

// Dancers that are switched on get an element; their sheet is fetched on first need.
const syncDancers = async () => {
  if (!state.config || !state.ctx) return;
  state.manifests ??= (await state.ctx.ipc.invoke('dancers:list')) as DancerManifest[];
  const wanted = new Set(state.config.active);
  for (const [name, dancer] of state.dancers) {
    if (wanted.has(name)) continue;
    dancer.el.remove();
    if (dancer.url) URL.revokeObjectURL(dancer.url);
    state.dancers.delete(name);
  }
  for (const manifest of state.manifests) {
    if (!wanted.has(manifest.name) || state.dancers.has(manifest.name)) continue;
    const delays = manifest.delaysCs.map((cs) => (cs > 1 ? cs : 10));
    const total = delays.reduce((a, b) => a + b, 0);
    let acc = 0;
    const el = document.createElement('div');
    el.className = 'pear-dancer';
    el.title = manifest.name;
    makeDraggable(el, manifest.name);
    stage().append(el);
    const cumulative = delays.map((d) => (acc += d) / total);
    state.dancers.set(manifest.name, {
      manifest,
      el,
      cumulative,
      loopSeconds: total / 100,
      frame: -1,
      position: 0,
      // A step frame's start time within the loop (the moment the foot lands).
      stepTimes: (manifest.steps ?? []).map((f) => (f > 0 ? cumulative[f - 1] : 0)),
      warp: null,
      loaded: false,
      url: null,
    });
  }
  layout();
  for (const dancer of state.dancers.values()) void loadSheet(dancer);
};

const layout = () => {
  const size = state.config?.size ?? 80;
  for (const dancer of state.dancers.values()) {
    const m = dancer.manifest;
    const scale = size / m.frameHeight;
    const rows = Math.ceil(m.frames / m.cols);
    Object.assign(dancer.el.style, {
      width: `${m.frameWidth * scale}px`,
      height: `${size}px`,
      backgroundSize: `${m.cols * m.frameWidth * scale}px ${rows * m.frameHeight * scale}px`,
    });
    dancer.frame = -1; // force a reposition at the new scale
    place(dancer.el, state.config?.positions?.[dancer.manifest.name]);
  }
};

// A dragged dancer is fixed at its saved spot (fractions of the window, kept on screen);
// the others stay in the default row.
const place = (el: HTMLElement, spot?: { x: number; y: number }) => {
  if (!spot) {
    Object.assign(el.style, { position: '', left: '', top: '' });
    return;
  }
  const maxX = Math.max(0, innerWidth - el.offsetWidth);
  const maxY = Math.max(0, innerHeight - el.offsetHeight);
  Object.assign(el.style, {
    position: 'fixed',
    left: `${Math.min(maxX, Math.max(0, spot.x * innerWidth))}px`,
    top: `${Math.min(maxY, Math.max(0, spot.y * innerHeight))}px`,
  });
};

// Free drag: pick a dancer up anywhere, drop it anywhere; the spot is saved on drop.
const makeDraggable = (el: HTMLElement, name: string) => {
  el.addEventListener('pointerdown', (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    el.setPointerCapture(down.pointerId);
    const rect = el.getBoundingClientRect();
    const dx = down.clientX - rect.left;
    const dy = down.clientY - rect.top;
    el.classList.add('dragging');
    const move = (e: PointerEvent) =>
      place(el, { x: (e.clientX - dx) / innerWidth, y: (e.clientY - dy) / innerHeight });
    const drop = () => {
      el.classList.remove('dragging');
      el.removeEventListener('pointermove', move);
      const box = el.getBoundingClientRect();
      const positions = { ...state.config?.positions, [name]: { x: box.left / innerWidth, y: box.top / innerHeight } };
      void state.ctx?.setConfig({ positions });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', drop, { once: true });
    el.addEventListener('pointercancel', drop, { once: true });
  });
};

const onResize = () => layout();

const loadSheet = async (dancer: Dancer) => {
  if (dancer.loaded || !state.ctx) return;
  dancer.loaded = true;
  const bytes = (await state.ctx.ipc.invoke('dancers:sprite', dancer.manifest.name)) as Uint8Array | null;
  if (!bytes) return;
  dancer.url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/webp' }));
  dancer.el.style.backgroundImage = `url("${dancer.url}")`;
};

// Bass energy as linear power. The analyser's byte/dB data is log-compressed: over sustained
// bass a kick only nudges it ~10%, which drowns kicks. In linear power a kick is a big jump.
const bassEnergy = () => {
  const { analyser, bins } = state;
  if (!analyser || !bins) return 0;
  analyser.getFloatFrequencyData(bins);
  const binHz = analyser.context.sampleRate / 2 / bins.length;
  let sum = 0;
  for (let b = Math.floor(BASS_LOW_HZ / binHz); b <= Math.ceil(BASS_HIGH_HZ / binHz); b++) {
    sum += 10 ** (bins[b] / 10); // dB -> power
  }
  return sum;
};

// Speed is constant: a neutral tempo until TempoLock locks the song's tempo, then the song's,
// switched instantly (and again only if the song noticeably changes tempo). No nudging onto
// the beat and no catch-up moves: any of those reads as speeding up/slowing down.
// Short quiet moments keep dancing; only this much continuous silence makes them rest.
const REST_AFTER_SILENCE_MS = 1500;
const NEUTRAL_BPM = 120; // group tempo until the song's tempo locks

// Boot intro: while the boot animation runs, dancers line up under its equalizer (above the
// boot screen) and dance along; when it starts to dissolve they fly to their real spots.
const BOOT_ROW_OFFSET = 120; // px below the window centre
const BOOT_FLY_MS = 750;
const BOOT_FLY_STAGGER = 90;
const BOOT_SCALE = 0.6; // smaller during boot, growing to full size as they fly
const BOOT_MAX_WAIT_MS = 12000;
const EASE_GEORG = 'cubic-bezier(0.23, 0.82, 0.38, 1.01)';

const bootIntro = () => {
  const el = stage();
  const dancers = [...state.dancers.values()];
  if (!dancers.length || !document.getElementById('pear-boot-animation')) return;
  state.booting = true;
  el.classList.add('booting');

  // Offset each dancer from its real spot to a centred row, smaller (transform only, so its
  // saved position and layout stay untouched). Scaled from the feet.
  const rects = dancers.map((d) => d.el.getBoundingClientRect());
  const gap = 8;
  const total = rects.reduce((sum, r) => sum + r.width * BOOT_SCALE, 0) + gap * (rects.length - 1);
  let x = (innerWidth - total) / 2;
  const top = innerHeight / 2 + BOOT_ROW_OFFSET;
  dancers.forEach((d, i) => {
    const r = rects[i];
    // Where the scaled box would sit with no translation (origin: bottom centre).
    const scaledLeft = r.left + (r.width * (1 - BOOT_SCALE)) / 2;
    const scaledTop = r.top + r.height * (1 - BOOT_SCALE);
    d.el.style.transformOrigin = '50% 100%';
    d.el.style.transform = `translate(${x - scaledLeft}px, ${top - scaledTop}px) scale(${BOOT_SCALE})`;
    x += r.width * BOOT_SCALE + gap;
  });

  let flown = false;
  const fly = () => {
    if (flown) return;
    flown = true;
    document.removeEventListener('pear-boot:exit', fly);
    dancers.forEach((d, i) => {
      const from = d.el.style.transform;
      d.el.style.transform = '';
      const done = () => {
        d.el.style.transformOrigin = '';
        if (i === dancers.length - 1) {
          state.booting = false;
          el.classList.remove('booting');
        }
      };
      d.el
        .animate([{ transform: from }, { transform: 'none' }], {
          duration: BOOT_FLY_MS,
          delay: i * BOOT_FLY_STAGGER,
          easing: EASE_GEORG,
          fill: 'backwards',
        })
        .finished.then(done, done);
    });
  };
  document.addEventListener('pear-boot:exit', fly);
  // If the boot screen is already gone, or never announces, don't leave them stranded.
  window.setTimeout(fly, BOOT_MAX_WAIT_MS);
  if (!document.getElementById('pear-boot-animation')) fly();
};

const showFrame = (dancer: Dancer) => {
  const frame = frameAt(dancer.cumulative, dancer.position);
  if (frame === dancer.frame) return;
  dancer.frame = frame;
  const m = dancer.manifest;
  const scale = (state.config?.size ?? 80) / m.frameHeight;
  const x = (frame % m.cols) * m.frameWidth * scale;
  const y = Math.floor(frame / m.cols) * m.frameHeight * scale;
  dancer.el.style.backgroundPosition = `-${x}px -${y}px`;
};

// Each dancer keeps its own position and only changes speed (and gets nudged onto the beat),
// so switching between states never makes it jump frames.
//   dancing   music playing: one constant speed per song (TempoLock), switched instantly
//   resting   1.5s+ of silence: holds its current frame
//   paused    holds its current frame, plus the paused look (CSS: dimmed, "z z")
const tick = (now: number) => {
  state.frame = 0;
  if (!state.running) return;
  const dt = state.lastTick ? Math.min(0.1, (now - state.lastTick) / 1000) : 0;
  state.lastTick = now;
  const playing = video()?.paused === false;
  state.tracker.update(now / 1000, playing ? bassEnergy() : 0, playing);
  // Silence only counts after it has lasted a while.
  if (playing && state.tracker.silent) state.silentSince ||= now;
  else state.silentSince = 0;
  const longSilence = state.silentSince > 0 && now - state.silentSince > REST_AFTER_SILENCE_MS;
  // During the boot intro they dance along regardless of playback.
  const wasDancing = state.dance === 'dancing';
  state.dance = state.booting ? 'dancing' : nextState({ silent: longSilence }, playing);
  if (state.dance === 'dancing' && !wasDancing) state.alignPending = true;
  if (playing) {
    const bpm = state.tempoLock.update(now / 1000, state.tracker);
    if (bpm !== state.songBpm) state.alignPending = true;
    state.songBpm = bpm;
  }
  const el = stage();
  // Attribute writes only on change: each one is a DOM mutation YTM's observers and
  // the style engine react to, and this runs every frame.
  if (el.dataset.state !== state.dance) el.dataset.state = state.dance;
  const fullscreen = !!appLayout()?.hasAttribute('player-fullscreened');
  if (fullscreen !== 'fullscreen' in el.dataset) el.toggleAttribute('data-fullscreen', fullscreen);
  // Live readout for inspecting/tuning (tempo, beat confidence, loudness), twice a second.
  if (now - state.lastReadout > 500) {
    state.lastReadout = now;
    Object.assign(el.dataset, {
      bpm: String(Math.round(state.tracker.bpm)),
      songBpm: state.songBpm === null ? 'unlocked' : String(Math.round(state.songBpm)),
      confidence: state.tracker.confidence.toFixed(2),
      level: state.tracker.level.toFixed(2),
      periodicity: state.tracker.periodicity.toFixed(2),
    });
  }

  // One shared beat count for the whole group; each dancer's detected steps are snapped to its
  // beats (stepWarp), so everyone lands their steps on the same beats. It runs at the locked song
  // tempo, or a neutral 120 BPM until the tempo locks, and stands still when resting/paused.
  const groupBpm = state.songBpm ?? NEUTRAL_BPM;
  if (state.dance === 'dancing') {
    const before = state.groupBeats;
    state.groupBeats += (groupBpm / 60) * dt;
    // The locked tempo is a hair off the real one; re-align every 8 beats so it can't drift.
    if (Math.floor(state.groupBeats / 8) !== Math.floor(before / 8)) state.alignPending = true;
  }
  // Tempo alone isn't enough: snap the count onto where the beats actually fall.
  if (state.alignPending && state.dance === 'dancing' && state.songBpm !== null && state.tracker.confidence > 0.6) {
    state.groupBeats = phaseAligned(state.groupBeats, groupBpm, state.tracker);
    state.alignPending = false;
  }
  for (const dancer of state.dancers.values()) {
    // Steps land on the shared beats: beat-within-loop -> loop time via the step warp.
    const span = beatsPerLoop(dancer.loopSeconds, groupBpm);
    if (dancer.warp?.span !== span) dancer.warp = { span, at: stepWarp(dancer.stepTimes, span) };
    dancer.position = Math.floor(state.groupBeats / span) + dancer.warp.at(state.groupBeats % span);
    showFrame(dancer);
  }

  if (playing || state.booting) {
    state.frame = requestAnimationFrame(tick);
  } else {
    // Paused: frames are frozen, check back cheaply.
    state.lastTick = 0;
    state.idle = window.setTimeout(() => (state.frame = requestAnimationFrame(tick)), IDLE_POLL_MS);
  }
};

const startLoop = () => {
  cancelAnimationFrame(state.frame);
  clearTimeout(state.idle);
  if (state.running && state.dancers.size) state.frame = requestAnimationFrame(tick);
};

const onAudioCanPlay = (e: CustomEvent<Compressor>) => {
  const { audioContext, audioSource } = e.detail;
  if (state.source !== audioSource) {
    if (state.source && state.analyser) state.source.disconnect(state.analyser);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    audioSource.connect(analyser);
    state.analyser = analyser;
    state.source = audioSource;
    state.bins = new Float32Array(analyser.frequencyBinCount);
  }
  // New track (not a seek within the same one): relearn and re-lock its tempo.
  const src = video()?.src ?? '';
  if (src !== state.lastSrc) {
    state.lastSrc = src;
    state.tracker.reset();
    state.tempoLock.reset();
    state.songBpm = null;
  }
  startLoop();
};

export const renderer = createRenderer<object, DancersConfig>({
  async start(ctx) {
    state.ctx = ctx;
    state.config = await ctx.getConfig();
    state.running = true;
    document.addEventListener('peard:audio-can-play', onAudioCanPlay, { passive: true });
    // Started after the audio was announced? Pick it up now instead of waiting a track.
    if (window.peardAudio) onAudioCanPlay(new CustomEvent('peard:audio-can-play', { detail: window.peardAudio }));
    window.addEventListener('resize', onResize, { passive: true });
    await syncDancers();
    bootIntro();
    startLoop();
  },
  async onConfigChange(config) {
    state.config = config;
    await syncDancers();
    startLoop();
  },
  stop() {
    state.running = false;
    document.removeEventListener('peard:audio-can-play', onAudioCanPlay);
    window.removeEventListener('resize', onResize);
    cancelAnimationFrame(state.frame);
    clearTimeout(state.idle);
    if (state.source && state.analyser) state.source.disconnect(state.analyser);
    state.source = null;
    state.analyser = null;
    for (const dancer of state.dancers.values()) if (dancer.url) URL.revokeObjectURL(dancer.url);
    state.dancers.clear();
    state.stage?.remove();
    state.stage = null;
  },
});
