import fs from 'fs';
import path from 'path';
import { env } from '../../config/env';
import { NotFoundError } from '../errors/AppError';
import { newStorageKey } from './keys';
import type { StorageDriver } from './types';

const root = path.resolve(env.UPLOADS_DIR);

/** Absolute path for a key, refusing anything that escapes the uploads folder. */
export function localPathFor(storageKey: string) {
  const full = path.resolve(root, storageKey);
  if (full !== root && !full.startsWith(root + path.sep)) throw new NotFoundError('File not found');
  return full;
}

export const localDiskStorage: StorageDriver = {
  name: 'local',

  async upload({ buffer, fileName, scope }) {
    const storageKey = newStorageKey(scope, fileName);
    const full = localPathFor(storageKey);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, buffer);
    return { storageKey, sizeBytes: buffer.length };
  },

  async read(storageKey) {
    const full = localPathFor(storageKey);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundError('File not found');
      throw err;
    }
    if (!stat.isFile()) throw new NotFoundError('File not found');
    return { stream: fs.createReadStream(full), size: stat.size };
  },

  async delete(storageKey) {
    try {
      await fs.promises.unlink(localPathFor(storageKey));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && !(err instanceof NotFoundError)) throw err;
    }
  },

  async check() {
    try {
      await fs.promises.mkdir(root, { recursive: true });
      await fs.promises.access(root, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
};
