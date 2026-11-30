// Two-color palette from the album cover: the most prominent color, plus the
// most prominent color that clearly contrasts with it. Exposed to themes as
// --ytmusic-album-color-a / --ytmusic-album-color-b ("r, g, b").

export type RGB = [number, number, number];

const SAMPLE_SIZE = 48;
// Perceptual distance (Oklab) a second color needs to count as "contrasting".
const MIN_CONTRAST = 0.18;

const toLinear = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

const toOklab = ([r, g, b]: RGB): RGB => {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

const distance = (a: RGB, b: RGB) => {
  const [l1, a1, b1] = toOklab(a);
  const [l2, a2, b2] = toOklab(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
};

/** Picks [prominent, contrasting] from RGBA pixel data. Pure, so it can be checked without a DOM. */
export const pickPalette = (pixels: Uint8ClampedArray): [RGB, RGB] | null => {
  // 4 bits per channel: 4096 buckets, each keeps a running sum to average its members.
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 200) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    bucket.n++;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    buckets.set(key, bucket);
  }
  if (buckets.size === 0) return null;

  // Score = area, boosted for saturated colors and damped for near-black/near-white,
  // so a small vivid detail can beat a large grey field.
  const candidates = [...buckets.values()].map(({ n, r, g, b }) => {
    const color: RGB = [r / n, g / n, b / n];
    const max = Math.max(...color);
    const min = Math.min(...color);
    const saturation = max === 0 ? 0 : (max - min) / max;
    const extreme = max < 28 || min > 235 ? 0.15 : 1;
    return { color, score: n * (0.25 + saturation) * extreme };
  });
  candidates.sort((x, y) => y.score - x.score);

  const primary = candidates[0].color;
  let secondary: RGB | null = null;
  let best = 0;
  for (const { color, score } of candidates) {
    const d = distance(primary, color);
    if (d < MIN_CONTRAST) continue;
    const value = score * d;
    if (value > best) {
      best = value;
      secondary = color;
    }
  }

  // Single-color cover: fall back to the complementary hue of the primary
  // (or, for grey/black/white, its lightness-inverted color).
  const round = (c: RGB): RGB => [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])];
  return [round(primary), round(secondary ?? complementary(primary))];
};

const complementary = ([r, g, b]: RGB): RGB => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  // Hue rotation is a no-op without saturation, so invert lightness instead.
  if (max - min < 20) return [255 - r, 255 - g, 255 - b];
  return [max + min - r, max + min - g, max + min - b];
};

export const extractPalette = async (url: string): Promise<[RGB, RGB] | null> => {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = url;
  await image.decode();

  const canvas = new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return pickPalette(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
};
