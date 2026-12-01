import type { Vibe } from './vibe';

export type DancersConfig = {
  enabled: boolean;
  /** Names of the dancers that are switched on (files in the dancers folder). */
  active: string[];
  /** Only one dancer out at a time: a different one per song (from the vibe matches if auto). */
  oneAtATime: boolean;
  /** Only bring out the dancers whose vibe matches the song's (measured from the audio). */
  autoVibe: boolean;
  /** Per dancer: the vibes it comes out for (empty = all). Absent = its own, from how fast it steps. */
  vibes: Record<string, Vibe[]>;
  /** Display height in CSS px. */
  size: number;
  /** Where dancers were dragged to, as fractions of the window (0..1). Absent = default row. */
  positions: Record<string, { x: number; y: number }>;
};

/** Written next to each spritesheet (<name>.webp) as <name>.json. */
export type DancerManifest = {
  name: string;
  frames: number;
  cols: number;
  /** Frame size in sheet pixels (sheets are made at 2x the display size). */
  frameWidth: number;
  frameHeight: number;
  /** Per-frame delay from the source GIF, in centiseconds. */
  delaysCs: number[];
  /** Frames where the dancer lands a step (body lowest), detected offline. Optional. */
  steps?: number[];
};
