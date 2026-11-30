// Real-time beat clock from bass onsets. Pure (no DOM) so it can be checked offline.
//
// 1. Onsets: per frame, take the bass-band energy; its rise (spectral flux) above an
//    adaptive threshold (mean + 1.5 std over ~0.7s) marks a kick.
// 2. Tempo: gaps between onsets in the last 8s vote for a BPM, folded into 70-140 so
//    laid-back songs (~70-90) keep their own tempo instead of being read at double time,
//    and fast ones (>140) count in half time. The winner is eased in so it doesn't jump.
// 3. Phase: a running beat count advances with the tempo and is nudged toward each kick,
//    so it locks onto the music's downbeats (a simple phase-locked loop).

const FLUX_WINDOW = 43; // frames (~0.7s at 60fps)
const MIN_ONSET_GAP = 0.25; // s
const ONSET_HISTORY = 8; // s
const BPM_MIN = 70;
const BPM_MAX = 140;
const PHASE_PULL = 0.18; // how hard each kick nudges the beat clock
const TEMPO_EASE = 0.25;

export class BeatTracker {
  bpm = 120;
  /** Beats elapsed, fractional. Integer crossings are beats. */
  beats = 0;
  private prevEnergy = 0;
  private flux: number[] = [];
  private onsets: number[] = [];
  private lastOnset = -Infinity;
  private lastTempoUpdate = 0;
  private lastTime: number | null = null;

  reset() {
    this.flux = [];
    this.onsets = [];
    this.lastOnset = -Infinity;
    this.prevEnergy = 0;
  }

  /** `energy`: bass-band energy this frame (any scale). `time` in seconds. */
  update(time: number, energy: number, playing: boolean) {
    const dt = this.lastTime === null ? 0 : Math.min(0.1, time - this.lastTime);
    this.lastTime = time;
    if (!playing) return;

    this.beats += (dt * this.bpm) / 60;

    const rise = Math.max(0, energy - this.prevEnergy);
    this.prevEnergy = energy;
    this.flux.push(rise);
    if (this.flux.length > FLUX_WINDOW) this.flux.shift();
    const mean = this.flux.reduce((a, b) => a + b, 0) / this.flux.length;
    const std = Math.sqrt(this.flux.reduce((a, b) => a + (b - mean) ** 2, 0) / this.flux.length);

    if (rise > mean + 1.5 * std && rise > 0 && time - this.lastOnset > MIN_ONSET_GAP) {
      this.lastOnset = time;
      this.onsets.push(time);
      // Pull the clock toward the nearest whole beat.
      const frac = this.beats - Math.floor(this.beats);
      const error = frac < 0.5 ? -frac : 1 - frac;
      this.beats += error * PHASE_PULL;
    }
    while (this.onsets.length && time - this.onsets[0] > ONSET_HISTORY) this.onsets.shift();

    if (time - this.lastTempoUpdate > 1) {
      this.lastTempoUpdate = time;
      const estimate = this.estimateBpm();
      if (estimate) this.bpm += (estimate - this.bpm) * TEMPO_EASE;
    }
  }

  private estimateBpm() {
    if (this.onsets.length < 4) return null;
    const votes = new Float32Array(BPM_MAX + 1);
    for (let i = 0; i < this.onsets.length; i++) {
      for (let j = i + 1; j < this.onsets.length; j++) {
        const gap = this.onsets[j] - this.onsets[i];
        if (gap < 0.25 || gap > 2.4) continue;
        let bpm = 60 / gap;
        while (bpm < BPM_MIN) bpm *= 2;
        while (bpm > BPM_MAX) bpm /= 2;
        // Spread each vote over neighbours so close estimates reinforce each other.
        const b = Math.round(bpm);
        for (let d = -2; d <= 2; d++) {
          if (b + d >= BPM_MIN && b + d <= BPM_MAX) votes[b + d] += 1 / (1 + Math.abs(d));
        }
      }
    }
    let best = 0;
    for (let b = BPM_MIN; b <= BPM_MAX; b++) if (votes[b] > votes[best]) best = b;
    return best || null;
  }
}

/**
 * How many beats one loop of a dancer should span (1, 2, 4 or 8). Rounds toward slower: a
 * dancer never moves more than ~1.2x its natural speed; if keeping up would be faster than
 * that, it spans twice the beats instead (half-time dancing on fast songs).
 */
export const beatsPerLoop = (loopSeconds: number, bpm: number) => {
  const natural = loopSeconds / (60 / bpm); // beats the loop lasts at its own speed
  const exponent = Math.ceil(Math.log2(Math.max(natural, 0.5)) - 0.3);
  return 2 ** Math.min(3, Math.max(0, exponent));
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
