import { Request, Response } from 'express';
import { ok } from '../../../core/http/response';
import { sendStoredFile } from '../../../core/storage';
import { BadRequestError, UnauthorizedError } from '../../../core/errors/AppError';
import { employeeService } from './service';
import { ListEmployeesQuery, uploadDocumentSchema } from './dto';

export const employeeController = {
  async list(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    // { items, total, page, pageSize, totalPages } inside `data` — same shape as
    // the users/leads lists, which the web client relies on.
    ok(res, await employeeService.list(req.user, req.query as unknown as ListEmployeesQuery));
  },

  async getMe(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.getMe(req.user));
  },

  async updateMe(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.updateMe(req.user, req.body));
  },

  async get(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.get(req.user, req.params.id));
  },

  async update(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.update(req.user, req.params.id, req.body));
  },

  async getStatutory(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.getStatutory(req.user, req.params.id));
  },

  async upsertStatutory(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.upsertStatutory(req.user, req.params.id, req.body));
  },

  async history(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.history(req.user, req.params.id));
  },

  async listDocuments(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.listDocuments(req.user, req.params.id));
  },

  async uploadDocument(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    if (!req.file) throw new BadRequestError('No file uploaded');
    const input = uploadDocumentSchema.parse(req.body);
    ok(res, await employeeService.uploadDocument(req.user, req.params.id, req.file, input), 201);
  },

  async downloadDocument(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const { document } = await employeeService.getDocumentFile(req.user, req.params.id, req.params.documentId);
    await sendStoredFile(res, document.storageKey, { mimeType: document.mimeType, fileName: document.fileName, disposition: 'attachment' });
  },

  async verifyDocument(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.verifyDocument(req.user, req.params.id, req.params.documentId));
  },

  async deleteDocument(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    await employeeService.deleteDocument(req.user, req.params.id, req.params.documentId);
    res.status(204).end();
  },

  async documentLink(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.documentLink(req.user, req.params.id, req.params.documentId));
  },

  async getPhoto(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const photo = await employeeService.getPhoto(req.user, req.params.id);
    await sendStoredFile(res, photo.storageKey, { mimeType: photo.mimeType, cacheControl: 'private, max-age=300' });
  },

  async setPhoto(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    if (!req.file) throw new BadRequestError('No photo uploaded');
    ok(res, await employeeService.setPhoto(req.user, req.params.id, req.file));
  },

  async deletePhoto(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    await employeeService.deletePhoto(req.user, req.params.id);
    res.status(204).end();
  },

  async setGroups(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.setGroups(req.user, req.params.id, req.body));
  },

  async listAssignments(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.listAssignments(req.user, req.params.id));
  },

  async setAssignments(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.setAssignments(req.user, req.params.id, req.body));
  },

  async assignableWork(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    ok(res, await employeeService.assignableWork(req.user, typeof req.query.search === 'string' ? req.query.search : undefined));
  },
};
