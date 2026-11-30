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
const BARS = 48;
const IDLE_POLL_MS = 500;

// Single renderer instance, so plain module state is enough.
const state = {
  analyser: null as AnalyserNode | null,
  source: null as MediaElementAudioSourceNode | null,
  bins: null as Uint8Array<ArrayBuffer> | null,
  levels: new Float32Array(BARS),
  canvas: null as HTMLCanvasElement | null,
  frame: 0,
  idleTimer: 0,
  lastCheck: 0,
  colors: ['#fff', '#fff'] as [string, string],
  running: false,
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
  if (now - state.lastCheck > 250) {
    state.lastCheck = now;
    if (!attach()) return schedule(true);
    state.colors = [
      readColor('--ytmusic-album-color-a', '#fff'),
      readColor('--ytmusic-album-color-b', '#fff'),
    ];
  }

  const { analyser, bins, levels, canvas } = state;
  if (!analyser || !bins || !canvas?.isConnected) return schedule(true);

  // Round: canvas.width truncates, so an unrounded size on fractional DPR
  // would never match and reallocate the canvas every frame.
  const width = Math.round(canvas.clientWidth * devicePixelRatio);
  const height = Math.round(canvas.clientHeight * devicePixelRatio);
  const context = canvas.getContext('2d');
  if (!width || !height || !context) return schedule(true);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  // The <video> is the source of truth; queue items don't carry play-button-state.
  const paused = document.querySelector('video')?.paused ?? true;
  analyser.getByteFrequencyData(bins);
  context.clearRect(0, 0, width, height);

  const gradient = context.createLinearGradient(0, 0, width, 0);
  gradient.addColorStop(0, state.colors[0]);
  gradient.addColorStop(1, state.colors[1]);
  context.fillStyle = gradient;
  context.globalAlpha = 0.55;

  // Bars use the lower ~70% of the spectrum (the top end is mostly silent),
  // eased toward the target so they move smoothly; paused rows sink to zero.
  const gap = 2 * devicePixelRatio;
  const barWidth = (width - gap * (BARS - 1)) / BARS;
  const usable = Math.floor(bins.length * 0.7);
  // Fully rounded tops (radius = half the bar width), flat bottoms on the row edge.
  let peak = 0;
  context.beginPath();
  for (let i = 0; i < BARS; i++) {
    const target = paused ? 0 : bins[Math.floor((i / BARS) * usable)] / 255;
    levels[i] += (target - levels[i]) * (target > levels[i] ? 0.5 : 0.12);
    peak = Math.max(peak, levels[i]);
    const barHeight = Math.max(levels[i] * height, devicePixelRatio);
    const radius = Math.min(barWidth / 2, barHeight);
    context.roundRect(i * (barWidth + gap), height - barHeight, barWidth, barHeight, [radius, radius, 0, 0]);
  }
  context.fill();

  // Paused and settled: the frame is final, so stop animating until it plays again.
  schedule(paused && peak < 0.01);
};

const onAudioCanPlay = (e: CustomEvent<Compressor>) => {
  // Fires once per track. The source is normally the same node each time; only
  // build a new analyser when it changes, so analysers don't pile up on the graph.
  const { audioContext, audioSource } = e.detail;
  if (state.source !== audioSource) {
    state.analyser?.disconnect();
    if (state.source && state.analyser) state.source.disconnect(state.analyser);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.7;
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
      schedule(false);
    },

    stop() {
      state.running = false;
      document.removeEventListener('peard:audio-can-play', onAudioCanPlay);
      schedule(false);
      detach();
      state.canvas = null;
    },
  },
});
