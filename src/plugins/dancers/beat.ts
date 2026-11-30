// Real-time beat clock from the bass "attack" signal. Pure (no DOM) so it can be checked offline.
//
// 1. Onset signal: per frame, the rise in bass power (spectral flux), binned at 50 Hz over
//    the last 6s.
// 2. Tempo: autocorrelation of that signal. The beat spacing (70-140 BPM) at which it repeats
//    most strongly, with a check at double the spacing so the true beat beats half-beats.
//    Laid-back songs keep their own tempo; songs above 140 count in half time.
// 3. Phase: the offset where a beat grid at that spacing lines up with the most energy;
//    the running beat count is nudged toward it (a simple phase-locked loop).
// 4. Confidence: how strongly the signal repeats at that spacing (periodicity), gated by
//    loudness. Syncopated bass notes and fills don't break it the way counting kicks did.

const RATE = 50; // Hz: onset signal resolution
const WINDOW_S = 6;
const SIZE = RATE * WINDOW_S;
const BPM_MIN = 70;
const BPM_MAX = 140;
const ANALYZE_EVERY = 0.5; // s
const PEAK_DECAY_S = 30; // loudness reference fades over ~30s so a loud intro doesn't dominate
// True digital silence only (~-100 dB). Anything louder is judged relative to the song's own
// peak: YouTube's loudness normalisation turns loud masters well down, so an absolute
// threshold made e.g. Daft Punk read as "silent".
const SILENCE_ENERGY = 1e-10;

export class BeatTracker {
  bpm = 120;
  /** Beats elapsed, fractional. Integer crossings are beats. */
  beats = 0;
  /** 0..1: steady beat present (1) vs. intro/outro/ambient (0). Smoothed. */
  confidence = 0;
  /** 0..1: how strongly the bass attacks repeat at the current tempo (unsmoothed). */
  periodicity = 0;
  /** 0..1: bass loudness on a dB scale below the song's recent peak (1 = at peak, 0 = -24 dB). */
  level = 0;
  /** True in near-silence (gaps, end of a fade). */
  silent = true;
  private signal = new Float32Array(SIZE);
  private bin = -1;
  private prevEnergy = 0;
  private smoothEnergy = 0;
  private peakEnergy = 0;
  private lastAnalysis = 0;
  private lastTime: number | null = null;
  private outlierStreak = 0;

  reset() {
    this.signal.fill(0);
    this.prevEnergy = 0;
    this.peakEnergy = 0;
    this.confidence = 0;
    this.periodicity = 0;
    this.outlierStreak = 0;
  }

  /** `energy`: bass power this frame (linear). `time` in seconds. */
  update(time: number, energy: number, playing: boolean) {
    const dt = this.lastTime === null ? 0 : Math.min(0.1, time - this.lastTime);
    this.lastTime = time;
    if (!playing) return;
    this.beats += (dt * this.bpm) / 60;

    // Onset signal: rises in bass power, accumulated into 20 ms bins (ring buffer).
    const rise = Math.max(0, energy - this.prevEnergy);
    this.prevEnergy = energy;
    const bin = Math.floor(time * RATE);
    if (bin !== this.bin) {
      for (let b = this.bin + 1; b <= bin && b - this.bin <= SIZE; b++) this.signal[b % SIZE] = 0;
      this.bin = bin;
    }
    this.signal[bin % SIZE] += rise;

    // Loudness on a dB scale (linear power is too peaky for a "how loud" measure).
    this.smoothEnergy += (energy - this.smoothEnergy) * Math.min(1, dt * 4);
    this.peakEnergy = Math.max(this.smoothEnergy, this.peakEnergy * Math.exp(-dt / PEAK_DECAY_S));
    const belowPeakDb = this.peakEnergy > 0 ? 10 * Math.log10(Math.max(this.smoothEnergy, 1e-12) / this.peakEnergy) : -99;
    this.level = Math.min(1, Math.max(0, (belowPeakDb + 24) / 24));
    this.silent = this.smoothEnergy < SILENCE_ENERGY || this.level < 0.1;

    if (time - this.lastAnalysis >= ANALYZE_EVERY) {
      this.lastAnalysis = time;
      this.analyze(time);
    }

    const loudEnough = Math.min(1, Math.max(0, (this.level - 0.3) / 0.3)); // ~-17 dB .. -10 dB
    const steady = Math.min(1, Math.max(0, (this.periodicity - 0.08) / 0.25));
    const target = this.silent ? 0 : steady * loudEnough;
    this.confidence += (target - this.confidence) * Math.min(1, dt * 2);
  }

  private analyze(time: number) {
    // Oldest -> newest, mean removed.
    const x = new Float32Array(SIZE);
    let mean = 0;
    for (let i = 0; i < SIZE; i++) mean += x[i] = this.signal[(this.bin + 1 + i) % SIZE];
    mean /= SIZE;
    let energy = 0;
    for (let i = 0; i < SIZE; i++) energy += (x[i] -= mean) ** 2;
    if (energy <= 0) return void (this.periodicity = 0);

    const acf = (lag: number) => {
      let sum = 0;
      for (let i = 0; i + lag < SIZE; i++) sum += x[i] * x[i + lag];
      return sum / energy;
    };
    // Tempo: best lag in 70-140 BPM; comb with the doubled lag favours the true beat.
    const minLag = Math.floor((60 * RATE) / BPM_MAX);
    const maxLag = Math.ceil((60 * RATE) / BPM_MIN);
    let bestLag = 0;
    let bestScore = -Infinity;
    const scores: number[] = [];
    for (let lag = minLag; lag <= maxLag; lag++) {
      scores[lag] = acf(lag) + 0.5 * acf(lag * 2);
      if (scores[lag] > bestScore) {
        bestScore = scores[lag];
        bestLag = lag;
      }
    }
    // Sub-bin precision (parabolic peak), then tempo with the outlier guard.
    const l = scores[bestLag - 1] ?? bestScore;
    const r = scores[bestLag + 1] ?? bestScore;
    const curve = l - 2 * bestScore + r;
    const lag = curve < 0 ? bestLag + (0.5 * (l - r)) / curve : bestLag;
    this.periodicity = Math.max(0, acf(bestLag));
    const estimate = (60 * RATE) / lag;
    const locked = this.confidence >= 0.5;
    const far = Math.abs(estimate - this.bpm) / this.bpm > 0.15;
    this.outlierStreak = locked && far ? this.outlierStreak + 1 : 0;
    if (!(locked && far && this.outlierStreak < 3)) {
      this.bpm += (estimate - this.bpm) * (locked ? 0.25 : 0.7);
    }

    // Phase: offset (bins back from now) where a grid at this spacing collects the most energy.
    const period = (60 * RATE) / this.bpm;
    let bestOffset = 0;
    let bestSum = -Infinity;
    for (let o = 0; o < period; o++) {
      let sum = 0;
      for (let k = 0; SIZE - 1 - o - k * period >= 0; k++) sum += x[Math.round(SIZE - 1 - o - k * period)];
      if (sum > bestSum) {
        bestSum = sum;
        bestOffset = o;
      }
    }
    // A beat happened `bestOffset` bins ago, so the beat count should now be that far past a
    // whole beat. Nudge toward it along the shortest way round.
    const wanted = bestOffset / period;
    const current = this.beats - Math.floor(this.beats);
    let error = wanted - current;
    error -= Math.round(error);
    this.beats += error * (locked ? 0.3 : 0.7);
    void time;
  }
}

/**
 * Shifts the dancers' beat count by at most half a beat so its whole beats fall on the
 * tracker's (audio-aligned) beats. One-off, never continuous, so the speed never ramps.
 * Octave-free: at double/half the tracker's tempo it aligns to every/every other beat.
 */
export const phaseAligned = (groupBeats: number, groupBpm: number, tracker: Pick<BeatTracker, 'beats' | 'bpm'>) => {
  const ratio = 2 ** Math.round(Math.log2(groupBpm / tracker.bpm));
  let error = tracker.beats * ratio - groupBeats;
  error -= Math.round(error);
  return groupBeats + error;
};

/**
 * The tempo the dancers use for a song. Locks once the tracker's tempo has been confident and
 * stable (within 2%) for 2.5s; after that it only swaps when the song noticeably changes tempo
 * (a confident, stable reading more than 15% off for 6s), never for a bridge or fill. No ramping: callers
 * switch speed instantly when this changes.
 */
/**
 * How different two tempos are as dancing speeds, ignoring octaves (69, 138 and 276 BPM are
 * the same speed for a dancer, since its loop length adapts). 0 = same, 0.585 = most different.
 */
export const tempoDistance = (a: number, b: number) => {
  const octaves = Math.log2(a / b);
  return Math.abs(octaves - Math.round(octaves));
};

export class TempoLock {
  bpm: number | null = null;
  private candidate = 0;
  private since = 0;
  private driftSince: number | null = null;

  reset() {
    this.bpm = null;
    this.candidate = 0;
    this.driftSince = null;
  }

  update(time: number, tracker: Pick<BeatTracker, 'bpm' | 'confidence'>) {
    if (tracker.confidence <= 0.6) return this.bpm;
    if (!this.candidate || tempoDistance(tracker.bpm, this.candidate) > Math.log2(1.02)) {
      this.candidate = tracker.bpm;
      this.since = time;
    } else {
      // Track the reading in the candidate's own octave.
      const sameOctave = tracker.bpm * 2 ** Math.round(Math.log2(this.candidate / tracker.bpm));
      this.candidate += (sameOctave - this.candidate) * 0.1;
    }
    if (time - this.since < 2.5) return this.bpm;
    if (this.bpm === null) {
      this.bpm = this.candidate;
    } else if (tempoDistance(this.candidate, this.bpm) > Math.log2(1.15)) {
      this.driftSince ??= time;
      if (time - this.driftSince >= 6) {
        this.bpm = this.candidate;
        this.driftSince = null;
      }
    } else {
      this.driftSince = null;
    }
    return this.bpm;
  }
}

export type DanceState = 'dancing' | 'resting' | 'paused';

/** Dancing whenever music plays; resting in near-silence; paused when paused. */
export const nextState = (
  tracker: Pick<BeatTracker, 'silent'>,
  playing: boolean,
): DanceState => (!playing ? 'paused' : tracker.silent ? 'resting' : 'dancing');

/**
 * How many beats one loop of a dancer should span (1, 2, 4, 8 or 16): the power of two
 * closest to the dancer's own pace, so it dances at roughly 0.7-1.4x its natural speed.
 */
export const beatsPerLoop = (loopSeconds: number, bpm: number) => {
  const natural = loopSeconds / (60 / bpm); // beats the loop lasts at its own speed
  const exponent = Math.round(Math.log2(Math.max(natural, 0.5)));
  return 2 ** Math.min(4, Math.max(0, exponent));
};

/**
 * Frame for a position in the dance, keeping the GIF's own frame timing within the loop.
 * `cumulative[i]` is the end time (0..1) of frame i.
 */
export const frameAt = (cumulative: number[], position: number) => {
  const p = position - Math.floor(position);
  let lo = 0;
  let hi = cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid] <= p) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/**
 * Step-on-the-beat timing for one loop. `stepTimes` are the loop-time fractions (0..1) where
 * the dancer lands a step (detected offline from its bounce). Each step is snapped to the
 * nearest whole beat of the loop's `span` beats (half-beat when the dancer has more steps
 * than beats, e.g. a fast head-bob); time in between is stretched/squeezed so every step
 * lands exactly on its beat. Returns a function from beat-within-loop (0..span)
 * to loop-time fraction (0..1). With fewer than two usable steps it's a straight line.
 */
export const stepWarp = (stepTimes: number[], span: number) => {
  const knots: [beat: number, time: number][] = [];
  const grid = stepTimes.length > span ? 0.5 : 1;
  for (const t of [...stepTimes].sort((a, b) => a - b)) {
    const raw = Math.round((t * span) / grid) * grid;
    // A step near the loop's end rounds onto the next loop's first beat: move its time too,
    // or that segment runs backwards and the wrap segment races through a whole extra loop.
    const [beat, time] = raw >= span ? [raw - span, t - 1] : [raw, t];
    if (!knots.some(([b]) => b === beat)) knots.push([beat, time]);
  }
  knots.sort((a, b) => a[0] - b[0]);
  if (knots.length < 2) return (beat: number) => beat / span;
  // Close the loop: the first knot again, one loop later.
  const ring = [...knots, [knots[0][0] + span, knots[0][1] + 1] as [number, number]];
  return (beat: number) => {
    let u = beat % span;
    if (u < ring[0][0]) u += span; // before the first step: part of the wrap segment
    for (let i = 0; i < ring.length - 1; i++) {
      const [b0, t0] = ring[i];
      const [b1, t1] = ring[i + 1];
      if (u >= b0 && u <= b1) {
        const tt = t0 + ((u - b0) / (b1 - b0)) * (t1 - t0);
        return tt - Math.floor(tt);
      }
    }
    return u / span; // unreachable in practice
  };
};
