import { NextFunction, Request, Response, Router } from 'express';
import { limits } from '../../core/rateLimit/rateLimit';
import multer from 'multer';
import { asyncHandler } from '../../core/http/asyncHandler';
import { sendStoredFile } from '../../core/storage';
import { ok } from '../../core/http/response';
import { BadRequestError } from '../../core/errors/AppError';
import { requireAuth } from '../../core/middleware/requireAuth';
import { requirePermission } from '../../core/middleware/requirePermission';
import { validateBody } from '../../core/middleware/validate';
import { PERMISSIONS } from '../../config/permissions';
import { updateBrandingSchema } from './dto';
import { MAX_LOGO_BYTES, brandingService } from './service';

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_LOGO_BYTES, files: 1 } }).single('logo');
function receiveLogo(req: Request, res: Response, next: NextFunction) {
  logoUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(new BadRequestError('Logo must be 512 KB or smaller'));
    return next(new BadRequestError(err instanceof Error ? err.message : 'Invalid upload'));
  });
}

const manage = [requireAuth, requirePermission(PERMISSIONS.SETTINGS_BRANDING_MANAGE)];
const actor = (req: Request) => req.user!.id;

export const brandingRouter = Router();

/**
 * @openapi
 * /branding:
 *   get:
 *     summary: Company brand theme + logo (public — the login page needs it). `tokens` are partial semantic-token overrides for light/dark; empty for the default brand.
 *     tags: [Branding]
 *     responses: { 200: { description: OK } }
 *   put:
 *     summary: Set brand colours (settings.branding.manage). Shades are derived server-side; a too-light primary is darkened (`adjusted`), a too-light sidebar is rejected.
 *     tags: [Branding]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [primaryColor, accentColor, sidebarColor]
 *             properties:
 *               preset: { type: string, nullable: true, example: "royal-violet" }
 *               primaryColor: { type: string, example: "#3B4ECC" }
 *               accentColor: { type: string, example: "#0E9384" }
 *               sidebarColor: { type: string, example: "#111C40" }
 *     responses: { 200: { description: OK }, 400: { description: Invalid colour } }
 */
brandingRouter.get(
  '/branding',
  asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    ok(res, await brandingService.get());
  }),
);
brandingRouter.put(
  '/branding',
  ...manage,
  validateBody(updateBrandingSchema),
  asyncHandler(async (req, res) => ok(res, await brandingService.update(req.body, actor(req)))),
);

/**
 * @openapi
 * /branding/presets:
 *   get:
 *     summary: Built-in brand presets with their derived tokens (settings.branding.manage)
 *     tags: [Branding]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 * /branding/reset:
 *   post:
 *     summary: Restore the default Indigo & Navy colours (logo is kept)
 *     tags: [Branding]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
brandingRouter.get('/branding/presets', ...manage, (_req, res) => {
  ok(res, brandingService.presets());
});
brandingRouter.post(
  '/branding/reset',
  ...manage,
  asyncHandler(async (req, res) => ok(res, await brandingService.reset(actor(req)))),
);

/**
 * @openapi
 * /branding/logo:
 *   get:
 *     summary: Company logo image (public). Append `?v=<version>` for long-lived caching.
 *     tags: [Branding]
 *     responses: { 200: { description: Image }, 404: { description: No logo } }
 *   post:
 *     summary: Upload the company logo — multipart field `logo`, PNG/JPG/WebP ≤ 512 KB (settings.branding.manage)
 *     tags: [Branding]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK }, 400: { description: Wrong type or too large } }
 *   delete:
 *     summary: Remove the company logo (settings.branding.manage)
 *     tags: [Branding]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: OK } }
 */
brandingRouter.get(
  '/branding/logo',
  asyncHandler(async (req, res) => {
    const file = await brandingService.logoFile();
    // The web app and mobile load this from another origin; helmet's default
    // CORP (same-origin) would block the <img>.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
    await sendStoredFile(res, file.storageKey, { mimeType: file.mimeType });
  }),
);
brandingRouter.post(
  '/branding/logo',
  ...manage,
  limits.heavy,
  receiveLogo,
  asyncHandler(async (req, res) => ok(res, await brandingService.uploadLogo(req.file, actor(req)))),
);
brandingRouter.delete(
  '/branding/logo',
  ...manage,
  asyncHandler(async (req, res) => ok(res, await brandingService.removeLogo(actor(req)))),
);
