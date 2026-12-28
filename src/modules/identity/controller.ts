import { Request, Response } from 'express';
import { ok } from '../../core/http/response';
import { ForbiddenError, UnauthorizedError } from '../../core/errors/AppError';
import { getEffectivePermissions } from '../../core/rbac/effectivePermissions';
import { identityService } from './service';
import { contextOf } from './sessions';
import { ListUsersQuery } from './dto';

export const identityController = {
  async login(req: Request, res: Response) {
    const result = await identityService.login(req.body, contextOf(req));
    ok(res, result);
  },

  async getMe(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.getMe(req.user.id);
    ok(res, user);
  },

  async getMyPermissions(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const effective = await getEffectivePermissions(req.user.id, req.user.role);
    ok(res, [...effective].sort());
  },

  async updateMe(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.updateMe(req.user.id, req.body);
    ok(res, user);
  },

  async changePassword(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const result = await identityService.changePassword(req.user.id, req.body);
    ok(res, result);
  },

  async refresh(req: Request, res: Response) {
    const result = await identityService.refresh(req.body.refreshToken, contextOf(req));
    ok(res, result);
  },

  async logout(req: Request, res: Response) {
    ok(res, await identityService.logout(req.body.refreshToken));
  },

  async listRegions(_req: Request, res: Response) {
    const regions = await identityService.listRegions();
    ok(res, regions);
  },

  async createRegion(req: Request, res: Response) {
    const region = await identityService.createRegion(req.body);
    ok(res, region, 201);
  },

  async updateRegion(req: Request, res: Response) {
    const region = await identityService.updateRegion(req.params.id, req.body);
    ok(res, region);
  },

  async createUser(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.createUser(req.user, req.body);
    ok(res, user, 201);
  },

  async listUsers(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const filters = req.query as unknown as ListUsersQuery;
    const users = await identityService.listUsers(req.user, filters);
    ok(res, users);
  },

  async listUserDirectory(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const users = await identityService.listUserDirectory(req.user);
    ok(res, users);
  },

  async getPermissionMatrix(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    if (req.user.role !== 'SUPER_ADMIN') throw new ForbiddenError('Only Super Admin can view the permission matrix');
    ok(res, await identityService.getPermissionMatrix());
  },

  async getEffectivePermissions(req: Request, res: Response) {
    const result = await identityService.getEffectivePermissions(req.params.id);
    ok(res, result);
  },

  async setPermissionOverride(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const result = await identityService.setPermissionOverride(req.user, req.params.id, req.body);
    ok(res, result, 201);
  },

  async removePermissionOverride(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    await identityService.removePermissionOverride(req.user, req.params.id, req.params.permissionKey);
    res.status(204).send();
  },

  async updateUserStatus(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.updateUserStatus(req.user, req.params.id, req.body);
    ok(res, user);
  },

  async resetUserPassword(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const result = await identityService.resetUserPassword(req.user, req.params.id, req.body);
    ok(res, result);
  },

  async getUser(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.getUser(req.user, req.params.id);
    ok(res, user);
  },

  async updateUser(req: Request, res: Response) {
    if (!req.user) throw new UnauthorizedError();
    const user = await identityService.updateUser(req.user, req.params.id, req.body);
    ok(res, user);
  },
};
