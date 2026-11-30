import { createRenderer } from '@/utils';

import { BeatTracker, beatsPerLoop, frameAt } from './beat';

import type { DancerManifest, DancersConfig } from './types';
import type { RendererContext } from '@/types/contexts';

// Dancers bottom-right, just above the progress bar, stepping through their spritesheets
// in time with the music. Sheets load lazily: only for dancers that are switched on, and
// only once music is playing.

const BASS_LOW_HZ = 40;
const BASS_HIGH_HZ = 160;
const IDLE_POLL_MS = 500;

type Dancer = {
  manifest: DancerManifest;
  el: HTMLElement;
  cumulative: number[]; // end of each frame within the loop, 0..1
  loopSeconds: number;
  frame: number;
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
  bins: null as Uint8Array<ArrayBuffer> | null,
  tracker: new BeatTracker(),
  frame: 0,
  idle: 0,
  running: false,
};

const video = () => document.querySelector('video');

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
    stage().append(el);
    state.dancers.set(manifest.name, {
      manifest,
      el,
      cumulative: delays.map((d) => (acc += d) / total),
      loopSeconds: total / 100,
      frame: -1,
      loaded: false,
      url: null,
    });
  }
  layout();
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
  }
};

const loadSheet = async (dancer: Dancer) => {
  if (dancer.loaded || !state.ctx) return;
  dancer.loaded = true;
  const bytes = (await state.ctx.ipc.invoke('dancers:sprite', dancer.manifest.name)) as Uint8Array | null;
  if (!bytes) return;
  dancer.url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/webp' }));
  dancer.el.style.backgroundImage = `url("${dancer.url}")`;
};

const bassEnergy = () => {
  const { analyser, bins } = state;
  if (!analyser || !bins) return 0;
  analyser.getByteFrequencyData(bins);
  const binHz = analyser.context.sampleRate / 2 / bins.length;
  let sum = 0;
  for (let b = Math.floor(BASS_LOW_HZ / binHz); b <= Math.ceil(BASS_HIGH_HZ / binHz); b++) sum += bins[b];
  return sum;
};

const tick = (now: number) => {
  state.frame = 0;
  if (!state.running) return;
  const playing = !!video() && !video()!.paused;
  state.tracker.update(now / 1000, bassEnergy(), playing);

  if (playing) {
    for (const dancer of state.dancers.values()) {
      if (!dancer.loaded) void loadSheet(dancer);
      // One loop spans 1/2/4/8 beats (closest to the GIF's own pace); frames follow the beat.
      const span = beatsPerLoop(dancer.loopSeconds, state.tracker.bpm);
      const frame = frameAt(dancer.cumulative, state.tracker.beats / span);
      if (frame === dancer.frame) continue;
      dancer.frame = frame;
      const m = dancer.manifest;
      const scale = (state.config?.size ?? 80) / m.frameHeight;
      const x = (frame % m.cols) * m.frameWidth * scale;
      const y = Math.floor(frame / m.cols) * m.frameHeight * scale;
      dancer.el.style.backgroundPosition = `-${x}px -${y}px`;
    }
    state.frame = requestAnimationFrame(tick);
  } else {
    // Paused: dancers hold their pose; check back cheaply.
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
    state.bins = new Uint8Array(analyser.frequencyBinCount);
  }
  state.tracker.reset(); // new track: relearn its tempo
  startLoop();
};

export const renderer = createRenderer<object, DancersConfig>({
  async start(ctx) {
    state.ctx = ctx;
    state.config = await ctx.getConfig();
    state.running = true;
    document.addEventListener('peard:audio-can-play', onAudioCanPlay, { passive: true });
    await syncDancers();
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
