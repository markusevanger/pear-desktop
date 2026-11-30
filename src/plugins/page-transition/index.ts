import { t } from '@/i18n';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

// Plays a short "zoom in" on the page when navigating (opening an album, artist,
// playlist, search...), once the new page has actually rendered.

const PAGES = '#browse-page, #search-page';
const EASE_GEORG = 'cubic-bezier(0.23, 0.82, 0.38, 1.01)';
// No "page done" signal within this time: skip the animation rather than play it late.
const GIVE_UP_MS = 3000;

// Called lazily: plugin files are also evaluated in the main process (for metadata),
// where browser globals like matchMedia don't exist. Top-level browser calls crash startup.
const prefersReducedMotion = () =>
  matchMedia('(prefers-reduced-motion: reduce)').matches;

const isWatch = (url: string | null | undefined) =>
  !!url && new URL(url).pathname.startsWith('/watch');

const state = {
  pending: false,
  giveUp: 0,
  lastFinish: 0,
  progressObserver: null as MutationObserver | null,
};

const play = () => {
  state.pending = false;
  clearTimeout(state.giveUp);
  requestAnimationFrame(() => {
    const page = [...document.querySelectorAll<HTMLElement>(PAGES)].find((el) =>
      el.checkVisibility(),
    );
    page?.animate(
      [
        { opacity: 0, transform: 'scale(0.965)', transformOrigin: '50% 0' },
        { opacity: 1, transform: 'none', transformOrigin: '50% 0' },
      ],
      { duration: 380, easing: EASE_GEORG },
    );
  });
};

// "Page rendered" signals: YTM's navigation-finish event, or its top loading bar hiding.
// Either may arrive before or after the URL change, so both orders are handled.
const onFinished = () => {
  state.lastFinish = performance.now();
  if (state.pending) play();
};

const onEntryChange = (event: Event) => {
  const nav = event.currentTarget as Navigation;
  const from = (event as Event & { from?: NavigationHistoryEntry }).from?.url;
  const to = nav.currentEntry?.url;
  // /watch is the player page: opening/closing it or changing songs isn't a page change.
  if (prefersReducedMotion() || isWatch(to) || isWatch(from)) return;

  if (performance.now() - state.lastFinish < 300) return play();
  state.pending = true;
  clearTimeout(state.giveUp);
  state.giveUp = window.setTimeout(() => (state.pending = false), GIVE_UP_MS);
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

  renderer: {
    start() {
      window.navigation.addEventListener('currententrychange', onEntryChange);
      document.addEventListener('yt-navigate-finish', onFinished);
      void watchProgressBar();
    },
    stop() {
      window.navigation.removeEventListener('currententrychange', onEntryChange);
      document.removeEventListener('yt-navigate-finish', onFinished);
      state.progressObserver?.disconnect();
      state.progressObserver = null;
      state.pending = false;
      clearTimeout(state.giveUp);
    },
  },
});
