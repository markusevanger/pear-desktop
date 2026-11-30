import { t } from '@/i18n';
import { createPlugin } from '@/utils';

// Plays a short "zoom in" on the page when navigating (opening an album, artist,
// playlist, search...).

const PAGES = '#browse-page, #search-page';
const EASE_GEORG = 'cubic-bezier(0.23, 0.82, 0.38, 1.01)';
// Called lazily: plugin files are also evaluated in the main process (for metadata),
// where browser globals like matchMedia don't exist. Top-level browser calls crash startup.
const prefersReducedMotion = () =>
  matchMedia('(prefers-reduced-motion: reduce)').matches;

const isWatch = (url: string | null | undefined) =>
  !!url && new URL(url).pathname.startsWith('/watch');

const onEntryChange = (event: Event) => {
  const nav = event.currentTarget as Navigation;
  const from = (event as Event & { from?: NavigationHistoryEntry }).from?.url;
  const to = nav.currentEntry?.url;
  // /watch is the player page: opening/closing it or changing songs isn't a page change.
  if (prefersReducedMotion() || isWatch(to) || isWatch(from)) return;

  // YTM commits the URL around when it swaps the page in; give it two frames to render.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const page = [...document.querySelectorAll<HTMLElement>(PAGES)].find(
        (el) => el.checkVisibility(),
      );
      page?.animate(
        [
          { opacity: 0, transform: 'scale(0.965)', transformOrigin: '50% 0' },
          { opacity: 1, transform: 'none', transformOrigin: '50% 0' },
        ],
        { duration: 380, easing: EASE_GEORG },
      );
    }),
  );
};

export default createPlugin({
  name: () => t('plugins.page-transition.name'),
  description: () => t('plugins.page-transition.description'),
  restartNeeded: false,
  config: { enabled: false },

  renderer: {
    start() {
      window.navigation.addEventListener('currententrychange', onEntryChange);
    },
    stop() {
      window.navigation.removeEventListener('currententrychange', onEntryChange);
    },
  },
});
