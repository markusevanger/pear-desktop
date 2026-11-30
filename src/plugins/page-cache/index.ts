import { t } from '@/i18n';
import { createPlugin } from '@/utils';

// Caches YTM page data (POST /youtubei/v1/browse) on disk so revisiting an album or artist
// is instant. Stale-while-revalidate: a cached page is returned immediately and refreshed in
// the background, so what you see is at most one visit old. Hovering a card for a moment
// prefetches its page into the cache.
//
// Only stable pages are cached: albums, artists, YouTube's own mixes/official playlists.
// Library, liked songs, history, home and user playlists (editable) always load fresh.

const BROWSE_PATH = '/youtubei/v1/browse';
const CACHE_NAME = 'pear-page-cache-v1';
const MAX_ENTRIES = 400;
const CACHEABLE: [prefix: string, maxAgeDays: number][] = [
  ['MPREb_', 30], // albums / singles: effectively immutable
  ['UC', 3], // artists: new releases appear, so shorter
  ['VLRD', 3], // YouTube mixes / radios
  ['VLOLAK', 14], // official album playlists
];
const HOVER_DELAY_MS = 250;
// Prefetch budget, to stay far below anything that could look like scraping:
// one at a time, at most PREFETCH_PER_MIN per rolling minute.
const PREFETCH_PER_MIN = 15;
const DAY_MS = 86_400_000;

type Config = {
  enabled: boolean;
  stats: { hits: number; misses: number; prefetched: number; bypassed: number; sample: string[] };
};

type BrowseBody = { browseId?: string; params?: string; continuation?: string; context?: unknown };

const state = {
  originalFetch: null as typeof fetch | null,
  // Last real browse request: reused (with a different browseId) to prefetch on hover.
  template: null as { url: string; headers: [string, string][]; body: BrowseBody } | null,
  hoverTimer: 0,
  prefetching: new Set<string>(),
  prefetchTimes: [] as number[],
  stats: { hits: 0, misses: 0, prefetched: 0, bypassed: 0, sample: [] as string[] },
  saveTimer: 0,
  setConfig: null as ((c: Partial<Omit<Config, 'enabled'>>) => unknown) | null,
};

const maxAgeFor = (browseId: string) =>
  CACHEABLE.find(([prefix]) => browseId.startsWith(prefix))?.[1];

const keyOf = (body: BrowseBody) => {
  if (!body.browseId || body.continuation) return null;
  if (maxAgeFor(body.browseId) === undefined) return null;
  return `https://pear-page-cache.local/${encodeURIComponent(body.browseId)}/${encodeURIComponent(body.params ?? '')}`;
};

const saveStats = () => {
  clearTimeout(state.saveTimer);
  state.saveTimer = window.setTimeout(() => state.setConfig?.({ stats: state.stats }), 3000);
};
const note = (kind: 'hits' | 'misses' | 'prefetched' | 'bypassed', browseId?: string) => {
  state.stats[kind]++;
  if (browseId && state.stats.sample.length < 12) state.stats.sample.push(`${kind}:${browseId}`);
  saveStats();
};

const read = async (key: string, browseId: string) => {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(key);
  if (!hit) return null;
  const savedAt = Number(hit.headers.get('x-saved-at') ?? 0);
  const maxAge = (maxAgeFor(browseId) ?? 0) * DAY_MS;
  return Date.now() - savedAt < maxAge ? hit.text() : null;
};

const write = async (key: string, text: string) => {
  const cache = await caches.open(CACHE_NAME);
  await cache.put(
    key,
    new Response(text, {
      headers: { 'content-type': 'application/json; charset=UTF-8', 'x-saved-at': String(Date.now()) },
    }),
  );
  // Rough LRU: Cache Storage keeps insertion order; drop the oldest beyond the cap.
  const keys = await cache.keys();
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) await cache.delete(old);
};

// YTM gzips its request bodies (they start with the gzip magic bytes 1f 8b).
const bodyText = async (request: Request) => {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
};

const cachedFetch: typeof fetch = async (input, init) => {
  const original = state.originalFetch!;
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method !== 'POST' || !url.includes(BROWSE_PATH)) return original(input, init);

  // Read the body without consuming the request YTM is about to send.
  let body: BrowseBody;
  try {
    if (typeof init?.body === 'string') body = JSON.parse(init.body) as BrowseBody;
    else if (input instanceof Request) body = JSON.parse(await bodyText(input.clone())) as BrowseBody;
    else return original(input, init);
  } catch {
    return original(input, init);
  }
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  // Prefetches send plain JSON, so don't copy the gzip/length headers of the real request.
  headers.delete('content-encoding');
  headers.delete('content-length');
  state.template = { url, headers: [...headers.entries()], body };

  const key = keyOf(body);
  if (!key || !body.browseId) {
    note('bypassed', body.browseId);
    return original(input, init);
  }
  const browseId = body.browseId;

  const network = original(input, init).then(async (res) => {
    if (res.ok) void write(key, await res.clone().text()).catch(() => {});
    return res;
  });
  const cached = await read(key, browseId).catch(() => null);
  if (cached !== null) {
    note('hits', browseId);
    network.catch(() => {}); // background refresh; errors don't matter here
    return new Response(cached, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=UTF-8' },
    });
  }
  note('misses', browseId);
  return network;
};

// Card -> browseId: album/artist links are /browse/<id>; playlists /playlist?list=<id> -> VL<id>.
const browseIdOf = (card: Element) => {
  const href = card.querySelector<HTMLAnchorElement>('a[href*="browse/"], a[href*="playlist?list="]')?.href;
  if (!href) return null;
  const url = new URL(href, location.href);
  if (url.pathname.startsWith('/browse/')) return url.pathname.slice('/browse/'.length);
  const list = url.searchParams.get('list');
  return list ? `VL${list}` : null;
};

const prefetch = async (browseId: string) => {
  const template = state.template;
  if (!template || !state.originalFetch || state.prefetching.size > 0) return;
  const now = Date.now();
  state.prefetchTimes = state.prefetchTimes.filter((at) => now - at < 60_000);
  if (state.prefetchTimes.length >= PREFETCH_PER_MIN) return;
  const body: BrowseBody = { context: template.body.context, browseId };
  const key = keyOf(body);
  if (!key || (await read(key, browseId).catch(() => null)) !== null) return;
  state.prefetching.add(browseId);
  state.prefetchTimes.push(now);
  try {
    const res = await state.originalFetch(template.url, {
      method: 'POST',
      headers: template.headers,
      body: JSON.stringify(body),
      credentials: 'include',
    });
    if (res.ok) {
      await write(key, await res.text());
      note('prefetched', browseId);
    }
  } catch {
    // Prefetch is best effort.
  } finally {
    state.prefetching.delete(browseId);
  }
};

const onHover = (event: PointerEvent) => {
  const card = (event.target as Element | null)?.closest?.(
    'ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer',
  );
  clearTimeout(state.hoverTimer);
  if (!card) return;
  state.hoverTimer = window.setTimeout(() => {
    const browseId = browseIdOf(card);
    if (browseId) void prefetch(browseId);
  }, HOVER_DELAY_MS);
};

export default createPlugin({
  name: () => t('plugins.page-cache.name'),
  description: () => t('plugins.page-cache.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    stats: { hits: 0, misses: 0, prefetched: 0, bypassed: 0, sample: [] },
  } as Config,

  renderer: {
    async start({ getConfig, setConfig }) {
      state.setConfig = setConfig;
      state.stats = { ...(await getConfig()).stats, sample: [] };
      if (!state.originalFetch) {
        state.originalFetch = window.fetch.bind(window);
        window.fetch = cachedFetch;
      }
      document.addEventListener('pointerover', onHover, { passive: true });
    },
    stop() {
      if (state.originalFetch) window.fetch = state.originalFetch;
      state.originalFetch = null;
      document.removeEventListener('pointerover', onHover);
      clearTimeout(state.hoverTimer);
    },
  },
});
