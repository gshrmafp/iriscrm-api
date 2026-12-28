import { AppError } from './AppError';

/** 429 with the seconds to wait; the client shows it, and `Retry-After` carries it too. */
export class RateLimitedError extends AppError {
  readonly retryAfter: number;
  constructor(retryAfter: number, message = 'Too many requests. Please slow down and try again shortly.', code = 'RATE_LIMITED') {
    super(429, code, message, { retryAfter });
    this.retryAfter = retryAfter;
  }
}
