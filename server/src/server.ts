import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { RedisBus } from './collab/bus.js';
import { DocumentStore } from './collab/persistence.js';
import { RoomManager } from './collab/RoomManager.js';
import { attachCollabServer } from './collab/wsServer.js';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';

/** Build and start a server instance. Used by index.ts and by the integration tests. */
export async function startServer(config: Config, opts: { instanceId?: string } = {}) {
  const instanceId = opts.instanceId ?? process.env.INSTANCE_ID ?? randomUUID().slice(0, 8);
  const log = logger.child({ instance: instanceId });
  log.level = config.LOG_LEVEL;

  const db = createPool(config.DATABASE_URL);
  await migrate(db, (m) => log.info(m));

  const bus = new RedisBus(config.REDIS_URL, instanceId, (err) => log.error({ err }, 'redis error'));
  const store = new DocumentStore(db);
  const rooms = new RoomManager(
    { store, bus, log, flushMs: config.PERSIST_FLUSH_MS, compactThreshold: config.COMPACT_THRESHOLD },
    config.ROOM_IDLE_MS,
  );

  const here = path.dirname(fileURLToPath(import.meta.url));
  const app = createApp({
    db,
    rooms,
    jwtSecret: config.JWT_SECRET,
    secureCookies: config.NODE_ENV === 'production',
    log,
    clientDist: process.env.CLIENT_DIST ?? path.resolve(here, '../../client/dist'),
    healthCheck: async () => ({
      postgres: await db.query('SELECT 1').then(() => true, () => false),
      redis: await bus.ping().catch(() => false),
    }),
  });

  const server = http.createServer(app);
  const collab = attachCollabServer({
    server,
    db,
    rooms,
    jwtSecret: config.JWT_SECRET,
    allowedOrigins: config.ALLOWED_ORIGINS,
    log,
  });

  await new Promise<void>((resolve) => server.listen(config.PORT, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.PORT;
  log.info({ port }, 'server listening');

  let stopping: Promise<void> | null = null;
  /** Graceful shutdown: stop accepting, flush every room to Postgres, then close connections. */
  const stop = () =>
    (stopping ??= (async () => {
      log.info('shutting down');
      server.close();
      await rooms.shutdown();
      collab.close();
      await bus.close();
      await db.end();
      server.closeAllConnections();
    })());

  return { port, server, db, rooms, stop, instanceId };
}
