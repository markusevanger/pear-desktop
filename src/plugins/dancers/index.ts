import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { backend } from './backend';
import { menu } from './menu';
import { renderer } from './renderer';

import type { DancersConfig } from './types';

// Dancing animals, bottom-right above the progress bar, dancing to the beat of the music.
// Each dancer is a spritesheet (<name>.webp + <name>.json) in the app's "dancers" folder;
// toggle them individually from this plugin's menu.
export default createPlugin<typeof backend, unknown, typeof renderer, DancersConfig>({
  name: () => t('plugins.dancers.name'),
  description: () => t('plugins.dancers.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    active: [],
    size: 80,
  },
  stylesheets: [
    `.pear-dancers {
       position: fixed;
       right: 20px;
       bottom: calc(var(--ytmusic-player-bar-height, 72px) + 10px);
       display: flex;
       align-items: flex-end;
       gap: 6px;
       z-index: 4;
       pointer-events: none;
     }
     .pear-dancer { background-repeat: no-repeat; image-rendering: auto; }
     ytmusic-app-layout[player-page-open] ~ .pear-dancers,
     body:has(ytmusic-app-layout[player-fullscreened]) .pear-dancers { display: none; }`,
  ],
  menu,
  renderer,
  backend,
});
