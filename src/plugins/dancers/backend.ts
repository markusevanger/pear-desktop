import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { app } from 'electron';

import { createBackend } from '@/utils';

import type { DancerManifest } from './types';

// Spritesheets live in the user's data folder, not the repo (their art isn't ours to publish):
//   ~/Library/Application Support/YouTube Music/dancers/<name>.webp + <name>.json
export const dancersFolder = () => path.join(app.getPath('userData'), 'dancers');

export const listDancers = async (): Promise<DancerManifest[]> => {
  const folder = dancersFolder();
  const files = await readdir(folder).catch(() => [] as string[]);
  const manifests = await Promise.all(
    files
      .filter((file) => file.endsWith('.json'))
      .map((file) =>
        readFile(path.join(folder, file), 'utf8')
          .then((text) => JSON.parse(text) as DancerManifest)
          .catch(() => null),
      ),
  );
  return manifests.filter((m): m is DancerManifest => !!m && files.includes(`${m.name}.webp`));
};

export const backend = createBackend({
  start(ctx) {
    ctx.ipc.handle('dancers:list', () => listDancers());
    // Only names from the folder's own manifests are served: no paths from the renderer.
    ctx.ipc.handle('dancers:sprite', async (name: string) => {
      const known = (await listDancers()).some((m) => m.name === name);
      return known ? readFile(path.join(dancersFolder(), `${name}.webp`)) : null;
    });
  },
  stop(ctx) {
    ctx.ipc.removeHandler('dancers:list');
    ctx.ipc.removeHandler('dancers:sprite');
  },
});
