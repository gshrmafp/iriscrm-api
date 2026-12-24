import { z } from 'zod';
import { text } from '../../core/validation/fields';
import { LIMITS } from '../../core/validation/patterns';

export const createEntityCommentSchema = z.object({
  body: text(LIMITS.comment, 1),
  isInternalNote: z.boolean().optional().default(false),
  mentionedUserIds: z.array(z.string()).optional().default([]),
});
export type CreateEntityCommentInput = z.infer<typeof createEntityCommentSchema>;

export const updateEntityCommentSchema = z.object({
  body: text(LIMITS.comment, 1),
});
export type UpdateEntityCommentInput = z.infer<typeof updateEntityCommentSchema>;
