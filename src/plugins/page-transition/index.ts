import { t } from '@/i18n';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

// Page transitions.
// Opening something with a cover (album, playlist, artist): the cover you clicked lifts off
// the list, then morphs onto the new page's header cover slot as soon as that slot is laid
// out (it doesn't wait for the full-size image: the flying copy already shows the same art).
// The flight tracks the slot every frame, so layout shifts during it don't cause a jump.
// Everything else (back, search, no cover) gets a slide-and-fade once the page rendered.

const PAGES = '#browse-page, #search-page';
const CARDS =
  'ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer, ytmusic-multi-row-list-item-renderer';
// Clicks on these inside a card don't open the card's page.
const NOT_OPENING =
  'button, yt-button-shape, ytmusic-menu-renderer, ytmusic-play-button-renderer, tp-yt-paper-icon-button';
const HEADERS =
  'ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ytmusic-immersive-header-renderer, ytmusic-visual-header-renderer';
const LIFT_MS = 120;
const MORPH_MS = 340;
const GIVE_UP_MS = 3000;
const CLICK_MAX_AGE_MS = 1500;
// Keep the flying copy over the real cover at most this long while the real one loads.
const SWAP_MAX_MS = 2000;

// ease-georg, cubic-bezier(0.23, 0.82, 0.38, 1.01), for the JS-driven flight.
const EASE_GEORG = 'cubic-bezier(0.23, 0.82, 0.38, 1.01)';
const easeGeorg = (x: number) => {
  // Solve bezier x(t) = x by Newton steps, return y(t).
  const [x1, y1, x2, y2] = [0.23, 0.82, 0.38, 1.01];
  const bx = (t: number) => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t ** 2 * (1 - t) + t ** 3;
  const by = (t: number) => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t ** 2 * (1 - t) + t ** 3;
  let t = x;
  for (let i = 0; i < 6; i++) {
    const dx = (bx(t + 1e-4) - bx(t)) / 1e-4;
    if (!dx) break;
    t = Math.min(1, Math.max(0, t - (bx(t) - x) / dx));
  }
  return by(t);
};

// Called lazily: plugin files are also evaluated in the main process (for metadata),
// where browser globals like matchMedia don't exist. Top-level browser calls crash startup.
const prefersReducedMotion = () =>
  matchMedia('(prefers-reduced-motion: reduce)').matches;

const isWatch = (url: string | null | undefined) =>
  !!url && new URL(url).pathname.startsWith('/watch');

type Origin = { rect: DOMRect; src: string; radius: string; at: number; stale: Set<string> };

const state = {
  pending: false,
  /** The pending navigation is back/forward: it slides in instead of the staggered entrance. */
  back: false,
  giveUp: 0,
  lastFinish: 0,
  navAt: 0,
  progressObserver: null as MutationObserver | null,
  origin: null as Origin | null,
  ghost: null as HTMLImageElement | null,
  frame: 0,
};

const visiblePage = () =>
  [...document.querySelectorAll<HTMLElement>(PAGES)].find((el) =>
    el.checkVisibility(),
  );

const headerImages = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLImageElement>(`:is(${HEADERS}) img`)];

// Staggered entrance, played once per navigation from here (not from theme CSS): CSS
// animations replay whenever YTM re-inserts or re-shows an element, and YTM sometimes renders
// a page twice, which made entrances play twice. Only what's on screen is animated.
// Never animates the page element itself: a transform on it makes it the containing block
// for themes' `position: fixed` backgrounds (#browse-page::before) -> grey box.
const SHELVES = 'ytmusic-section-list-renderer > #contents > *';
const ITEMS =
  ':is(ytmusic-carousel #items, ytmusic-grid-renderer #items, ytmusic-playlist-shelf-renderer #contents, ytmusic-shelf-renderer #contents) > *';
const HEADER_TEXT = `:is(${HEADERS}) :is(.title, .strapline, .subtitle, .second-subtitle, .facepile-container, .description, yt-description-preview-view-model, .action-buttons, .buttons, #action-buttons)`;
// Snappy: the last on-screen item starts at most ~0.4s in, everything done by ~0.75s.
const ENTER_MS = 360;
const SHELF_STAGGER = 50;
const ITEM_STAGGER = 24;
const MAX_SHELVES = 5;
const MAX_ITEMS = 8;

const onScreen = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight && r.width > 0;
};

const rise = (el: Element, delay: number, tilt = 0) =>
  el.animate(
    [
      { opacity: 0, transform: `translateY(18px) scale(0.97) rotate(${tilt}deg)` },
      { opacity: 1, transform: 'none' },
    ],
    { duration: ENTER_MS, delay, easing: EASE_GEORG, fill: 'backwards' },
  );

const staggerIn = (page: HTMLElement) => {
  page.querySelectorAll(HEADER_TEXT).forEach((el, i) => {
    if (onScreen(el)) rise(el, 40 + i * 35);
  });
  const shelves = [...page.querySelectorAll(SHELVES)].filter(onScreen);
  shelves.forEach((shelf, s) => {
    const shelfDelay = Math.min(s, MAX_SHELVES) * SHELF_STAGGER;
    const items = [...shelf.querySelectorAll(ITEMS)].filter(onScreen);
    if (!items.length) return void rise(shelf, shelfDelay);
    items.forEach((item, i) => {
      // Cards (not rows) come in slightly crooked, alternating, then straighten.
      const tilt = item.localName === 'ytmusic-two-row-item-renderer' ? (i % 2 ? 0.8 : -0.8) : 0;
      rise(item, shelfDelay + Math.min(i, MAX_ITEMS) * ITEM_STAGGER, tilt);
    });
  });
};

const place = (el: HTMLElement, r: { left: number; top: number; width: number; height: number }) => {
  el.style.left = `${r.left}px`;
  el.style.top = `${r.top}px`;
  el.style.width = `${r.width}px`;
  el.style.height = `${r.height}px`;
};

const endTransition = () => {
  cancelAnimationFrame(state.frame);
  delete document.documentElement.dataset.pageTransition;
};

const dropGhost = (fade: boolean) => {
  endTransition();
  const ghost = state.ghost;
  state.ghost = null;
  if (!ghost) return;
  if (!fade) return ghost.remove();
  ghost
    .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' })
    .finished.then(() => ghost.remove(), () => ghost.remove());
};

// Step 1: lift a copy of the clicked cover right where it was; the old page fades out.
const liftGhost = (origin: Origin) => {
  dropGhost(false);
  const ghost = document.createElement('img');
  ghost.src = origin.src;
  Object.assign(ghost.style, {
    position: 'fixed',
    margin: '0',
    objectFit: 'cover',
    zIndex: '9999',
    pointerEvents: 'none',
    borderRadius: origin.radius,
    boxShadow: '0 24px 60px -12px rgba(0,0,0,0.7)',
  });
  place(ghost, origin.rect);
  document.body.append(ghost);
  document.documentElement.dataset.pageTransition = 'entering';
  ghost.animate([{ transform: 'none' }, { transform: 'scale(1.05)' }], {
    duration: LIFT_MS,
    easing: EASE_GEORG,
  });
  state.ghost = ghost;
};

// The new header's main cover: the largest image inside a header thumbnail, laid out and
// sized. Before YTM reports the page rendered, the old page's header may still be there, so
// only accept an image whose src wasn't on screen at click time (placeholders count as new
// only after the render signal).
const findTarget = (page: HTMLElement, origin: Origin) => {
  const rendered = state.lastFinish > state.navAt;
  let best: HTMLImageElement | undefined;
  let bestArea = 0;
  for (const img of headerImages(page)) {
    if (!img.closest('ytmusic-thumbnail-renderer, #thumbnail')) continue;
    const fresh = img.src && !img.src.startsWith('data:') && !origin.stale.has(img.src);
    if (!fresh && !rendered) continue;
    const r = img.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width >= 48 && img.checkVisibility() && area > bestArea) {
      best = img;
      bestArea = area;
    }
  }
  return best;
};

// Step 2 + 3: wait for the slot, then fly onto it, re-measuring it every frame.
const flyWhenReady = (origin: Origin) => {
  const deadline = performance.now() + GIVE_UP_MS;
  const wait = () => {
    if (!state.ghost) return;
    if (performance.now() > deadline) return dropGhost(true);
    const page = visiblePage();
    const target = page && findTarget(page, origin);
    if (!page || !target) {
      state.frame = requestAnimationFrame(wait);
      return;
    }
    fly(page, target);
  };
  state.frame = requestAnimationFrame(wait);
};

const fly = (page: HTMLElement, target: HTMLImageElement) => {
  const ghost = state.ghost;
  if (!ghost) return;
  // Settle running header animations (YTM/theme) so the slot is at its final spot.
  target.closest(HEADERS)?.getAnimations({ subtree: true }).forEach((a) => a.finish());
  target.style.visibility = 'hidden';
  delete document.documentElement.dataset.pageTransition;
  staggerIn(page);

  ghost.getAnimations().forEach((a) => a.cancel());
  const from = ghost.getBoundingClientRect();
  const fromRadius = parseFloat(ghost.style.borderRadius) || 8;
  const toRadius = parseFloat(getComputedStyle(target).borderRadius) || 12;
  const start = performance.now();

  const step = (now: number) => {
    const p = Math.min(1, (now - start) / MORPH_MS);
    const e = easeGeorg(p);
    const to = target.getBoundingClientRect(); // live: follows layout shifts mid-flight
    place(ghost, {
      left: from.left + (to.left - from.left) * e,
      top: from.top + (to.top - from.top) * e,
      width: from.width + (to.width - from.width) * e,
      height: from.height + (to.height - from.height) * e,
    });
    ghost.style.borderRadius = `${fromRadius + (toRadius - fromRadius) * e}px`;
    if (p < 1) {
      state.frame = requestAnimationFrame(step);
      return;
    }
    handOff(ghost, target);
  };
  state.frame = requestAnimationFrame(step);
};

// Landed: keep the copy pinned over the slot until the real cover has loaded, then swap.
const handOff = (ghost: HTMLImageElement, target: HTMLImageElement) => {
  const swap = () => {
    target.style.visibility = '';
    if (state.ghost === ghost) state.ghost = null;
    ghost.remove();
  };
  const loaded = () =>
    target.complete && target.naturalWidth > 1 && !target.src.startsWith('data:');
  if (loaded()) return swap();
  ghost.style.boxShadow = 'none';
  const until = performance.now() + SWAP_MAX_MS;
  const pin = () => {
    if (state.ghost !== ghost) return;
    if (loaded() || performance.now() > until) return swap();
    place(ghost, target.getBoundingClientRect());
    state.frame = requestAnimationFrame(pin);
  };
  state.frame = requestAnimationFrame(pin);
};

// Back/forward: one quick slide of the whole page in from the left (like a native back),
// not the staggered entrance. Animates the page's children, never the page element itself.
const BACK_MS = 260;
const slideBack = () => {
  state.pending = false;
  clearTimeout(state.giveUp);
  requestAnimationFrame(() => {
    for (const child of visiblePage()?.children ?? []) {
      child.animate(
        [
          { opacity: 0, transform: 'translateX(-32px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: BACK_MS, easing: EASE_GEORG },
      );
    }
  });
};

// Plain transition for navigations without a clicked cover.
const playPlain = () => {
  state.pending = false;
  clearTimeout(state.giveUp);
  requestAnimationFrame(() => {
    const page = visiblePage();
    if (page) staggerIn(page);
  });
};

// "Page rendered" signals: YTM's navigation-finish event, or its top loading bar hiding.
// Either may arrive before or after the URL change, so both orders are handled.
const onFinished = () => {
  state.lastFinish = performance.now();
  if (state.pending) (state.back ? slideBack : playPlain)();
};

const onEntryChange = (event: Event) => {
  const nav = event.currentTarget as Navigation;
  const from = (event as Event & { from?: NavigationHistoryEntry }).from?.url;
  const to = nav.currentEntry?.url;
  const origin =
    state.origin && performance.now() - state.origin.at < CLICK_MAX_AGE_MS ? state.origin : null;
  state.origin = null;

  // /watch is the player page: opening/closing it or changing songs isn't a page change.
  if (prefersReducedMotion() || isWatch(to) || isWatch(from)) return dropGhost(false);

  state.back = (event as Event & { navigationType?: string }).navigationType === 'traverse';
  const finishedJustBefore = performance.now() - state.lastFinish < 300;
  state.navAt = finishedJustBefore ? state.lastFinish - 1 : performance.now();
  if (origin) {
    liftGhost(origin);
    flyWhenReady(origin);
    return;
  }
  if (finishedJustBefore) return (state.back ? slideBack : playPlain)();
  state.pending = true;
  clearTimeout(state.giveUp);
  state.giveUp = window.setTimeout(() => (state.pending = false), GIVE_UP_MS);
  // Back/forward: YTM restores the page from memory and sends no "finished" signal, so
  // slide it in once it's on screen (unless its loading bar says it's fetching after all).
  if (state.back) {
    requestAnimationFrame(() => {
      const loading = document.querySelector('yt-page-navigation-progress:not([hidden])');
      if (state.pending && !loading) slideBack();
    });
  }
};

const cardImage = (el: Element | null) => {
  if (!el?.closest || el.closest(NOT_OPENING)) return null;
  return el.closest(CARDS)?.querySelector<HTMLImageElement>('img[src]') ?? null;
};

// Capture phase: runs before YTM handles the click and swaps the page.
const onClick = (event: MouseEvent) => {
  const img = cardImage(event.target as Element | null);
  const rect = img?.getBoundingClientRect();
  if (!img || !rect?.width) return;
  state.origin = {
    rect,
    src: img.currentSrc || img.src,
    radius: getComputedStyle(img).borderRadius || '8px',
    at: performance.now(),
    stale: new Set(headerImages(document).map((i) => i.src).filter(Boolean)),
  };
};

const watchProgressBar = async () => {
  // Rendered by YTM some time after the plugin starts.
  const bar = await waitForElement<HTMLElement>('yt-page-navigation-progress', {
    maxRetry: 100, // give up after ~10s; yt-navigate-finish still works without it
    retryInterval: 100,
  });
  state.progressObserver?.disconnect();
  state.progressObserver = new MutationObserver(() => {
    if (bar.hasAttribute('hidden')) onFinished();
  });
  state.progressObserver.observe(bar, { attributes: true, attributeFilter: ['hidden'] });
};

export default createPlugin({
  name: () => t('plugins.page-transition.name'),
  description: () => t('plugins.page-transition.description'),
  restartNeeded: false,
  config: { enabled: false },
  // While a cover is lifting/waiting, the page stays hidden: the old one fades out as the
  // cover lifts, the new one fades in as it flies.
  stylesheets: [
    `html[data-page-transition='entering'] :is(${PAGES}) > * {
       opacity: 0 !important;
       transition: opacity 120ms ease-in;
     }`,
  ],

  renderer: {
    start() {
      window.navigation.addEventListener('currententrychange', onEntryChange);
      document.addEventListener('yt-navigate-finish', onFinished);
      document.addEventListener('click', onClick, { capture: true });
      void watchProgressBar();
    },
    stop() {
      window.navigation.removeEventListener('currententrychange', onEntryChange);
      document.removeEventListener('yt-navigate-finish', onFinished);
      document.removeEventListener('click', onClick, { capture: true });
      state.progressObserver?.disconnect();
      state.progressObserver = null;
      state.pending = false;
      state.origin = null;
      clearTimeout(state.giveUp);
      dropGhost(false);
    },
  },
});
