/**
 * Load test: N documents x M concurrent editors each, spread round-robin across one or
 * more server instances. Every editor types continuously; some edits carry a timestamp
 * so receivers can measure end-to-end propagation latency (editor -> server -> [Redis ->
 * other server] -> editor). At the end, every replica of every document is checked for
 * convergence.
 *
 * Usage (from repo root):
 *   SERVERS=http://localhost:4001,http://localhost:4002 DOCS=20 CLIENTS=10 DURATION=30 npm run loadtest
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Y from 'yjs';
import { WebSocket } from 'ws';
import { WebsocketProvider } from 'y-websocket';

const SERVERS = (process.env.SERVERS ?? 'http://localhost:4000').split(',');
const DOCS = Number(process.env.DOCS ?? 10);
const CLIENTS = Number(process.env.CLIENTS ?? 10);
const DURATION_S = Number(process.env.DURATION ?? 20);
/** Edits per second per editor (~typing speed). */
const RATE = Number(process.env.RATE ?? 3);
const ORIGIN = process.env.ORIGIN ?? 'http://localhost:5173';

process.setMaxListeners(0); // each y-websocket provider adds an exit listener
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function register(base: string): Promise<string> {
  const email = `load-${Date.now()}-${Math.random().toString(36).slice(2)}@loadtest.test`;
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name: 'Load Test', password: 'loadtest-password' }),
  });
  if (!res.ok) throw new Error(`register failed: ${res.status}`);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function createDoc(base: string, cookie: string, i: number): Promise<string> {
  const res = await fetch(`${base}/api/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ title: `Load doc ${i}` }),
  });
  if (!res.ok) throw new Error(`create failed: ${res.status}`);
  return ((await res.json()) as { id: string }).id;
}

interface Client {
  doc: Y.Doc;
  provider: WebsocketProvider;
  server: string;
}

async function main() {
  console.log(`servers=${SERVERS.join(',')} docs=${DOCS} editors/doc=${CLIENTS} duration=${DURATION_S}s rate=${RATE}/s`);
  const cookie = await register(SERVERS[0]!);
  const docIds = await Promise.all(Array.from({ length: DOCS }, (_, i) => createDoc(SERVERS[0]!, cookie, i)));

  const WS = class extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie, origin: ORIGIN } });
    }
  } as unknown as typeof globalThis.WebSocket;

  const latencies: number[] = [];
  let sent = 0;
  let errors = 0;
  const clientsByDoc = new Map<string, Client[]>();
  let n = 0;

  const connectStart = Date.now();
  for (const docId of docIds) {
    const list: Client[] = [];
    for (let c = 0; c < CLIENTS; c++) {
      const server = SERVERS[n++ % SERVERS.length]!;
      const doc = new Y.Doc();
      const provider = new WebsocketProvider(`${server.replace(/^http/, 'ws')}/collab`, docId, doc, {
        WebSocketPolyfill: WS,
        disableBc: true,
      });
      provider.on('connection-error', () => errors++);
      // Measure propagation: timestamps pushed by OTHER clients.
      const stamps = doc.getArray<{ t: number; from: number }>('stamps');
      stamps.observe((event) => {
        if (event.transaction.local) return;
        const now = performance.timeOrigin + performance.now();
        for (const item of event.changes.added) {
          for (const v of item.content.getContent() as { t: number; from: number }[]) {
            if (v.from !== doc.clientID) latencies.push(now - v.t);
          }
        }
      });
      list.push({ doc, provider, server });
    }
    clientsByDoc.set(docId, list);
  }
  const all = [...clientsByDoc.values()].flat();
  await Promise.all(
    all.map((c) => (c.provider.synced ? null : new Promise((r) => c.provider.once('sync', r)))),
  );
  console.log(`${all.length} editors connected and synced in ${Date.now() - connectStart}ms`);

  // Typing phase.
  const end = Date.now() + DURATION_S * 1000;
  const words = ['lorem ', 'ipsum ', 'dolor ', 'sit ', 'amet ', 'merge ', 'crdt ', 'sync '];
  await Promise.all(
    all.map(async (c, idx) => {
      await sleep(Math.random() * 1000); // stagger
      let seq = 0;
      while (Date.now() < end) {
        const text = c.doc.getText('t');
        text.insert(Math.floor(Math.random() * (text.length + 1)), words[(idx + seq) % words.length]!);
        // Every 5th edit also carries a timestamp for latency measurement.
        if (seq % 5 === 0) {
          c.doc.getArray('stamps').push([{ t: performance.timeOrigin + performance.now(), from: c.doc.clientID }]);
        }
        seq++;
        sent++;
        await sleep(1000 / RATE);
      }
    }),
  );

  // Let in-flight messages drain, then verify every replica converged.
  await sleep(3000);
  let diverged = 0;
  for (const [, list] of clientsByDoc) {
    const reference = list[0]!.doc.getText('t').toString();
    for (const c of list) if (c.doc.getText('t').toString() !== reference) diverged++;
  }

  latencies.sort((a, b) => a - b);
  const result = {
    timestamp: new Date().toISOString(),
    config: { servers: SERVERS.length, docs: DOCS, editorsPerDoc: CLIENTS, totalEditors: all.length, durationS: DURATION_S, ratePerEditor: RATE },
    editsSent: sent,
    editsPerSecond: Math.round(sent / DURATION_S),
    deliveriesMeasured: latencies.length,
    latencyMs: {
      p50: +percentile(latencies, 50).toFixed(1),
      p95: +percentile(latencies, 95).toFixed(1),
      p99: +percentile(latencies, 99).toFixed(1),
      max: +(latencies.at(-1) ?? NaN).toFixed(1),
    },
    connectionErrors: errors,
    divergedReplicas: diverged,
  };
  console.log(JSON.stringify(result, null, 2));

  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `run-${Date.now()}.json`), JSON.stringify(result, null, 2));

  for (const c of all) c.provider.destroy();
  process.exit(diverged === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
