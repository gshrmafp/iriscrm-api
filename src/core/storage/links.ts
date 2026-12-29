import { createHmac } from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { NotFoundError } from '../errors/AppError';

// Short-lived, single-file download links: the API checks permissions when it
// issues the link, and the link itself is the proof. Used where the client
// can't send an Authorization header (mobile opening a PDF, a new browser tab).
//
// Signed with a key derived from the access-token secret, so a file link can
// never be presented as an access token (or the other way round).
const linkKey = () => createHmac('sha256', env.JWT_ACCESS_SECRET).update('iris:file-link:v1').digest();

interface LinkClaims {
  k: string; // storage key
  m: string; // mime type
  n: string; // download file name
  d: 'inline' | 'attachment';
}

export function createFileLink(file: { storageKey: string; mimeType: string; fileName: string; disposition?: 'inline' | 'attachment' }) {
  const claims: LinkClaims = { k: file.storageKey, m: file.mimeType, n: file.fileName, d: file.disposition ?? 'inline' };
  const token = jwt.sign(claims, linkKey(), { expiresIn: env.FILE_LINK_TTL_SECONDS, audience: 'iris-file' });
  return {
    // Relative to the API base URL (…/api/v1), e.g. "/files/dl?t=…".
    path: `/files/dl?t=${encodeURIComponent(token)}`,
    expiresAt: new Date(Date.now() + env.FILE_LINK_TTL_SECONDS * 1000).toISOString(),
  };
}

export function readFileLink(token: string) {
  try {
    const claims = jwt.verify(token, linkKey(), { audience: 'iris-file' }) as LinkClaims;
    if (!claims.k || !claims.m) throw new Error('incomplete');
    return { storageKey: claims.k, mimeType: claims.m, fileName: claims.n, disposition: claims.d };
  } catch {
    // Expired, tampered or malformed: look like a missing file.
    throw new NotFoundError('This link has expired. Open the file again from the app.');
  }
}
