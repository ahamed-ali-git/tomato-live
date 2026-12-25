import type { AuthActor } from '../types/auth.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthActor;
      requestId?: string;
    }
  }
}

export {};
