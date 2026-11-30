import { t } from '@/i18n';
import { createPlugin } from '@/utils';

// The animation itself lives in ./overlay.ts and is started directly from src/preload.ts
// (when this plugin is enabled), so it paints before any plugin loader or YTM code runs.
// This entry only registers the plugin so it can be toggled from the menu.
export default createPlugin({
  name: () => t('plugins.boot-animation.name'),
  description: () => t('plugins.boot-animation.description'),
  restartNeeded: false,
  config: { enabled: false },
});
