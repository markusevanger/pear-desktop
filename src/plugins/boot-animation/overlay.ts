// Boot animation overlay. Injected from the preload script (before any YTM code runs), so
// it's part of the window's first paint and never delays launch.
//
// Story (~2.2s):
//   0     - 0.55s  a pixel music note draws itself, pixel by pixel (bottom-left -> top-right)
//   0.55  - 0.75s  the note hops once; that beat sends a burst of equalizer bars out from the center
//   0.75  - 1.6s   bars dance, loudest in the middle; then they settle to single blocks
//   1.8   - 2.2s   the black screen dissolves into pixel tiles from the center outward, revealing
//                  the app; the note's pixels and the bars blink out in a random dither.
// Nothing is ever scaled or stretched: everything moves or blinks in whole pixel blocks.
// If YTM isn't ready by the settle point, the bars keep dancing until it is (max 10s).

const NOTE_PATH =
  'M4 12h4v2H4zm-2 2h2v4H2zm2 4h4v2H4zM8 6h2v12H8zm10 0h2v12h-2zm-6 8h2v4h-2zm2-2h4v2h-4zm0 6h4v2h-4zM10 4h8v2h-8z';
const CELL = 6; // screen px per note pixel (note grid is 12x12 -> 72px)
const BARS = 15;
const BLOCK = 8; // 6px block + 2px gap
const MAX_BLOCKS = 10;
const TILE = 32; // dissolve tile size

const DRAW_MS = 550;
const HOP_AT = 550;
const SETTLE_AT = 1600;
const EXIT_AT = 1800;
const EXIT_MS = 420;
const MAX_WAIT_MS = 10000;
const BG = '#070707';

const STYLE = `
  :host { all: initial; }
  canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }
  .stage {
    position: fixed; inset: 0;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 30px;
  }
  .note { position: relative; width: ${12 * CELL}px; height: ${12 * CELL}px; }
  .px { position: absolute; width: ${CELL}px; height: ${CELL}px; background: #fff; }
  .bars { display: flex; align-items: flex-end; gap: 4px; height: ${BLOCK * MAX_BLOCKS}px; }
  .bar {
    width: 8px; height: ${BLOCK - 2}px;
    background: linear-gradient(to top, #fff, #8d8d9a) bottom / 100% ${BLOCK * MAX_BLOCKS}px no-repeat;
    -webkit-mask: repeating-linear-gradient(to top, #000 0 6px, transparent 6px ${BLOCK}px);
    mask: repeating-linear-gradient(to top, #000 0 6px, transparent 6px ${BLOCK}px);
  }
`;

const ready = () =>
  document.readyState !== 'loading' && !!document.querySelector('ytmusic-player-bar');

// Rasterize the pixelarticons note onto its 12x12 grid of 2-unit pixels.
const noteCells = () => {
  const canvas = new OffscreenCanvas(24, 24);
  const ctx = canvas.getContext('2d')!;
  ctx.fill(new Path2D(NOTE_PATH));
  const data = ctx.getImageData(0, 0, 24, 24).data;
  const cells: [number, number][] = [];
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) {
      if (data[((y * 2 + 1) * 24 + (x * 2 + 1)) * 4 + 3] > 128) cells.push([x, y]);
    }
  }
  // Draw order: bottom-left to top-right, like a stroke being sketched.
  return cells.sort((a, b) => a[0] - a[1] - (b[0] - b[1]));
};

const play = (host: HTMLElement) => {
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${STYLE}</style><canvas></canvas><div class="stage"><div class="note"></div><div class="bars">${'<div class="bar"></div>'.repeat(BARS)}</div></div>`;
  const canvas = root.querySelector('canvas')!;
  const note = root.querySelector<HTMLElement>('.note')!;
  const bars = [...root.querySelectorAll<HTMLElement>('.bar')];

  // Background as tiles so it can dissolve later. Each tile gets a dissolve threshold:
  // mostly distance from center, plus noise so the edge is ragged like a dither.
  const dpr = devicePixelRatio || 1;
  const ctx = canvas.getContext('2d')!;
  let tiles: { x: number; y: number; at: number }[] = [];
  const layout = () => {
    canvas.width = Math.ceil(innerWidth * dpr);
    canvas.height = Math.ceil(innerHeight * dpr);
    const cols = Math.ceil(innerWidth / TILE);
    const rows = Math.ceil(innerHeight / TILE);
    const cx = cols / 2;
    const cy = rows / 2;
    const maxDist = Math.hypot(cx, cy);
    tiles = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / maxDist;
        tiles.push({ x, y, at: d * 0.7 + Math.random() * 0.3 });
      }
    }
  };
  const paintTiles = (progress: number) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = BG;
    const size = TILE * dpr;
    for (const tile of tiles) {
      if (tile.at >= progress) ctx.fillRect(tile.x * size, tile.y * size, size + 1, size + 1);
    }
  };
  layout();
  paintTiles(0);

  // The note's pixels.
  const pixels = noteCells().map(([x, y], order) => {
    const px = document.createElement('div');
    px.className = 'px';
    px.style.left = `${x * CELL}px`;
    px.style.top = `${y * CELL}px`;
    px.style.opacity = '0';
    note.append(px);
    return { px, order };
  });
  const drawStep = DRAW_MS / pixels.length;

  const start = performance.now();
  let hopped = false;
  let exitAt = 0;

  const frame = (now: number) => {
    const ms = now - start;

    // Beat 1: draw the note pixel by pixel.
    for (const { px, order } of pixels) {
      if (px.style.opacity === '0' && ms >= order * drawStep && !exitAt) px.style.opacity = '1';
    }

    // Beat 2: the hop (in whole pixels, no squash).
    if (!hopped && ms >= HOP_AT) {
      hopped = true;
      note.animate(
        [
          { transform: 'translateY(0)' },
          { transform: `translateY(-${CELL * 2}px)` },
          { transform: 'translateY(0)' },
        ],
        { duration: 220, easing: 'steps(6, jump-none)' },
      );
    }

    // Beat 3: bars burst from the center after the hop, dance, then settle.
    const t = ms / 1000;
    const sinceHop = Math.max(0, ms - HOP_AT - 80);
    const mid = (BARS - 1) / 2;
    const settling = ms >= SETTLE_AT && (ready() || ms > MAX_WAIT_MS) ? 1 : 0;
    bars.forEach((bar, i) => {
      const fromCenter = Math.abs(i - mid) / mid;
      const reached = sinceHop > fromCenter * 160; // ripple outward from the center
      const wave = 0.5 + 0.5 * Math.sin(t * 8 - fromCenter * 4);
      const wobble = 0.65 + 0.35 * Math.sin(t * 3.3 + i * 1.9);
      const loudness = 1 - fromCenter * 0.55;
      const level = reached && !settling ? wave * wobble * loudness : 0;
      bar.style.height = `${Math.max(1, Math.round(level * MAX_BLOCKS)) * BLOCK - 2}px`;
    });

    // Exit: dissolve the screen, blink out the note and bars in a random dither.
    if (!exitAt && settling && ms >= EXIT_AT) exitAt = now;
    if (exitAt) {
      const p = Math.min(1, (now - exitAt) / EXIT_MS);
      paintTiles(p * p); // starts slow in the middle, accelerates outward
      for (const { px } of pixels) {
        if (px.style.opacity !== '0' && Math.random() < p * 0.35) px.style.opacity = '0';
      }
      for (const bar of bars) {
        if (bar.style.opacity !== '0' && Math.random() < p * 0.35) bar.style.opacity = '0';
      }
      if (p >= 1) return host.remove();
    }
    requestAnimationFrame(frame);
  };

  addEventListener('resize', () => {
    layout();
    if (!exitAt) paintTiles(0);
  });
  requestAnimationFrame(frame);
};

// Reduce motion: the note on black, faded out as soon as YTM is ready.
const playStill = (host: HTMLElement) => {
  host.style.background = BG;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${STYLE}</style><div class="stage"><div class="note">${noteCells()
    .map(([x, y]) => `<div class="px" style="left:${x * CELL}px;top:${y * CELL}px"></div>`)
    .join('')}</div></div>`;
  const start = performance.now();
  const check = () => {
    if (ready() || performance.now() - start > MAX_WAIT_MS) {
      host
        .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, fill: 'forwards' })
        .finished.then(() => host.remove(), () => host.remove());
    } else setTimeout(check, 100);
  };
  check();
};

export const showBootAnimation = () => {
  const mount = () => {
    const host = document.createElement('div');
    host.id = 'pear-boot-animation';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    // On <html>, not <body>: it exists from the first moment and YTM doesn't replace it.
    document.documentElement.append(host);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) playStill(host);
    else play(host);
  };
  if (document.documentElement) return mount();
  new MutationObserver((_, observer) => {
    if (!document.documentElement) return;
    observer.disconnect();
    mount();
  }).observe(document, { childList: true });
};
