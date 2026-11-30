import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import base from './base.css?inline';
import overrides from './overrides.css?inline';

// The app's own theme, built in (it used to be two loose CSS files loaded through the
// "themes" setting, which injected them only after the page had loaded).
const FONT_LINK_ID = 'pear-theme-font';

export default createPlugin({
  name: () => t('plugins.theme.name'),
  description: () => t('plugins.theme.description'),
  restartNeeded: false,
  config: { enabled: false },
  stylesheets: [base, overrides],

  renderer: {
    // Inter, the theme's text font. Constructed stylesheets ignore @import, so it's a <link>.
    start() {
      if (document.getElementById(FONT_LINK_ID)) return;
      const link = document.createElement('link');
      link.id = FONT_LINK_ID;
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css?family=Inter';
      document.head.append(link);
    },
    stop() {
      document.getElementById(FONT_LINK_ID)?.remove();
    },
  },
});
