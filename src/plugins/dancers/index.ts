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
     /* Floor, after FL Studio's Fruity Dance "Reflect": a faint mirror image fading out
        right under the feet, plus a soft pool of light to stand on (a dark shadow is
        invisible on the black theme, so the "shadow" is a lit floor spot instead). */
     .pear-dancer {
       position: relative;
       background-repeat: no-repeat;
       image-rendering: auto;
       -webkit-box-reflect: below 0 linear-gradient(transparent 78%, rgba(255, 255, 255, 0.16));
     }
     .pear-dancer::after {
       content: '';
       position: absolute;
       left: 6%;
       right: 6%;
       bottom: -4px;
       height: 10px;
       border-radius: 50%;
       background: radial-gradient(closest-side, rgba(255, 255, 255, 0.14), transparent);
     }
     ytmusic-app-layout[player-page-open] ~ .pear-dancers,
     body:has(ytmusic-app-layout[player-fullscreened]) .pear-dancers { display: none; }`,
  ],
  menu,
  renderer,
  backend,
});
