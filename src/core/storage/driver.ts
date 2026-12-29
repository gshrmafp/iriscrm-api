import { env } from '../../config/env';
import { localDiskStorage } from './localDiskStorage';
import { s3StorageFromEnv } from './s3Storage';
import type { StorageDriver } from './types';

// Single swap point: nothing outside this folder picks a driver.
export const storage: StorageDriver = env.STORAGE_DRIVER === 's3' ? s3StorageFromEnv() : localDiskStorage;

// /health calls this on every hit; one bucket check a minute is plenty.
let lastCheck: { at: number; ok: boolean } | null = null;
export async function storageStatus(): Promise<'up' | 'down'> {
  const now = Date.now();
  if (!lastCheck || now - lastCheck.at > 60_000) lastCheck = { at: now, ok: await storage.check() };
  return lastCheck.ok ? 'up' : 'down';
}
