import { t } from '@/i18n';
import { createPlugin } from '@/utils';

// Tags every <yt-icon> with its icon name as data-icon="chevron_left" so themes
// can restyle or replace icons by what they are, not by where they sit in the page.
// Optionally keeps an inventory of seen names (with where they appeared) in this
// plugin's config, to make writing such a theme possible without DevTools.

type Config = {
  enabled: boolean;
  inventory: boolean;
  seen: string[];
};

type IconElement = HTMLElement & {
  icon?: unknown;
  polymerController?: { icon?: unknown };
  data?: { iconType?: unknown };
};

const MAX_SEEN = 400;

// YTM sets the name as a property in a few shapes depending on the component:
// "yt-icons:chevron_left", "icons:chevron-left" or { iconType: 'CHEVRON_LEFT' }.
const iconName = (el: IconElement) => {
  const raw =
    el.icon ??
    el.polymerController?.icon ??
    el.data?.iconType ??
    el.getAttribute('icon');
  const value =
    typeof raw === 'object' && raw !== null && 'iconType' in raw
      ? (raw as { iconType: unknown }).iconType
      : raw;
  return typeof value === 'string' && value
    ? value.replace(/^.*:/, '').toLowerCase().replace(/-/g, '_')
    : null;
};

// Short description of where an icon sits, for the inventory only.
const placeOf = (el: Element) => {
  const host = el.closest(
    'button, yt-icon-button, tp-yt-paper-icon-button, yt-button-shape, ytmusic-guide-entry-renderer, ytmusic-menu-renderer, ytmusic-player-bar, ytmusic-nav-bar',
  );
  if (!host) return el.parentElement?.tagName.toLowerCase() ?? '?';
  const label =
    host.getAttribute('aria-label') ?? host.getAttribute('title') ?? '';
  const classes = [...host.classList].filter((c) => c !== 'style-scope').slice(0, 3);
  return `${host.tagName.toLowerCase()}${classes.length ? '.' + classes.join('.') : ''}${label ? ` "${label}"` : ''}`;
};

const state = {
  observer: null as MutationObserver | null,
  frame: 0,
  seen: new Set<string>(),
  saveTimer: 0,
  inventory: false,
  setConfig: null as ((c: Partial<Omit<Config, 'enabled'>>) => unknown) | null,
};

const tag = (el: IconElement) => {
  const name = iconName(el);
  if (name && el.dataset.icon !== name) el.dataset.icon = name;
};

// Only touches what changed: icons inside added subtrees, and icons whose inner SVG
// was re-rendered (that's how YTM swaps play -> pause), seen as a mutation inside <yt-icon>.
const onMutations = (records: MutationRecord[]) => {
  for (const record of records) {
    const host = (record.target as Element).closest?.('yt-icon');
    if (host) tag(host as IconElement);
    for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue;
      if (node.localName === 'yt-icon') tag(node as IconElement);
      else for (const el of node.querySelectorAll<IconElement>('yt-icon')) tag(el);
    }
  }
  if (state.inventory && !state.frame) {
    state.frame = window.setTimeout(recordInventory, 1000);
  }
};

const remember = (entry: string) => {
  if (state.seen.size >= MAX_SEEN || state.seen.has(entry)) return false;
  state.seen.add(entry);
  return true;
};

// Inventory mode only (off by default): full page scan, at most once a second.
const recordInventory = () => {
  state.frame = 0;
  let added = false;
  for (const el of document.querySelectorAll<IconElement>('yt-icon[data-icon]')) {
    added = remember(`${el.dataset.icon}  @ ${placeOf(el)}`) || added;
  }
  // Icons drawn by other components (not <yt-icon>): note their ancestry so themes can target them.
  for (const svg of document.querySelectorAll('svg')) {
    if (svg.closest('yt-icon')) continue;
    const chain: string[] = [];
    for (let p = svg.parentElement; p && chain.length < 4; p = p.parentElement) {
      chain.push(p.localName + (p.classList[0] ? '.' + p.classList[0] : ''));
    }
    added = remember(`?svg  @ ${placeOf(svg)}  in ${chain.join(' < ')}`) || added;
  }
  if (added) {
    clearTimeout(state.saveTimer);
    state.saveTimer = window.setTimeout(
      () => state.setConfig?.({ seen: [...state.seen].sort() }),
      2000,
    );
  }
};

export default createPlugin({
  name: () => t('plugins.icon-names.name'),
  description: () => t('plugins.icon-names.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    inventory: false,
    seen: [],
  } as Config,

  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();
    return [
      {
        label: t('plugins.icon-names.menu.inventory'),
        type: 'checkbox',
        checked: config.inventory,
        click(item) {
          setConfig({ inventory: item.checked, seen: [] });
        },
      },
    ];
  },

  renderer: {
    async start({ getConfig, setConfig }) {
      const config = await getConfig();
      state.inventory = config.inventory;
      state.seen = new Set(config.seen);
      state.setConfig = setConfig;
      for (const el of document.querySelectorAll<IconElement>('yt-icon')) tag(el);
      state.observer = new MutationObserver(onMutations);
      state.observer.observe(document.body, { childList: true, subtree: true });
      if (state.inventory) recordInventory();
    },

    onConfigChange(config) {
      state.inventory = config.inventory;
      if (!config.seen.length) state.seen.clear();
    },

    stop() {
      state.observer?.disconnect();
      state.observer = null;
      clearTimeout(state.frame);
      state.frame = 0;
      clearTimeout(state.saveTimer);
      for (const el of document.querySelectorAll<HTMLElement>('yt-icon[data-icon]')) {
        delete el.dataset.icon;
      }
    },
  },
});
