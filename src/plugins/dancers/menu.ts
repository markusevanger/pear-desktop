import { mkdir } from 'node:fs/promises';

import { shell } from 'electron';

import { t } from '@/i18n';

import { dancersFolder, listDancers } from './backend';
import { VIBES, vibesOf } from './vibe';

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
    // Bulk on/off; refresh so the per-dancer checkboxes below show it right away.
    {
      label: t('plugins.dancers.menu.check-all'),
      async click() {
        await ctx.setConfig({ active: dancers.map((dancer) => dancer.name) });
        await ctx.refresh();
      },
    },
    {
      label: t('plugins.dancers.menu.uncheck-all'),
      async click() {
        await ctx.setConfig({ active: [] });
        await ctx.refresh();
      },
    },
    { type: 'separator' as const },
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
      label: t('plugins.dancers.menu.one-at-a-time'),
      type: 'checkbox' as const,
      checked: config.oneAtATime,
      click(item: { checked: boolean }) {
        ctx.setConfig({ oneAtATime: item.checked });
      },
    },
    {
      label: t('plugins.dancers.menu.auto-vibe'),
      type: 'checkbox' as const,
      checked: config.autoVibe,
      click(item: { checked: boolean }) {
        ctx.setConfig({ autoVibe: item.checked });
      },
    },
    // Per dancer, the vibes it comes out for (pre-ticked: its own, from how fast it steps).
    {
      label: t('plugins.dancers.menu.vibes'),
      submenu: dancers.map((dancer) => ({
        label: dancer.name,
        submenu: VIBES.map((vibe) => ({
          label: t(`plugins.dancers.menu.vibe.${vibe}`),
          type: 'checkbox' as const,
          checked: vibesOf(dancer, config.vibes).includes(vibe),
          async click(item: { checked: boolean }) {
            const fresh = await ctx.getConfig();
            const vibes = new Set(vibesOf(dancer, fresh.vibes));
            if (item.checked) vibes.add(vibe);
            else vibes.delete(vibe);
            await ctx.setConfig({ vibes: { ...fresh.vibes, [dancer.name]: [...vibes] } });
          },
        })),
      })),
    },
    { type: 'separator' as const },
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
