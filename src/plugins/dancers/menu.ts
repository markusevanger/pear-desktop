import { mkdir } from 'node:fs/promises';

import { shell } from 'electron';

import { t } from '@/i18n';

import { dancersFolder, listDancers } from './backend';

import type { DancersConfig } from './types';
import type { MenuContext } from '@/types/contexts';
import type { MenuItemConstructorOptions } from 'electron';

const SIZES = [48, 64, 80, 96, 128];

export const menu = async (
  ctx: MenuContext<DancersConfig>,
): Promise<MenuItemConstructorOptions[]> => {
  const config = await ctx.getConfig();
  const dancers = await listDancers();

  return [
    ...dancers.map((dancer) => ({
      label: dancer.name,
      type: 'checkbox' as const,
      checked: config.active.includes(dancer.name),
      // Read the config at click time: the menu isn't rebuilt between clicks, so the
      // `config` captured above is stale and would undo earlier toggles.
      async click(item: { checked: boolean }) {
        const active = new Set((await ctx.getConfig()).active);
        if (item.checked) active.add(dancer.name);
        else active.delete(dancer.name);
        ctx.setConfig({ active: [...active] });
      },
    })),
    ...(dancers.length ? [{ type: 'separator' as const }] : []),
    {
      label: t('plugins.dancers.menu.size'),
      submenu: SIZES.map((size) => ({
        label: `${size}px`,
        type: 'radio' as const,
        checked: config.size === size,
        click() {
          ctx.setConfig({ size });
        },
      })),
    },
    {
      label: t('plugins.dancers.menu.reset-positions'),
      click() {
        ctx.setConfig({ positions: {} });
      },
    },
    {
      label: t('plugins.dancers.menu.open-folder'),
      async click() {
        await mkdir(dancersFolder(), { recursive: true });
        await shell.openPath(dancersFolder());
      },
    },
  ];
};
