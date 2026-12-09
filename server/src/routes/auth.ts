import { Router, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, signSession, type SessionClaims } from '../auth/tokens.js';
import { requireAuth, currentUser } from '../auth/middleware.js';
import { HttpError, unauthorized } from '../lib/errors.js';

const credentials = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(8).max(128),
});
const registration = credentials.extend({ name: z.string().trim().min(1).max(80) });

// Compared against when the email doesn't exist so response time doesn't reveal
// which emails are registered.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 10);

export function authRouter(db: Db, secret: string, secureCookies: boolean): Router {
  const r = Router();

  const startSession = (res: Response, claims: SessionClaims) => {
    res.cookie(SESSION_COOKIE, signSession(secret, claims), {
      httpOnly: true, // not readable by JS, so XSS can't steal it
      sameSite: 'lax', // not sent on cross-site POSTs (CSRF protection)
      secure: secureCookies,
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: '/',
    });
    res.json({ user: { id: claims.sub, name: claims.name, email: claims.email } });
  };

  r.post('/register', async (req, res) => {
    const body = registration.parse(req.body);
    const hash = await bcrypt.hash(body.password, 12);
    try {
      const { rows } = await db.query<{ id: string }>(
        'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
        [body.email, body.name, hash],
      );
      startSession(res.status(201), { sub: rows[0]!.id, name: body.name, email: body.email });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new HttpError(409, 'An account with that email already exists');
      throw err;
    }
  });

  r.post('/login', async (req, res) => {
    const body = credentials.parse(req.body);
    const { rows } = await db.query<{ id: string; name: string; email: string; password_hash: string }>(
      'SELECT id, name, email, password_hash FROM users WHERE lower(email) = $1',
      [body.email],
    );
    const user = rows[0];
    const ok = await bcrypt.compare(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) throw unauthorized('Incorrect email or password');
    startSession(res, { sub: user.id, name: user.name, email: user.email });
  });

  r.post('/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.status(204).end();
  });

  r.get('/me', requireAuth(secret), (req, res) => {
    const u = currentUser(req);
    res.json({ user: { id: u.sub, name: u.name, email: u.email } });
  });

  return r;
}
