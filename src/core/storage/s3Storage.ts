import fs from 'fs';
import type { Readable } from 'stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { env } from '../../config/env';
import { logger } from '../logger/logger';
import { NotFoundError } from '../errors/AppError';
import { newStorageKey } from './keys';
import { localDiskStorage, localPathFor } from './localDiskStorage';
import type { StorageDriver } from './types';

function isMissing(err: unknown) {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

async function localCopyExists(storageKey: string) {
  try {
    return (await fs.promises.stat(localPathFor(storageKey))).isFile();
  } catch {
    return false;
  }
}

export function createS3Storage(client: S3Client, bucket: string, options: { localFallback: boolean }): StorageDriver {
  return {
    name: 's3',

    async upload({ buffer, fileName, mimeType, scope }) {
      const storageKey = newStorageKey(scope, fileName);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: storageKey,
          Body: buffer,
          ContentType: mimeType,
          ContentLength: buffer.length,
          ServerSideEncryption: 'AES256',
        }),
      );
      return { storageKey, sizeBytes: buffer.length };
    },

    async read(storageKey) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: storageKey }));
        if (!out.Body) throw new NotFoundError('File not found');
        return { stream: out.Body as Readable, size: out.ContentLength };
      } catch (err) {
        if (!isMissing(err)) throw err;
        if (options.localFallback && (await localCopyExists(storageKey))) {
          logger.warn({ storageKey }, 'storage: object missing in S3, served from local disk');
          return localDiskStorage.read(storageKey);
        }
        throw new NotFoundError('File not found');
      }
    },

    async delete(storageKey) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: storageKey }));
      // A purged selfie or removed document must not survive on the old disk either.
      if (options.localFallback) await localDiskStorage.delete(storageKey);
    },

    async check() {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
        return true;
      } catch (err) {
        logger.warn({ err }, 'storage: S3 bucket check failed');
        return false;
      }
    },
  };
}

export function s3StorageFromEnv(): StorageDriver {
  const config: S3ClientConfig = { region: env.S3_REGION };
  if (env.S3_ENDPOINT) {
    config.endpoint = env.S3_ENDPOINT;
    config.forcePathStyle = true;
  }
  if (env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY) {
    config.credentials = { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY };
  }
  return createS3Storage(new S3Client(config), env.S3_BUCKET, { localFallback: env.S3_LOCAL_FALLBACK });
}
