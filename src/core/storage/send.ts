import type { Response } from 'express';
import { pipeline } from 'stream/promises';
import { logger } from '../logger/logger';
import { storage } from './driver';

export function contentDisposition(kind: 'inline' | 'attachment', fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * Streams a stored file to the client (works for disk and S3). Missing files
 * surface as NotFoundError before any header is written, so the normal error
 * middleware answers 404.
 */
export async function sendStoredFile(
  res: Response,
  storageKey: string,
  opts: { mimeType: string; fileName?: string; disposition?: 'inline' | 'attachment'; cacheControl?: string },
) {
  const file = await storage.read(storageKey);
  res.setHeader('Content-Type', opts.mimeType);
  if (file.size !== undefined) res.setHeader('Content-Length', String(file.size));
  if (opts.fileName) res.setHeader('Content-Disposition', contentDisposition(opts.disposition ?? 'attachment', opts.fileName));
  if (opts.cacheControl) res.setHeader('Cache-Control', opts.cacheControl);
  try {
    await pipeline(file.stream, res);
  } catch (err) {
    // Client went away or the backend stream broke mid-way; headers are already sent.
    logger.warn({ err, storageKey }, 'storage: file stream ended early');
    res.destroy();
  }
}
