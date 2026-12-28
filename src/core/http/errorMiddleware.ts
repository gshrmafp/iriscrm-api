import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../errors/AppError';
import { RateLimitedError } from '../errors/RateLimitedError';
import { logger } from '../logger/logger';

export function notFoundMiddleware(req: Request, res: Response) {
  res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `Route not found: ${req.method} ${req.originalUrl}` } });
}

export function errorMiddleware(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(422).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Validation failed', details: validationDetails(err) },
    });
  }

  if (err instanceof AppError) {
    if (err.statusCode >= 500) logger.error({ err }, err.message);
    if (err instanceof RateLimitedError) res.setHeader('Retry-After', err.retryAfter);
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details },
    });
  }

  logger.error({ err }, 'Unhandled error');
  const errAny = err as any;
  const prismaMsg = errAny?.message || String(err);
  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'production' ? 'Something went wrong' : `Something went wrong: ${prismaMsg}`,
    },
  });
}

/**
 * `err.flatten()` keys errors by the top-level field only, so a bad
 * `contacts[0].phone` lands on "contacts". Also add the full dotted path
 * ("contacts.0.phone") so forms can mark the exact input. Existing top-level
 * keys are unchanged.
 */
export function validationDetails(err: ZodError) {
  const flat = err.flatten();
  const fieldErrors: Record<string, string[]> = { ...(flat.fieldErrors as Record<string, string[]>) };
  for (const issue of err.issues) {
    if (issue.path.length < 2) continue;
    const key = issue.path.join('.');
    (fieldErrors[key] ??= []).push(issue.message);
  }
  return { formErrors: flat.formErrors, fieldErrors };
}
