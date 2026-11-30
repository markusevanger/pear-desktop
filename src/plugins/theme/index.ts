import { t } from '@/i18n';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

import base from './base.css?inline';
import overrides from './overrides.css?inline';

// The app's own theme, built in (it used to be two loose CSS files loaded through the
// "themes" setting, which injected them only after the page had loaded).
const FONT_LINK_ID = 'pear-theme-font';

// Search state mirrored onto <html> so the CSS can use plain attribute selectors: the
// `ytmusic-app-layout:has(ytmusic-search-box[opened])` form made Chrome re-check (and often
// restyle) the whole app on every DOM change anywhere.
let searchObserver: MutationObserver | null = null;
const mirrorSearchState = async () => {
  const box = await waitForElement<HTMLElement>('ytmusic-search-box', { maxRetry: 100, retryInterval: 100 });
  const sync = () => {
    document.documentElement.toggleAttribute('data-search-open', box.hasAttribute('opened'));
    document.documentElement.toggleAttribute('data-search-query', box.hasAttribute('has-query'));
  };
  sync();
  searchObserver?.disconnect();
  searchObserver = new MutationObserver(sync);
  searchObserver.observe(box, { attributes: true, attributeFilter: ['opened', 'has-query'] });
};

export default createPlugin({
  name: () => t('plugins.theme.name'),
  description: () => t('plugins.theme.description'),
  restartNeeded: false,
  config: { enabled: false },
  stylesheets: [base, overrides],

  renderer: {
    // Inter, the theme's text font. Constructed stylesheets ignore @import, so it's a <link>.
    start() {
      void mirrorSearchState();
      if (document.getElementById(FONT_LINK_ID)) return;
      const link = document.createElement('link');
      link.id = FONT_LINK_ID;
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css?family=Inter';
      document.head.append(link);
    },
    stop() {
      searchObserver?.disconnect();
      searchObserver = null;
      document.getElementById(FONT_LINK_ID)?.remove();
    },
  },
});
