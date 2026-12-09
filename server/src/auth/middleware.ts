import type { NextFunction, Request, Response } from 'express';
import { SESSION_COOKIE, verifySession, type SessionClaims } from './tokens.js';
import { unauthorized } from '../lib/errors.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionClaims;
    }
  }
}

export function requireAuth(secret: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const user = verifySession(secret, req.cookies?.[SESSION_COOKIE]);
    if (!user) return next(unauthorized());
    req.user = user;
    next();
  };
}

/** Narrow `req.user` after requireAuth has run. */
export function currentUser(req: Request): SessionClaims {
  if (!req.user) throw unauthorized();
  return req.user;
}
