import { net } from 'electron';

import { createBackend } from '@/utils';

const handlers = {
  // Note: This will only be used for Forbidden headers, e.g. User-Agent, Authority, Cookie, etc.
  // See: https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header
  async fetch(
    url: string,
    init: RequestInit,
  ): Promise<[number, string, Record<string, string>]> {
    const res = await net.fetch(url, init);
    return [
      res.status,
      await res.text(),
      Object.fromEntries(res.headers.entries()),
    ];
  },
};

export const backend = createBackend({
  start(ctx) {
    ctx.ipc.handle('synced-lyrics:fetch', (url: string, init: RequestInit) =>
      handlers.fetch(url, init),
    );
    // Lazy: the romanization libraries load on the first lyric that needs them.
    ctx.ipc.handle('synced-lyrics:romanize', async (line: string) =>
      (await import('./romanize')).romanize(line),
    );
    ctx.ipc.handle('synced-lyrics:romanize-fallback', async (line: string) =>
      (await import('./romanize')).romanizeFallback(line),
    );
  },
  stop(ctx) {
    ctx.ipc.removeHandler('synced-lyrics:fetch');
    ctx.ipc.removeHandler('synced-lyrics:romanize');
    ctx.ipc.removeHandler('synced-lyrics:romanize-fallback');
  },
});
