import { createRenderer } from '@/utils';

import { BeatTracker, beatsPerLoop, frameAt, nextState, stepWarp, TempoLock, type DanceState } from './beat';
import { beatPeriod, beatPosition, dpBeats, Envelope, fitPhase, gridBeats, PhaseLock, RATE } from './grid';
import { pickForVibe, VibeMeter, type Vibe } from './vibe';

import type { DancerManifest, DancersConfig } from './types';
import type { RendererContext } from '@/types/contexts';

// Dancers bottom-right, just above the progress bar (or wherever they were dragged),
// stepping through their spritesheets in time with the music. Sheets load lazily: only for
// dancers that are switched on.

const BASS_LOW_HZ = 40;
const BASS_HIGH_HZ = 160;
const IDLE_POLL_MS = 500;

// The song being played: its onset envelope (for the live grid and, once heard, the
// whole-song beats) and learned beat times if it was heard before.
type Song = {
  id: string | null;
  env: Envelope;
  beats: number[] | null;
  period: number;
  duration: number;
  finalized: boolean;
  meter: VibeMeter;
  vibe: Vibe | null;
  vibeSettled: boolean;
};
const newSong = (): Song => ({
  id: null, env: new Envelope(), beats: null, period: 0, duration: 0, finalized: false,
  meter: new VibeMeter(), vibe: null, vibeSettled: false,
});

type Dancer = {
  manifest: DancerManifest;
  el: HTMLElement;
  cumulative: number[]; // end of each frame within the loop, 0..1
  loopSeconds: number;
  frame: number;
  /** Frame it stopped on when the music went quiet (breathes around it), else null. */
  restFrame: number | null;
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
  /** The group's beat count as shown (fractional). Follows the beat source; see `follow`. */
  display: 0,
  /** Whole beats added to the source's count so a source change moves the dancers <= 1/2 beat. */
  offset: 0,
  beatSource: 'free' as 'free' | 'grid' | 'learned',
  tempoLock: new TempoLock(),
  phaseLock: new PhaseLock(),
  lastFit: 0,
  lastVibe: 0,
  lastIdCheck: 0,
  /** The vibe the shown dancers were picked for (kept until the next song's vibe is known). */
  shownVibe: null as Vibe | null,
  /** The dancer that's out, with One at a time on. */
  current: null as string | null,
  prevEnergy: 0,
  /** media time - AudioContext time, smoothed (the song's clock, derived from the audio clock). */
  mediaOffset: null as number | null,
  song: null as Song | null,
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
      restFrame: null,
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

// The song's clock, as heard. video.currentTime is coarse and jittery, so the media position
// is tied to the smooth audio clock (offset re-fitted slowly, reset on seek/pause), and the
// output timestamp accounts for the audio output delay (speakers, Bluetooth).
const audioContext = () => (state.analyser?.context as AudioContext | undefined) ?? null;
const syncClock = () => {
  const v = video();
  const ctx = audioContext();
  if (!v || !ctx) return;
  const sample = v.currentTime - ctx.currentTime;
  if (state.mediaOffset === null || Math.abs(sample - state.mediaOffset) > 0.25) state.mediaOffset = sample;
  else state.mediaOffset += (sample - state.mediaOffset) * 0.02;
};
/** Media time of the audio entering the graph now (what the analyser sees). */
const mediaNow = () => {
  const ctx = audioContext();
  return ctx && state.mediaOffset !== null ? state.mediaOffset + ctx.currentTime : null;
};
/** Media time of the audio coming out of the speakers now. */
const heardNow = () => {
  const ctx = audioContext();
  if (!ctx || state.mediaOffset === null) return null;
  const out = ctx.getOutputTimestamp?.();
  if (out?.contextTime && out.performanceTime) {
    return state.mediaOffset + out.contextTime + (performance.now() - out.performanceTime) / 1000;
  }
  return state.mediaOffset + ctx.currentTime - (ctx.outputLatency || 0) - (ctx.baseLatency || 0);
};

// Learned beats per song, small (ms ints), in localStorage; oldest dropped past the cap.
const BEATS_KEY = 'pear-dancers-beats:';
const BEATS_INDEX = 'pear-dancers-beats-index';
const BEATS_MAX = 400;
const MIN_COVERAGE = 0.85; // share of a song that must have been heard to learn its beats
const loadBeats = (id: string): number[] | null => {
  try {
    const raw = JSON.parse(localStorage.getItem(BEATS_KEY + id) ?? 'null') as number[] | null;
    return raw?.length ? raw.map((ms) => ms / 1000) : null;
  } catch {
    return null;
  }
};
const saveBeats = (id: string, beats: number[]) => {
  try {
    localStorage.setItem(BEATS_KEY + id, JSON.stringify(beats.map((b) => Math.round(b * 1000))));
    const index = (JSON.parse(localStorage.getItem(BEATS_INDEX) ?? '[]') as string[]).filter((x) => x !== id);
    index.push(id);
    for (const old of index.splice(0, Math.max(0, index.length - BEATS_MAX))) localStorage.removeItem(BEATS_KEY + old);
    localStorage.setItem(BEATS_INDEX, JSON.stringify(index));
  } catch {
    // Storage full or unavailable: the live grid still works.
  }
};
const videoId = () =>
  (document.querySelector('#movie_player') as (Element & { getVideoData?: () => { video_id?: string } }) | null)
    ?.getVideoData?.()?.video_id || null;

// A new song: fresh envelope, tempo, grid and vibe measurement.
const startSong = () => {
  if (state.song) learnSong(state.song); // skipped to the next one near the end
  state.song = newSong();
  state.tracker.reset();
  state.tempoLock.reset();
  state.phaseLock.reset();
  state.songBpm = null;
  state.mediaOffset = null;
};

// Heard (almost) all of a song at a locked tempo: learn its beats for next time.
const learnSong = (song: Song) => {
  if (song.finalized || song.beats || !song.id || !song.duration || !state.songBpm) return;
  if (song.env.coverage(song.duration) < MIN_COVERAGE) return;
  song.finalized = true;
  saveBeats(song.id, dpBeats(song.env.data, Math.floor(song.duration * RATE), 60 / state.songBpm));
};

// Song vibes, remembered per song so replays pick their dancers right away.
const VIBES_KEY = 'pear-dancers-vibes-v2'; // v2: thresholds retuned (v1 rated nearly everything hype)
const VIBES_MAX = 1000;
const loadVibe = (id: string): Vibe | null => {
  try {
    return (JSON.parse(localStorage.getItem(VIBES_KEY) ?? '{}') as Record<string, Vibe>)[id] ?? null;
  } catch {
    return null;
  }
};
const saveVibe = (id: string, vibe: Vibe) => {
  try {
    const all = JSON.parse(localStorage.getItem(VIBES_KEY) ?? '{}') as Record<string, Vibe>;
    delete all[id];
    all[id] = vibe; // newest last; oldest dropped past the cap
    const ids = Object.keys(all);
    for (const old of ids.slice(0, Math.max(0, ids.length - VIBES_MAX))) delete all[old];
    localStorage.setItem(VIBES_KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: it's measured again next time.
  }
};

// Auto pick by vibe: only dancers matching the song's vibe are out (CSS fades the others).
// One at a time: the song's dancer is fixed by its id (same dancer on replays, varies by song).
const hash = (text: string) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
// Why the line-up is being picked: a new song, its vibe got measured, or a menu change.
type PickReason = 'song' | 'vibe' | 'menu';
const applyVibe = (reason: PickReason) => {
  const config = state.config;
  const song = state.song;
  // Until the song's vibe is measured, go by the last known one.
  if (song?.vibe) state.shownVibe = song.vibe;
  const dancers = [...state.dancers.values()];
  const manifests = dancers.map((d) => d.manifest);
  let picked = config?.autoVibe ? pickForVibe(manifests, state.shownVibe, config.vibes) : manifests;
  if (config?.oneAtATime && picked.length) {
    // A new song always brings a different dancer; a measured vibe only swaps if the current
    // one doesn't fit it.
    const current = reason === 'song' ? undefined : picked.find((m) => m.name === state.current);
    if (current) picked = [current];
    else {
      const others = picked.length > 1 ? picked.filter((m) => m.name !== state.current) : picked;
      picked = [others[hash(song?.id ?? String(Date.now())) % others.length]];
    }
    state.current = picked[0].name;
  }
  const names = new Set(picked.map((m) => m.name));
  for (const d of dancers) d.el.classList.toggle('off-vibe', !names.has(d.manifest.name));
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

// Quiet gap in the music: instead of freezing, each dancer breathes, one frame forward and
// back around where it stopped, once per two beats of the song (or 0.8s before its tempo is known).
const BREATH_FALLBACK_S = 0.8;
const breathFrame = (dancer: Dancer, now: number) => {
  dancer.restFrame ??= Math.max(0, dancer.frame);
  const breath = state.songBpm ? 120 / state.songBpm : BREATH_FALLBACK_S;
  const out = Math.floor(now / 1000 / breath) % 2;
  return (dancer.restFrame + out) % dancer.manifest.frames;
};

const showFrame = (dancer: Dancer, frame = frameAt(dancer.cumulative, dancer.position)) => {
  if (frame === dancer.frame) return;
  dancer.frame = frame;
  const m = dancer.manifest;
  const scale = (state.config?.size ?? 80) / m.frameHeight;
  const x = (frame % m.cols) * m.frameWidth * scale;
  const y = Math.floor(frame / m.cols) * m.frameHeight * scale;
  dancer.el.style.backgroundPosition = `-${x}px -${y}px`;
};

// Where the beats are, in order of trust: the song's learned beats, else the live grid (locked
// tempo + long-window phase), else nothing (free-running at a steady tempo).
const FIT_EVERY_MS = 500;
const beatSource = (now: number) => {
  const song = state.song;
  const heard = heardNow();
  if (!song || heard === null) return null;
  if (song.beats) return { source: 'learned' as const, beats: beatPosition(song.beats, heard, song.period), bpm: 60 / song.period };
  if (!state.songBpm) return null;
  const period = 60 / state.songBpm;
  const media = mediaNow();
  if (media !== null && now - state.lastFit > FIT_EVERY_MS && state.tracker.confidence > 0.6) {
    state.lastFit = now;
    state.phaseLock.update(now / 1000, period, fitPhase(song.env.data, media, period));
  }
  const grid = state.phaseLock.grid;
  return grid ? { source: 'grid' as const, beats: gridBeats(grid, heard), bpm: 60 / grid.period } : null;
};

// The shown count follows the source exactly, plus a whole number of beats chosen so that when
// the source changes (tempo lock, phase change, seek, resume) the dancers move at most half a
// beat, once. With no source it just counts on at a steady tempo.
const follow = (source: number | null, bpm: number, dt: number) => {
  const expected = state.display + (bpm / 60) * dt;
  if (source === null) {
    state.display = expected;
    return;
  }
  let shown = source + state.offset;
  if (Math.abs(shown - expected) > 0.5) {
    state.offset = Math.round(expected - source);
    shown = source + state.offset;
  }
  state.display = shown;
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
  const energy = playing ? bassEnergy() : 0;
  state.tracker.update(now / 1000, energy, playing);
  // Song changes are spotted by video id: YTM often keeps the same <video> src across tracks.
  if (playing && now - state.lastIdCheck > 500) {
    state.lastIdCheck = now;
    const id = videoId();
    if (id && state.song?.id && id !== state.song.id) startSong();
  }
  const song = state.song;
  if (playing && song) {
    syncClock();
    const media = mediaNow();
    if (media !== null) song.env.add(media, Math.max(0, energy - state.prevEnergy));
    song.duration = video()?.duration || song.duration;
    if (!song.id) {
      song.id = videoId();
      song.beats = song.id ? loadBeats(song.id) : null;
      song.period = song.beats ? beatPeriod(song.beats) : 0;
      const known = song.id ? loadVibe(song.id) : null;
      if (known) {
        song.vibe = known;
        song.vibeSettled = true;
      }
      if (song.id) applyVibe('song');
    }
    if (media !== null && song.duration && media > song.duration - 1.5) learnSong(song);
    // Vibe: measured ~20 times a second until it settles (bins were just filled by bassEnergy).
    if (!song.vibeSettled && state.bins && state.analyser && now - state.lastVibe >= 50) {
      const elapsed = state.lastVibe ? Math.min(0.2, (now - state.lastVibe) / 1000) : 0;
      state.lastVibe = now;
      song.meter.add(state.bins, state.analyser.context.sampleRate / 2 / state.bins.length, state.tracker.periodicity, elapsed);
      const measured = song.meter.vibe();
      if (measured && measured.vibe !== song.vibe) {
        song.vibe = measured.vibe;
        applyVibe('vibe');
      }
      if (measured?.settled && song.id) {
        song.vibeSettled = true;
        saveVibe(song.id, measured.vibe);
      }
    }
  }
  state.prevEnergy = energy;
  // Silence only counts after it has lasted a while.
  if (playing && state.tracker.silent) state.silentSince ||= now;
  else state.silentSince = 0;
  const longSilence = state.silentSince > 0 && now - state.silentSince > REST_AFTER_SILENCE_MS;
  // During the boot intro they dance along regardless of playback.
  state.dance = state.booting ? 'dancing' : nextState({ silent: longSilence }, playing);
  if (playing) state.songBpm = state.tempoLock.update(now / 1000, state.tracker);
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
      source: state.beatSource,
      vibe: state.song?.vibe ?? 'unknown',
      vibeStats: state.song ? Object.values(state.song.meter.stats()).map((x) => x.toFixed(2)).join(' ') : '',
      bpm: String(Math.round(state.tracker.bpm)),
      songBpm: state.songBpm === null ? 'unlocked' : String(Math.round(state.songBpm)),
      confidence: state.tracker.confidence.toFixed(2),
      level: state.tracker.level.toFixed(2),
      periodicity: state.tracker.periodicity.toFixed(2),
    });
  }

  // One shared beat count for the whole group; each dancer's detected steps are snapped to its
  // beats (stepWarp), so everyone lands their steps on the same beats. It stands still when
  // resting/paused.
  const beat = playing && !state.booting ? beatSource(now) : null;
  state.beatSource = beat?.source ?? 'free';
  const groupBpm = beat?.bpm ?? state.songBpm ?? NEUTRAL_BPM;
  if (state.dance === 'dancing') follow(beat?.beats ?? null, groupBpm, dt);
  for (const dancer of state.dancers.values()) {
    // Steps land on the shared beats: beat-within-loop -> loop time via the step warp.
    const span = beatsPerLoop(dancer.loopSeconds, groupBpm);
    if (dancer.warp?.span !== span) dancer.warp = { span, at: stepWarp(dancer.stepTimes, span) };
    const inLoop = ((state.display % span) + span) % span;
    dancer.position = Math.floor(state.display / span) + dancer.warp.at(inLoop);
    if (state.dance === 'resting') {
      showFrame(dancer, breathFrame(dancer, now));
    } else {
      dancer.restFrame = null;
      showFrame(dancer);
    }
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
    startSong();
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
    applyVibe('menu');
    bootIntro();
    startLoop();
  },
  async onConfigChange(config) {
    state.config = config;
    await syncDancers();
    applyVibe('menu');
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
