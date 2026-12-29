import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { NotFoundError } from '../../src/core/errors/AppError';
import { localDiskStorage, localPathFor } from '../../src/core/storage/localDiskStorage';
import { createS3Storage } from '../../src/core/storage/s3Storage';
import { createFileLink, readFileLink } from '../../src/core/storage/links';
import { newStorageKey } from '../../src/core/storage/keys';

const readAll = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};

describe('storage', () => {
  const created: string[] = [];
  afterAll(async () => {
    for (const key of created) await localDiskStorage.delete(key);
  });

  describe('keys', () => {
    it('uses forward slashes and drops path tricks from the scope', () => {
      const key = newStorageKey('hr-documents/../../etc', 'my file (1).pdf');
      expect(key.startsWith('hr-documents/etc/')).toBe(true);
      expect(key).not.toContain('..');
      expect(key.endsWith('-my_file__1_.pdf')).toBe(true);
    });

    it('refuses to resolve a key outside the uploads folder', () => {
      expect(() => localPathFor('../outside.txt')).toThrow(NotFoundError);
    });
  });

  describe('local disk driver', () => {
    it('uploads, reads back and deletes', async () => {
      const stored = await localDiskStorage.upload({ buffer: Buffer.from('hello iris'), fileName: 'a.txt', mimeType: 'text/plain', scope: 'tests/storage' });
      created.push(stored.storageKey);
      const file = await localDiskStorage.read(stored.storageKey);
      expect(file.size).toBe(10);
      expect(await readAll(file.stream)).toBe('hello iris');
      await localDiskStorage.delete(stored.storageKey);
      await expect(localDiskStorage.read(stored.storageKey)).rejects.toBeInstanceOf(NotFoundError);
      // Deleting twice is not an error.
      await expect(localDiskStorage.delete(stored.storageKey)).resolves.toBeUndefined();
    });
  });

  describe('S3 driver (mocked client)', () => {
    const missing = Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });

    function fakeClient(objects: Map<string, { body: string; type?: string }>) {
      const calls: { name: string; input: Record<string, unknown> }[] = [];
      const send = jest.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = command.constructor.name;
        calls.push({ name, input: command.input });
        const key = command.input.Key as string;
        if (name === 'PutObjectCommand') {
          objects.set(key, { body: (command.input.Body as Buffer).toString('utf8'), type: command.input.ContentType as string });
          return {};
        }
        if (name === 'GetObjectCommand') {
          const obj = objects.get(key);
          if (!obj) throw missing;
          return { Body: Readable.from([Buffer.from(obj.body)]), ContentLength: obj.body.length };
        }
        if (name === 'DeleteObjectCommand') {
          objects.delete(key);
          return {};
        }
        if (name === 'HeadBucketCommand') return {};
        throw new Error(`unexpected ${name}`);
      });
      return { client: { send } as unknown as S3Client, calls };
    }

    it('puts with content type and server-side encryption, then reads and deletes', async () => {
      const objects = new Map<string, { body: string; type?: string }>();
      const { client, calls } = fakeClient(objects);
      const s3 = createS3Storage(client, 'test-bucket', { localFallback: false });
      const stored = await s3.upload({ buffer: Buffer.from('pdf-bytes'), fileName: 'aadhaar.pdf', mimeType: 'application/pdf', scope: 'hr-documents/x' });
      const put = calls.find((c) => c.name === 'PutObjectCommand')!;
      expect(put.input).toMatchObject({ Bucket: 'test-bucket', Key: stored.storageKey, ContentType: 'application/pdf', ServerSideEncryption: 'AES256' });
      expect(await readAll((await s3.read(stored.storageKey)).stream)).toBe('pdf-bytes');
      await s3.delete(stored.storageKey);
      await expect(s3.read(stored.storageKey)).rejects.toBeInstanceOf(NotFoundError);
      expect(await s3.check()).toBe(true);
    });

    it('falls back to the old disk copy while files are being moved, and deletes both', async () => {
      const onDisk = await localDiskStorage.upload({ buffer: Buffer.from('old selfie'), fileName: 'in.jpg', mimeType: 'image/jpeg', scope: 'tests/storage' });
      created.push(onDisk.storageKey);
      const { client, calls } = fakeClient(new Map());
      const s3 = createS3Storage(client, 'b', { localFallback: true });
      expect(await readAll((await s3.read(onDisk.storageKey)).stream)).toBe('old selfie');
      expect(calls.some((c) => c.name === 'GetObjectCommand')).toBe(true);
      await s3.delete(onDisk.storageKey);
      expect(fs.existsSync(localPathFor(onDisk.storageKey))).toBe(false);
    });

    it('does not fall back once the fallback is switched off', async () => {
      const onDisk = await localDiskStorage.upload({ buffer: Buffer.from('x'), fileName: 'x.txt', mimeType: 'text/plain', scope: 'tests/storage' });
      created.push(onDisk.storageKey);
      const s3 = createS3Storage(fakeClient(new Map()).client, 'b', { localFallback: false });
      await expect(s3.read(onDisk.storageKey)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('passes other S3 errors through', async () => {
      const send = jest.fn(async (_command: unknown) => {
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      });
      const s3 = createS3Storage({ send } as unknown as S3Client, 'b', { localFallback: true });
      await expect(s3.read('any/key')).rejects.toThrow('AccessDenied');
      expect(send.mock.calls[0][0]).toBeInstanceOf(GetObjectCommand);
    });
  });

  describe('signed download links', () => {
    const app = createApp();

    it('streams the file for a valid link', async () => {
      const stored = await localDiskStorage.upload({ buffer: Buffer.from('%PDF-test'), fileName: 'pan.pdf', mimeType: 'application/pdf', scope: 'tests/storage' });
      created.push(stored.storageKey);
      const link = createFileLink({ storageKey: stored.storageKey, mimeType: 'application/pdf', fileName: 'PAN card.pdf' });
      expect(link.path.startsWith('/files/dl?t=')).toBe(true);
      const res = await request(app).get(`/api/v1${link.path}`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['content-disposition']).toContain("filename*=UTF-8''PAN%20card.pdf");
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body.toString()).toBe('%PDF-test');
    });

    it('rejects tampered, expired and access-token look-alikes', async () => {
      const link = createFileLink({ storageKey: 'tests/storage/x', mimeType: 'text/plain', fileName: 'x' });
      const token = decodeURIComponent(link.path.split('t=')[1]);
      expect(readFileLink(token).storageKey).toBe('tests/storage/x');

      const [h, p, sig] = token.split('.');
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), k: 'hr-documents/other' })).toString('base64url');
      expect(() => readFileLink(`${h}.${forged}.${sig}`)).toThrow(NotFoundError);

      // Signed with the plain access-token secret (not the derived link key).
      const wrongKey = jwt.sign({ k: 'tests/storage/x', m: 'text/plain', n: 'x', d: 'inline' }, env.JWT_ACCESS_SECRET, { audience: 'iris-file', expiresIn: 60 });
      expect(() => readFileLink(wrongKey)).toThrow(NotFoundError);

      const res = await request(app).get('/api/v1/files/dl?t=nonsense');
      expect(res.status).toBe(404);
    });

    it('expires', () => {
      jest.useFakeTimers({ now: Date.now() });
      const link = createFileLink({ storageKey: 'tests/storage/y', mimeType: 'text/plain', fileName: 'y' });
      const token = decodeURIComponent(link.path.split('t=')[1]);
      jest.setSystemTime(Date.now() + (env.FILE_LINK_TTL_SECONDS + 5) * 1000);
      expect(() => readFileLink(token)).toThrow(NotFoundError);
      jest.useRealTimers();
    });
  });

  it('reports storage health', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.body.data.storage).toBe('up');
    expect(path.isAbsolute(localPathFor('a'))).toBe(true);
  });
});
