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
    autoVibe: false,
    oneAtATime: false,
    vibes: {},
    size: 80,
    positions: {},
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
       pointer-events: auto;
       cursor: grab;
       user-select: none;
       touch-action: none;
       background-repeat: no-repeat;
       image-rendering: auto;
       -webkit-box-reflect: below 0 linear-gradient(transparent 78%, rgba(255, 255, 255, 0.16));
     }
     .pear-dancer.dragging { cursor: grabbing; z-index: 1; }
     /* Boot intro: above the boot screen (which sits one layer lower) until they've landed. */
     .pear-dancers.booting { z-index: 2147483647; }
     /* Paused: dancers freeze where they are, grey out and snooze. */
     .pear-dancer { transition: filter 400ms ease, opacity 400ms ease, display 400ms allow-discrete; }
     /* Auto pick by vibe: dancers not matching the song's vibe step off (fade), and back on. */
     .pear-dancer.off-vibe { opacity: 0; display: none; }
     @starting-style { .pear-dancer { opacity: 0; } }
     .pear-dancers[data-state='paused'] .pear-dancer {
       filter: grayscale(0.85) brightness(0.7);
       opacity: 0.85;
     }
     .pear-dancers[data-state='paused'] .pear-dancer::before {
       content: 'z';
       position: absolute;
       top: 2px;
       right: 12%;
       font: 700 12px/1 ui-monospace, monospace;
       color: rgba(255, 255, 255, 0.75);
       text-shadow: 7px -8px 0 rgba(255, 255, 255, 0.45);
       animation: pear-dancer-zz 2.4s steps(8, jump-none) infinite;
     }
     .pear-dancers[data-state='paused'] .pear-dancer:nth-child(2n)::before { animation-delay: -0.8s; }
     .pear-dancers[data-state='paused'] .pear-dancer:nth-child(3n)::before { animation-delay: -1.6s; }
     @keyframes pear-dancer-zz {
       0% { transform: translate(0, 8px); opacity: 0; }
       25% { opacity: 1; }
       100% { transform: translate(8px, -16px); opacity: 0; }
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
     /* Set by the renderer (a body:has() rule here restyled the whole page on every DOM change). */
     .pear-dancers[data-fullscreen] { display: none; }`,
  ],
  menu,
  renderer,
  backend,
});
