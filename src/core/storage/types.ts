import type { Readable } from 'stream';

export interface StoredFile {
  storageKey: string;
  sizeBytes: number;
}

export interface ReadableFile {
  stream: Readable;
  /** Byte length when the backend reports it. */
  size?: number;
}

export interface StorageDriver {
  readonly name: 'local' | 's3';
  upload(params: { buffer: Buffer; fileName: string; mimeType: string; scope: string }): Promise<StoredFile>;
  /** Opens a stored file. Throws NotFoundError when the key does not exist. */
  read(storageKey: string): Promise<ReadableFile>;
  /** Removes a stored file. Missing files are not an error. */
  delete(storageKey: string): Promise<void>;
  /** Cheap reachability check for /health. */
  check(): Promise<boolean>;
}
