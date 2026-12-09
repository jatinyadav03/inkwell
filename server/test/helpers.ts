import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { loadConfig, type Config } from '../src/config.js';
import { startServer } from '../src/server.js';
import { createPool } from '../src/db/pool.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://inkwell:inkwell@localhost:5432/inkwell_test';
export const TEST_REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
export const ORIGIN = 'http://localhost:5173';

export function testConfig(overrides: Partial<Record<string, string>> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL: TEST_DB,
    REDIS_URL: TEST_REDIS,
    JWT_SECRET: 'test-secret-test-secret-test-secret',
    ALLOWED_ORIGINS: ORIGIN,
    PERSIST_FLUSH_MS: '20',
    COMPACT_THRESHOLD: '5',
    ROOM_IDLE_MS: '0',
    LOG_LEVEL: 'warn',
    ...overrides,
  });
}

export type TestServer = Awaited<ReturnType<typeof startServer>> & { url: string; wsUrl: string };

export async function startTestServer(overrides: Partial<Record<string, string>> = {}): Promise<TestServer> {
  const s = await startServer(testConfig(overrides));
  return { ...s, url: `http://localhost:${s.port}`, wsUrl: `ws://localhost:${s.port}/collab` };
}

export async function resetDb(): Promise<void> {
  const db = createPool(TEST_DB);
  try {
    await db.query('SELECT 1 FROM users LIMIT 1').catch(() => null);
    await db.query(
      'TRUNCATE users, documents, document_updates, document_members, document_versions CASCADE',
    ).catch(() => {}); // tables may not exist before the first migration
  } finally {
    await db.end();
  }
}

let counter = 0;

export interface TestUser {
  id: string;
  cookie: string;
  email: string;
}

export async function registerUser(server: TestServer, name = 'User'): Promise<TestUser> {
  const email = `user${Date.now()}_${counter++}@test.dev`;
  const res = await fetch(`${server.url}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name, password: 'password123' }),
  });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${await res.text()}`);
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  const { user } = (await res.json()) as { user: { id: string } };
  return { id: user.id, cookie, email };
}

export async function api<T = unknown>(
  server: TestServer,
  user: TestUser,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: { cookie: user.cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

export async function createDoc(server: TestServer, user: TestUser, title = 'Test doc'): Promise<string> {
  const res = await api<{ id: string }>(server, user, 'POST', '/api/documents', { title });
  return res.body.id;
}

/** A WebSocket class that sends the session cookie and Origin like a browser would. */
function authedWebSocket(cookie: string, origin = ORIGIN) {
  return class extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie, origin } });
    }
  } as unknown as typeof globalThis.WebSocket;
}

export interface TestClient {
  doc: Y.Doc;
  provider: WebsocketProvider;
  destroy(): void;
}

export function connect(server: TestServer, user: TestUser, docId: string): TestClient {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(server.wsUrl, docId, doc, {
    WebSocketPolyfill: authedWebSocket(user.cookie),
    disableBc: true,
    maxBackoffTime: 200,
  });
  return {
    doc,
    provider,
    destroy() {
      provider.destroy();
      doc.destroy();
    },
  };
}

export function synced(client: TestClient): Promise<void> {
  if (client.provider.synced) return Promise.resolve();
  return new Promise((resolve) => {
    const handler = (isSynced: boolean) => {
      if (!isSynced) return;
      client.provider.off('sync', handler);
      resolve();
    };
    client.provider.on('sync', handler);
  });
}

/** Poll until `fn` returns true (for eventually-consistent assertions). */
export async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Try a raw WebSocket handshake and report the HTTP status it was rejected with (or 101). */
export function handshakeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => {});
  });
}
