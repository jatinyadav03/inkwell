import jwt from 'jsonwebtoken';

export interface SessionClaims {
  sub: string; // user id
  name: string;
  email: string;
}

export const SESSION_COOKIE = 'inkwell_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function signSession(secret: string, claims: SessionClaims): string {
  return jwt.sign(claims, secret, { expiresIn: SESSION_TTL_SECONDS, algorithm: 'HS256' });
}

export function verifySession(secret: string, token: string | undefined): SessionClaims | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (typeof payload !== 'object' || typeof payload.sub !== 'string') return null;
    return { sub: payload.sub, name: String(payload.name), email: String(payload.email) };
  } catch {
    return null;
  }
}

/** Minimal Cookie header parser for the WebSocket upgrade request (no Express there). */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}
