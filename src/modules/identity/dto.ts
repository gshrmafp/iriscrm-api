import { z } from 'zod';
import { deviceSchema } from './sessions';
import { PermissionEffect, Role, UserStatus } from '@prisma/client';
import { email, newPassword, opt, personName, text } from '../../core/validation/fields';

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  device: deviceSchema,
});
export type LoginInput = z.infer<typeof loginSchema>;

export const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});
export type RefreshInput = z.infer<typeof refreshSchema>;

export const logoutSchema = z.object({
  refreshToken: z.string().min(1),
});

export const createUserSchema = z.object({
  name: personName(),
  email: email(),
  password: newPassword(),
  role: z.nativeEnum(Role),
  regionId: z.string().min(1),
  reportingToId: z.string().optional(),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export const createRegionSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,10}$/, 'Use 2–10 letters or digits'),
  name: text(80, 2),
});
export type CreateRegionInput = z.infer<typeof createRegionSchema>;

export const updateRegionSchema = z.object({
  active: z.boolean(),
});
export type UpdateRegionInput = z.infer<typeof updateRegionSchema>;

export const updateUserStatusSchema = z.object({
  status: z.nativeEnum(UserStatus),
});
export type UpdateUserStatusInput = z.infer<typeof updateUserStatusSchema>;

// Status has its own dedicated endpoint (with its own "can't deactivate
// yourself" guard) — deliberately excluded here to keep that concern
// separate.
export const updateUserSchema = z
  .object({
    name: personName().optional(),
    email: email().optional(),
    role: z.nativeEnum(Role).optional(),
    regionId: z.string().min(1).optional(),
    reportingToId: z.string().nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'No fields to update' });
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export const permissionOverrideSchema = z.object({
  permissionKey: z.string().min(1),
  effect: z.nativeEnum(PermissionEffect),
  reason: opt(text(500)),
  expiresAt: z.coerce.date().optional(),
});
export type PermissionOverrideInput = z.infer<typeof permissionOverrideSchema>;

// ---------- Self-service profile ----------

export const updateMyProfileSchema = z
  .object({
    name: personName().optional(),
    email: email().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'No fields to update' });
export type UpdateMyProfileInput = z.infer<typeof updateMyProfileSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: newPassword(),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

// Super Admin sets a new password for another user. Same 8-char minimum as
// createUserSchema; no currentPassword since the admin never knows it.
export const resetUserPasswordSchema = z.object({
  newPassword: newPassword(),
});
export type ResetUserPasswordInput = z.infer<typeof resetUserPasswordSchema>;

// ---------- Listing with pagination + filters ----------

export const listUsersQuerySchema = z.object({
  role: z.nativeEnum(Role).optional(),
  regionId: z.string().optional(),
  status: z.nativeEnum(UserStatus).optional(),
  search: z.string().optional(), // matches name / email
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
  sortBy: z.enum(['createdAt', 'name', 'email']).optional().default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
