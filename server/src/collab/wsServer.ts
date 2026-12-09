import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import type { Db } from '../db/pool.js';
import { SESSION_COOKIE, readCookie, verifySession } from '../auth/tokens.js';
import { getRole, isUuid } from '../services/permissions.js';
import type { RoomManager } from './RoomManager.js';
import type { Room, Connection } from './Room.js';
import type { Logger } from '../lib/logger.js';

const PATH_PREFIX = '/collab/';
const HEARTBEAT_MS = 30_000;
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;

interface Options {
  server: Server;
  db: Db;
  rooms: RoomManager;
  jwtSecret: string;
  allowedOrigins: string[];
  log: Logger;
}

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * WebSocket endpoint: ws(s)://host/collab/<documentId>
 *
 * Authentication and authorisation happen during the HTTP upgrade, before a socket is
 * accepted, so unauthorised clients never get a connection.
 */
export function attachCollabServer({ server, db, rooms, jwtSecret, allowedOrigins, log }: Options) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const alive = new WeakMap<WebSocket, boolean>();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith(PATH_PREFIX)) return reject(socket, 404, 'Not Found');
      const docId = url.pathname.slice(PATH_PREFIX.length);
      if (!isUuid(docId)) return reject(socket, 404, 'Not Found');

      // Cross-Site WebSocket Hijacking protection: browsers attach our session cookie to
      // WebSocket requests from ANY site, and the same-origin policy doesn't apply to
      // WebSockets, so the Origin header must be checked explicitly.
      const origin = req.headers.origin;
      if (origin && !allowedOrigins.includes(origin)) return reject(socket, 403, 'Forbidden');

      const user = verifySession(jwtSecret, readCookie(req.headers.cookie, SESSION_COOKIE));
      if (!user) return reject(socket, 401, 'Unauthorized');

      const role = await getRole(db, docId, user.sub);
      if (!role) return reject(socket, 404, 'Not Found'); // don't reveal that the doc exists

      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, docId, user.sub, role));
    })().catch((err) => {
      log.error({ err }, 'upgrade failed');
      reject(socket, 500, 'Internal Server Error');
    });
  });

  function onConnection(ws: WebSocket, docId: string, userId: string, role: Awaited<ReturnType<typeof getRole>>): void {
    if (!role) return ws.close();
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));

    // Messages can arrive while the room is still loading; queue them.
    const queue: Uint8Array[] = [];
    let room: Room | null = null;
    let conn: Connection | null = null;
    let closed = false;

    const onMessage = (data: RawData) => {
      const bytes = data instanceof Buffer ? new Uint8Array(data) : new Uint8Array(Buffer.concat(data as Buffer[]));
      if (room && conn) room.handleMessage(conn, bytes);
      else queue.push(bytes);
    };
    ws.on('message', onMessage);
    ws.on('close', () => {
      closed = true;
      if (room) {
        room.removeConnection(ws);
        rooms.release(room);
      }
    });
    ws.on('error', (err) => log.debug({ err, docId }, 'socket error'));

    rooms
      .acquire(docId)
      .then((r) => {
        if (!r) return ws.close(4404, 'document not found');
        if (closed) return rooms.release(r);
        room = r;
        conn = r.addConnection(ws, userId, role);
        for (const m of queue.splice(0)) r.handleMessage(conn, m);
        log.debug({ docId, userId, role }, 'client connected');
      })
      .catch((err) => {
        log.error({ err, docId }, 'failed to load document');
        ws.close(1011, 'failed to load document');
      });
  }

  // Detect dead connections (laptop lid closed, network dropped) that never send a FIN.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.get(ws)) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    wss,
    close: () => {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
