export type DancersConfig = {
  enabled: boolean;
  /** Names of the dancers that are switched on (files in the dancers folder). */
  active: string[];
  /** Display height in CSS px. */
  size: number;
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
};
