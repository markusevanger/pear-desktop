// Beat positions in *media time* (seconds into the song), the way rhythm games sync: the
// song's own clock drives the dancers, so nothing drifts and nothing needs snapping.
// Pure (no DOM) so it can be checked offline.
//
//  - Envelope: bass onset strength per 20ms of the song, recorded while it plays.
//  - fitPhase + PhaseLock: a live beat grid (steady tempo, phase fitted over a long window),
//    changed only when a different fit holds for a while.
//  - dpBeats: whole-song beat times (Ellis 2007, dynamic programming), computed once a song
//    has been heard and cached, so replays follow the real beats, tempo drift and all.

export const RATE = 50; // envelope samples per second

export class Envelope {
  data = new Float32Array(RATE * 600);
  seen = new Uint8Array(RATE * 600);

  add(time: number, value: number) {
    const i = Math.floor(time * RATE);
    if (i < 0) return;
    if (i >= this.data.length) this.grow(i + RATE * 60);
    this.data[i] += value;
    this.seen[i] = 1;
  }

  /** Share of the first `duration` seconds that was actually heard. */
  coverage(duration: number) {
    const n = Math.min(this.seen.length, Math.floor(duration * RATE));
    let heard = 0;
    for (let i = 0; i < n; i++) heard += this.seen[i];
    return n ? heard / n : 0;
  }

  private grow(size: number) {
    const data = new Float32Array(size);
    const seen = new Uint8Array(size);
    data.set(this.data);
    seen.set(this.seen);
    this.data = data;
    this.seen = seen;
  }
}

export type Grid = { period: number; anchor: number }; // beat k at anchor + k * period

/** Beats since the grid's anchor (fractional; integers are beats). */
export const gridBeats = (grid: Grid, time: number) => (time - grid.anchor) / grid.period;

/** How far `anchor` is from `grid`'s beats, in beats, in (-0.5, 0.5]. */
export const phaseDiff = (anchor: number, grid: Grid) => {
  const d = (anchor - grid.anchor) / grid.period;
  return d - Math.round(d);
};

/**
 * Where the beats fall, for a known beat period: the offset at which a comb of that spacing
 * collects the most onset energy over the last `windowS` seconds up to `end` (seconds).
 * Long window on purpose: a 6s window wobbled with every syncopated bass line.
 */
export const fitPhase = (env: Float32Array, end: number, period: number, windowS = 24): number => {
  const p = period * RATE;
  const last = Math.floor(end * RATE);
  const first = Math.max(1, last - windowS * RATE);
  let best = -1;
  let bestOffset = 0;
  for (let offset = 0; offset < p; offset++) {
    let sum = 0;
    for (let x = last - offset; x >= first; x -= p) {
      const i = Math.round(x);
      sum += Math.max(env[i - 1] ?? 0, env[i] ?? 0, env[i + 1] ?? 0);
    }
    if (sum > best) {
      best = sum;
      bestOffset = offset;
    }
  }
  return (last - bestOffset + 0.5) / RATE; // sample centre
};

/**
 * The live grid. A new period (tempo lock or swap) takes effect at once; a different phase
 * only once it has disagreed with the current grid for `holdS` seconds, so a fill or a
 * syncopated bar never moves the dancers.
 */
export class PhaseLock {
  grid: Grid | null = null;
  private candidate: number | null = null;
  private since = 0;

  constructor(
    private holdS = 4,
    private tolerance = 0.15, // beats
  ) {}

  reset() {
    this.grid = null;
    this.candidate = null;
  }

  update(time: number, period: number, anchor: number): Grid {
    if (!this.grid || Math.abs(this.grid.period - period) > 1e-6) {
      this.grid = { period, anchor };
      this.candidate = null;
      return this.grid;
    }
    if (Math.abs(phaseDiff(anchor, this.grid)) < this.tolerance) {
      this.candidate = null;
    } else if (this.candidate === null || Math.abs(phaseDiff(anchor, { period, anchor: this.candidate })) > 0.1) {
      this.candidate = anchor;
      this.since = time;
    } else if (time - this.since >= this.holdS) {
      this.grid = { period, anchor };
      this.candidate = null;
    }
    return this.grid;
  }
}

/**
 * Whole-song beat times (seconds) by dynamic programming (Ellis 2007): each beat's score is
 * its onset strength plus the best earlier beat, penalised for straying from `period`.
 * `n` = envelope samples to use.
 */
export const dpBeats = (env: Float32Array, n: number, period: number, tightness = 100): number[] => {
  const p = period * RATE;
  let sumSq = 0;
  for (let i = 0; i < n; i++) sumSq += env[i] * env[i];
  const scale = Math.sqrt(sumSq / Math.max(1, n)) || 1;
  const score = new Float32Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(2 * p);
  const hi = Math.max(1, Math.round(p / 2));
  for (let i = 0; i < n; i++) {
    let best = -Infinity;
    let arg = -1;
    for (let m = Math.max(0, i - lo); m <= i - hi; m++) {
      const s = score[m] - tightness * Math.log((i - m) / p) ** 2;
      if (s > best) {
        best = s;
        arg = m;
      }
    }
    score[i] = env[i] / scale + (arg >= 0 ? best : 0);
    back[i] = arg;
  }
  // Last beat: the best-scoring point within the final beat period.
  let end = n - 1;
  for (let i = Math.max(0, n - Math.round(p)); i < n; i++) if (score[i] > score[end]) end = i;
  const beats: number[] = [];
  for (let i = end; i >= 0; i = back[i]) beats.push((i + 0.5) / RATE); // sample centre
  return beats.reverse();
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

/** Typical beat period of a beat list (seconds). */
export const beatPeriod = (beats: number[]) => median(beats.slice(1).map((b, i) => b - beats[i]));

/** Fractional beat index at `time` from a beat list; straight-line beyond its ends. */
export const beatPosition = (beats: number[], time: number, period = beatPeriod(beats)): number => {
  if (!beats.length || !period) return 0;
  if (time <= beats[0]) return (time - beats[0]) / period;
  const last = beats.length - 1;
  if (time >= beats[last]) return last + (time - beats[last]) / period;
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] <= time) lo = mid;
    else hi = mid;
  }
  return lo + (time - beats[lo]) / (beats[lo + 1] - beats[lo]);
};
