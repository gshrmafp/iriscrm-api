import { randomUUID } from 'crypto';

export function sanitizeFileName(fileName: string) {
  return fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Keys always use forward slashes so the same key works on disk and in S3,
// e.g. "hr-documents/<employeeId>/<uuid>-aadhaar.pdf".
export function newStorageKey(scope: string, fileName: string) {
  const cleanScope = scope
    .split(/[\\/]+/)
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
  return `${cleanScope}/${randomUUID()}-${sanitizeFileName(fileName)}`;
}
