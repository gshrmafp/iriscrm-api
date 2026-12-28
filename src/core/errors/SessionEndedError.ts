import { AppError } from './AppError';

/** The login session behind this token was ended (logout or remote sign-out). */
export class SessionEndedError extends AppError {
  constructor() {
    super(401, 'SESSION_ENDED', 'This device was signed out. Please sign in again.');
  }
}
