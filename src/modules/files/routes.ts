import { Router } from 'express';
import { asyncHandler } from '../../core/http/asyncHandler';
import { sendStoredFile } from '../../core/storage';
import { readFileLink } from '../../core/storage/links';

export const filesRouter = Router();

/**
 * @openapi
 * /files/dl:
 *   get:
 *     summary: Download a file through a short-lived signed link issued by another endpoint (e.g. an HR document's /link). No login needed; the link expires in minutes.
 *     tags: [Files]
 *     parameters:
 *       - { in: query, name: t, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The file }
 *       404: { description: Link expired, invalid, or file gone }
 */
filesRouter.get(
  '/files/dl',
  asyncHandler(async (req, res) => {
    const link = readFileLink(String(req.query.t ?? ''));
    res.setHeader('Referrer-Policy', 'no-referrer');
    await sendStoredFile(res, link.storageKey, {
      mimeType: link.mimeType,
      fileName: link.fileName,
      disposition: link.disposition,
      cacheControl: 'private, no-store',
    });
  }),
);
