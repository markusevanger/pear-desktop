// A song's vibe from our own audio analysis (no lookups): how bright, punchy and busy it is,
// and how steady its beat. Thresholds tuned on the in-app meter (20 samples/s) over 13 songs
// labelled by ear; rough on purpose: it only decides which dancers come out. Pure (no DOM).

import type { DancerManifest } from './types';

export type Vibe = 'chill' | 'groove' | 'hype' | 'ambient';
export const VIBES: Vibe[] = ['chill', 'groove', 'hype', 'ambient'];

export type VibeStats = {
  /** Mean positive spectral flux (dB per bin per frame): how sharp the hits are. */
  punch: number;
  /** Energy above 4 kHz relative to all of it (dB): dull/mellow vs bright. */
  bright: number;
  /** Strong onsets per second. */
  hits: number;
  /** Mean beat steadiness from the tracker (0..1). */
  periodicity: number;
};

export const classify = ({ punch, bright, hits, periodicity }: VibeStats): Vibe => {
  if (punch < 2.4 || hits < 0.15) return 'ambient'; // soft, or hardly any hits
  if (bright > -20 || punch > 4.9) return 'hype'; // very bright, or very hard-hitting
  if (periodicity >= 0.3) return 'groove'; // steady dance beat
  return bright < -27 ? 'chill' : 'groove'; // dark and mellow vs the rest
};

const FLOOR_DB = -140;
const DECIDE_AFTER_S = 20; // first guess
const SETTLE_AFTER_S = 60; // final answer (then cached for the song)

/** Running vibe stats over the heard part of a song. Feed ~20 times a second. */
export class VibeMeter {
  private prev: Float32Array | null = null;
  private frames = 0;
  private fluxSum = 0;
  private brightSum = 0;
  private perSum = 0;
  private hits = 0;
  private lastFlux = 0;
  private rising = false;
  seconds = 0;

  add(binsDb: Float32Array, binHz: number, periodicity: number, dt: number) {
    let all = 0;
    let high = 0;
    let flux = 0;
    const prev = this.prev ?? new Float32Array(binsDb.length).fill(FLOOR_DB);
    for (let i = 1; i < binsDb.length; i++) {
      const db = binsDb[i] > FLOOR_DB ? binsDb[i] : FLOOR_DB;
      const power = 10 ** (db / 10);
      all += power;
      if (i * binHz >= 4000) high += power;
      flux += Math.max(0, db - prev[i]);
      prev[i] = db;
    }
    this.prev = prev;
    flux /= binsDb.length;
    // A hit: a local peak of flux well above the song's average so far.
    const mean = this.frames ? this.fluxSum / this.frames : flux;
    if (this.rising && flux < this.lastFlux && this.lastFlux > 2 * mean) this.hits++;
    this.rising = flux > this.lastFlux;
    this.lastFlux = flux;
    this.frames++;
    this.fluxSum += flux;
    this.brightSum += 10 * Math.log10((high + 1e-14) / (all + 1e-12));
    this.perSum += periodicity;
    this.seconds += dt;
  }

  stats(): VibeStats {
    const n = Math.max(1, this.frames);
    return { punch: this.fluxSum / n, bright: this.brightSum / n, hits: this.hits / Math.max(1, this.seconds), periodicity: this.perSum / n };
  }

  /** null until enough has been heard; `settled` once the answer won't change any more. */
  vibe(): { vibe: Vibe; settled: boolean } | null {
    if (this.seconds < DECIDE_AFTER_S) return null;
    return { vibe: classify(this.stats()), settled: this.seconds >= SETTLE_AFTER_S };
  }
}

/** A dancer's own vibe, from how fast it steps: quick steppers are hype, slow swayers chill. */
export const defaultVibe = (manifest: DancerManifest): Vibe => {
  const loopSeconds = manifest.delaysCs.reduce((sum, cs) => sum + (cs > 1 ? cs : 10), 0) / 100;
  const stepsPerSecond = (manifest.steps?.length ?? 0) / Math.max(0.1, loopSeconds);
  if (stepsPerSecond >= 1.9) return 'hype';
  return stepsPerSecond >= 1.2 ? 'groove' : 'chill';
};

/** Vibes a dancer comes out for: the user's choice, else its own. Empty = every vibe. */
export const vibesOf = (manifest: DancerManifest, chosen: Record<string, Vibe[]> | undefined): Vibe[] =>
  chosen?.[manifest.name] ?? [defaultVibe(manifest)];

/**
 * Which of the active dancers come out for a song's vibe. Ambient songs with no ambient dancers
 * get the chill ones; if nobody matches at all, everyone dances.
 */
export const pickForVibe = (active: DancerManifest[], vibe: Vibe | null, chosen: Record<string, Vibe[]> | undefined) => {
  if (!vibe) return active;
  const matching = (v: Vibe) => active.filter((m) => {
    const vibes = vibesOf(m, chosen);
    return !vibes.length || vibes.includes(v);
  });
  const picked = matching(vibe);
  if (picked.length) return picked;
  if (vibe === 'ambient' && matching('chill').length) return matching('chill');
  return active;
};
