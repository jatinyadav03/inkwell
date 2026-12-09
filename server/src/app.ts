import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import type { Db } from './db/pool.js';
import type { RoomManager } from './collab/RoomManager.js';
import { authRouter } from './routes/auth.js';
import { documentsRouter } from './routes/documents.js';
import { requireAuth } from './auth/middleware.js';
import { HttpError } from './lib/errors.js';
import { registry } from './lib/metrics.js';
import type { Logger } from './lib/logger.js';

interface AppDeps {
  db: Db;
  rooms: RoomManager;
  jwtSecret: string;
  secureCookies: boolean;
  log: Logger;
  healthCheck: () => Promise<Record<string, boolean>>;
  clientDist?: string;
}

export function createApp({ db, rooms, jwtSecret, secureCookies, log, healthCheck, clientDist }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.get('/healthz', async (_req, res) => {
    const checks = await healthCheck();
    const ok = Object.values(checks).every(Boolean);
    res.status(ok ? 200 : 503).json({ ok, checks, roomsLoaded: rooms.loadedCount });
  });

  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', registry.contentType);
    res.send(await registry.metrics());
  });

  app.use('/api/auth', authRouter(db, jwtSecret, secureCookies));
  app.use('/api/documents', requireAuth(jwtSecret), documentsRouter(db, rooms));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // In production the API also serves the built frontend, so the app is one origin:
  // no CORS, and the session cookie is first-party for both HTTP and WebSocket.
  if (clientDist && existsSync(clientDist)) {
    app.use(express.static(clientDist, { maxAge: '1h', index: false }));
    app.get(/^\/(?!api|collab|metrics|healthz).*/, (_req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      return res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid request', issues: err.issues });
    }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON' });
    }
    log.error({ err, path: req.path }, 'unhandled error');
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
