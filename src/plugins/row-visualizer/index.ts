import { t } from '@/i18n';
import { createPlugin } from '@/utils';

// Spectrum bars drawn behind the now-playing row in album/playlist/search lists.
// Colors come from the album-color-theme palette vars (falls back to white).

// Every list that can show the current track: album/playlist/search rows, the small
// multi-row lists on home, and the player-page queue (which marks it as [selected]).
const ROW_SELECTOR = [
  ':is(ytmusic-responsive-list-item-renderer, ytmusic-multi-row-list-item-renderer, ytmusic-player-queue-item):is([play-button-state="playing"], [play-button-state="paused"])',
  'ytmusic-player-queue-item[selected]',
].join(', ');
const HOST_CLASS = 'row-visualizer-host';
const IDLE_POLL_MS = 500;
// Calm look: bars stay off the cover/title and low, so the row reads as a row, not a pattern.
const MAX_HEIGHT = 0.45; // share of the row height
const BAR_ALPHA = 0.35;
const FADE_FROM = 0.3; // share of the row width where bars start fading in
const FADE_TO = 0.55; // ... and are fully visible
// Look (CSS px): 4px bars with 2px gaps, cut into 3px blocks with 1px gaps.
const BAR_W = 4;
const BAR_GAP = 2;
const SEG_H = 3;
const SEG_GAP = 1;
const MAX_BARS = 256;
const LOW_HZ = 40;
const HIGH_HZ = 14000;
const MONSTERCAT = 1.5;
const PEAK_HOLD_FRAMES = 18;
const PEAK_FALL = 0.012;

const raw = new Float32Array(MAX_BARS);
const peaks = new Float32Array(MAX_BARS);
const peakHold = new Uint8Array(MAX_BARS);

// Single renderer instance, so plain module state is enough.
const state = {
  analyser: null as AnalyserNode | null,
  source: null as MediaElementAudioSourceNode | null,
  bins: null as Uint8Array<ArrayBuffer> | null,
  levels: new Float32Array(MAX_BARS),
  canvas: null as HTMLCanvasElement | null,
  frame: 0,
  idleTimer: 0,
  lastCheck: 0,
  colors: ['#fff', '#fff'] as [string, string],
  running: false,
  // Canvas size in device px, kept by a ResizeObserver: reading clientWidth every frame
  // forced a layout whenever YTM had touched the page since the last frame.
  width: 0,
  height: 0,
  // Bin range per bar, rebuilt only when the bar count or the analyser changes.
  bands: [] as [number, number][],
  bandsKey: '',
};

let videoEl: HTMLVideoElement | null = null;
const video = () => (videoEl?.isConnected ? videoEl : (videoEl = document.querySelector('video')));

// Created lazily: plugin modules are also evaluated in the main process (no DOM there).
let resizeObserver: ResizeObserver | null = null;
const observeSize = (canvas: HTMLCanvasElement) => {
  resizeObserver ??= new ResizeObserver((entries) => {
    const entry = entries.at(-1);
    const box = entry?.devicePixelContentBoxSize?.[0];
    state.width = box ? box.inlineSize : Math.round((entry?.contentRect.width ?? 0) * devicePixelRatio);
    state.height = box ? box.blockSize : Math.round((entry?.contentRect.height ?? 0) * devicePixelRatio);
  });
  resizeObserver.observe(canvas, { box: 'device-pixel-content-box' });
};

const readColor = (name: string, fallback: string) => {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value ? `rgb(${value})` : fallback;
};

const detach = () => {
  state.canvas?.parentElement?.classList.remove(HOST_CLASS);
  state.canvas?.remove();
};

// Moves the canvas into whichever row is currently playing. YTM recycles rows,
// so this re-checks a few times a second instead of trusting a single lookup.
// Returns false when no row is playing.
const attach = () => {
  // With the player page open the queue is what's on screen; otherwise the page's list.
  const rows = [...document.querySelectorAll<HTMLElement>(ROW_SELECTOR)].filter(
    (r) => r.checkVisibility(),
  );
  const playerOpen = !!document.querySelector('ytmusic-app-layout[player-page-open]');
  const isQueue = (r: HTMLElement) => r.tagName === 'YTMUSIC-PLAYER-QUEUE-ITEM';
  const row = rows.find((r) => isQueue(r) === playerOpen) ?? rows[0];
  if (!row) {
    detach();
    return false;
  }
  if (!state.canvas) {
    state.canvas = document.createElement('canvas');
    state.canvas.className = 'row-visualizer';
    observeSize(state.canvas);
  }
  if (state.canvas.parentElement !== row) {
    detach();
    row.classList.add(HOST_CLASS);
    row.prepend(state.canvas);
  }
  return true;
};

const schedule = (idle: boolean) => {
  cancelAnimationFrame(state.frame);
  clearTimeout(state.idleTimer);
  if (!state.running || !state.analyser) return;
  if (idle) {
    // Nothing visible: poll cheaply instead of running a frame loop.
    state.idleTimer = window.setTimeout(() => schedule(false), IDLE_POLL_MS);
  } else {
    state.frame = requestAnimationFrame(draw);
  }
};

const draw = (now: number) => {
  // Finding the playing row scans the whole page, so only twice a second.
  if (now - state.lastCheck > 500) {
    state.lastCheck = now;
    if (!attach()) return schedule(true);
    state.colors = [
      readColor('--ytmusic-album-color-a', '#fff'),
      readColor('--ytmusic-album-color-b', '#fff'),
    ];
  }

  const { analyser, bins, levels, canvas } = state;
  if (!analyser || !bins || !canvas?.isConnected) return schedule(true);

  const { width, height } = state;
  const context = canvas.getContext('2d');
  if (!width || !height || !context) return schedule(true);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  // The <video> is the source of truth; queue items don't carry play-button-state.
  const paused = video()?.paused ?? true;
  analyser.getByteFrequencyData(bins);
  context.clearRect(0, 0, width, height);

  // cava-style: pixel-block bars on a log frequency scale, "monstercat" smoothing,
  // and peak caps that hang for a moment and then fall. All sizes in device pixels,
  // snapped to whole pixels so the blocks stay crisp like the pixel icons.
  const px = Math.max(1, Math.round(devicePixelRatio));
  const barW = BAR_W * px;
  const step = barW + BAR_GAP * px;
  const segH = SEG_H * px;
  const segStep = segH + SEG_GAP * px;
  const count = Math.min(MAX_BARS, Math.floor((width + BAR_GAP * px) / step));
  const offset = Math.floor((width - (count * step - BAR_GAP * px)) / 2);
  // Calm: a strip along the bottom (at most 45% of the row), not the full height.
  const segments = Math.floor((height * MAX_HEIGHT) / segStep);

  // Log-spaced bands from LOW_HZ to HIGH_HZ, louder top end tilted up so it isn't dead.
  const binHz = analyser.context.sampleRate / 2 / bins.length;
  const key = `${count}/${binHz}`;
  if (state.bandsKey !== key) {
    state.bandsKey = key;
    state.bands = Array.from({ length: count }, (_, i) => {
      const lo = Math.floor((LOW_HZ * (HIGH_HZ / LOW_HZ) ** (i / count)) / binHz);
      const hi = Math.floor((LOW_HZ * (HIGH_HZ / LOW_HZ) ** ((i + 1) / count)) / binHz);
      return [lo, Math.max(lo, hi)];
    });
  }
  for (let i = 0; i < count; i++) {
    const [lo, hi] = state.bands[i];
    let max = 0;
    for (let b = lo; b <= hi; b++) max = Math.max(max, bins[b] ?? 0);
    raw[i] = paused ? 0 : Math.min(1, (max / 255) ** 1.6 * (1 + 0.8 * (i / count)));
  }
  // Monstercat: each bar is at least its neighbours' value falling off by 1.5x per step.
  // Two linear passes give the same result as the pairwise max.
  for (let i = 1; i < count; i++) raw[i] = Math.max(raw[i], raw[i - 1] / MONSTERCAT);
  for (let i = count - 2; i >= 0; i--) raw[i] = Math.max(raw[i], raw[i + 1] / MONSTERCAT);

  let active = 0;
  for (let i = 0; i < count; i++) {
    levels[i] += (raw[i] - levels[i]) * (raw[i] > levels[i] ? 0.55 : 0.14);
    if (levels[i] >= peaks[i]) {
      peaks[i] = levels[i];
      peakHold[i] = PEAK_HOLD_FRAMES;
    } else if (peakHold[i] > 0) {
      peakHold[i]--;
    } else {
      peaks[i] = Math.max(0, peaks[i] - PEAK_FALL);
    }
    active = Math.max(active, levels[i], peaks[i]);
  }

  // Bars: vertical gradient cover color A (bottom) -> B (top), snapped to whole segments.
  const gradient = context.createLinearGradient(0, height, 0, 0);
  gradient.addColorStop(0, state.colors[0]);
  gradient.addColorStop(1, state.colors[1]);
  context.fillStyle = gradient;
  context.globalAlpha = BAR_ALPHA;
  for (let i = 0; i < count; i++) {
    const lit = Math.round(levels[i] * segments);
    if (lit) context.fillRect(offset + i * step, height - lit * segStep, barW, lit * segStep);
  }
  // Cut the bars into blocks: one clear per gap row is far cheaper than a rect per block.
  context.globalCompositeOperation = 'destination-out';
  context.globalAlpha = 1;
  for (let s = 1; s <= segments; s++) {
    context.fillRect(0, height - s * segStep, width, SEG_GAP * px);
  }
  context.globalCompositeOperation = 'source-over';

  // Peak caps: one block in the top color, brighter than the bars.
  context.fillStyle = state.colors[1];
  context.globalAlpha = 0.95;
  for (let i = 0; i < count; i++) {
    const cap = Math.round(peaks[i] * segments);
    if (cap) context.fillRect(offset + i * step, height - cap * segStep + SEG_GAP * px, barW, segH);
  }

  // Keep the cover and title clean: fade everything in from the right.
  const fade = context.createLinearGradient(0, 0, width, 0);
  fade.addColorStop(0, 'rgba(0,0,0,0)');
  fade.addColorStop(FADE_FROM, 'rgba(0,0,0,0)');
  fade.addColorStop(FADE_TO, 'rgba(0,0,0,1)');
  context.globalCompositeOperation = 'destination-in';
  context.globalAlpha = 1;
  context.fillStyle = fade;
  context.fillRect(0, 0, width, height);
  context.globalCompositeOperation = 'source-over';

  // Paused and settled: the frame is final, so stop animating until it plays again.
  schedule(paused && active < 0.01);
};

const onAudioCanPlay = (e: CustomEvent<Compressor>) => {
  // Fires once per track. The source is normally the same node each time; only
  // build a new analyser when it changes, so analysers don't pile up on the graph.
  const { audioContext, audioSource } = e.detail;
  if (state.source !== audioSource) {
    state.analyser?.disconnect();
    if (state.source && state.analyser) state.source.disconnect(state.analyser);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 4096; // fine low-end resolution for the log scale
    analyser.smoothingTimeConstant = 0.6;
    audioSource.connect(analyser);
    state.analyser = analyser;
    state.source = audioSource;
    state.bins = new Uint8Array(analyser.frequencyBinCount);
  }
  schedule(false);
};

export default createPlugin({
  name: () => t('plugins.row-visualizer.name'),
  description: () => t('plugins.row-visualizer.description'),
  restartNeeded: false,
  config: { enabled: false },
  stylesheets: [
    `.${HOST_CLASS} { position: relative; isolation: isolate; }
     .${HOST_CLASS} > canvas.row-visualizer {
       position: absolute; inset: 0; width: 100%; height: 100%;
       z-index: -1; pointer-events: none; border-radius: inherit;
     }`,
  ],

  renderer: {
    // The audio graph only announces itself when a track becomes playable, so if
    // the plugin is enabled mid-song (and wasn't before), bars start on the next track.
    start() {
      state.running = true;
      document.addEventListener('peard:audio-can-play', onAudioCanPlay, {
        passive: true,
      });
      // Started after the audio was announced? Pick it up now instead of waiting a track.
      if (window.peardAudio) onAudioCanPlay(new CustomEvent('peard:audio-can-play', { detail: window.peardAudio }));
      schedule(false);
    },

    stop() {
      state.running = false;
      resizeObserver?.disconnect();
      resizeObserver = null;
      document.removeEventListener('peard:audio-can-play', onAudioCanPlay);
      schedule(false);
      detach();
      state.canvas = null;
    },
  },
});
