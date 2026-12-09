import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  api,
  connect,
  createDoc,
  handshakeStatus,
  ORIGIN,
  registerUser,
  resetDb,
  startTestServer,
  synced,
  waitFor,
  type TestClient,
  type TestServer,
} from './helpers.js';

let a: TestServer;
let b: TestServer;
const clients: TestClient[] = [];
const open = (c: TestClient) => (clients.push(c), c);

beforeAll(async () => {
  a = await startTestServer();
  b = await startTestServer();
  await resetDb();
});

afterEach(() => {
  for (const c of clients.splice(0)) c.destroy();
});

afterAll(async () => {
  await Promise.all([a?.stop(), b?.stop()]);
});

const text = (c: TestClient) => c.doc.getText('t').toString();

describe('real-time sync', () => {
  it('converges two clients on the same instance', async () => {
    const owner = await registerUser(a);
    const docId = await createDoc(a, owner);
    const c1 = open(connect(a, owner, docId));
    const c2 = open(connect(a, owner, docId));
    await Promise.all([synced(c1), synced(c2)]);

    c1.doc.getText('t').insert(0, 'hello ');
    c2.doc.getText('t').insert(0, 'world ');

    await waitFor(() => text(c1) === text(c2) && text(c1).length === 12, 5000, 'convergence');
    expect(text(c1)).toBe(text(c2));
  });

  it('converges clients connected to DIFFERENT server instances via Redis', async () => {
    const owner = await registerUser(a);
    const docId = await createDoc(a, owner);
    const onA = open(connect(a, owner, docId));
    const onB = open(connect(b, owner, docId));
    await Promise.all([synced(onA), synced(onB)]);

    for (let i = 0; i < 20; i++) {
      onA.doc.getText('t').insert(0, 'a');
      onB.doc.getText('t').insert(0, 'b');
    }
    await waitFor(() => text(onA).length === 40 && text(onA) === text(onB), 5000, 'cross-instance convergence');
  });

  it('a late joiner on another instance receives edits not yet flushed to Postgres', async () => {
    // Long flush interval: edits on A stay in memory only. B must get them via the
    // SyncRequest/SyncReply handshake on the bus, not from the database.
    const slow = await startTestServer({ PERSIST_FLUSH_MS: '60000' });
    try {
      const owner = await registerUser(slow);
      const docId = await createDoc(slow, owner);
      const writer = open(connect(slow, owner, docId));
      await synced(writer);
      writer.doc.getText('t').insert(0, 'unflushed');
      await new Promise((r) => setTimeout(r, 100));

      const reader = open(connect(b, owner, docId));
      await synced(reader);
      await waitFor(() => text(reader) === 'unflushed', 5000, 'bus sync');
    } finally {
      for (const c of clients.splice(0)) c.destroy();
      await slow.stop();
    }
  });

  it('shares presence (awareness) across instances', async () => {
    const owner = await registerUser(a);
    const docId = await createDoc(a, owner);
    const onA = open(connect(a, owner, docId));
    const onB = open(connect(b, owner, docId));
    await Promise.all([synced(onA), synced(onB)]);

    onA.provider.awareness.setLocalStateField('user', { name: 'Asha' });
    await waitFor(
      () => [...onB.provider.awareness.getStates().values()].some((s) => s.user?.name === 'Asha'),
      5000,
      'awareness',
    );
  });
});

describe('persistence', () => {
  it('survives the room being unloaded and reloaded, including after compaction', async () => {
    const owner = await registerUser(a);
    const docId = await createDoc(a, owner);
    const writer = open(connect(a, owner, docId));
    await synced(writer);
    // Each insert separated by more than the flush interval -> one log row each,
    // which crosses COMPACT_THRESHOLD=5 and triggers compaction.
    for (let i = 0; i < 12; i++) {
      writer.doc.getText('t').insert(text(writer).length, String(i % 10));
      await new Promise((r) => setTimeout(r, 40));
    }
    writer.destroy();
    clients.length = 0;
    await waitFor(async () => (await a.rooms.peek(docId)) === null, 5000, 'room unload');

    const rows = await a.db.query('SELECT count(*)::int AS n FROM document_updates WHERE doc_id = $1', [docId]);
    expect(rows.rows[0].n).toBeLessThan(12); // compaction folded rows into the snapshot

    const reader = open(connect(a, owner, docId));
    await synced(reader);
    expect(text(reader)).toBe('012345678901');
  });

  it('restores a saved version as a new edit visible to connected clients', async () => {
    const owner = await registerUser(a);
    const docId = await createDoc(a, owner);
    const c = open(connect(a, owner, docId));
    await synced(c);
    const frag = c.doc.getXmlFragment('content');
    const para = (s: string) => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(s)]);
      return p;
    };
    frag.insert(0, [para('first draft')]);
    await new Promise((r) => setTimeout(r, 100));

    const saved = await api<{ version: { id: string } }>(a, owner, 'POST', `/api/documents/${docId}/versions`, {
      name: 'v1',
    });
    expect(saved.status).toBe(201);

    frag.delete(0, frag.length);
    frag.insert(0, [para('rewritten')]);
    await new Promise((r) => setTimeout(r, 100));

    const res = await api(a, owner, 'POST', `/api/documents/${docId}/versions/${saved.body.version.id}/restore`);
    expect(res.status).toBe(204);
    await waitFor(() => frag.toString().includes('first draft'), 5000, 'restore');
    expect(frag.toString()).not.toContain('rewritten');

    const versions = await api<{ versions: { name: string }[] }>(a, owner, 'GET', `/api/documents/${docId}/versions`);
    expect(versions.body.versions.map((v) => v.name)).toContain('Before restoring "v1"');
  });
});

describe('access control', () => {
  it('rejects unauthenticated, cross-origin and non-member handshakes', async () => {
    const owner = await registerUser(a);
    const stranger = await registerUser(a);
    const docId = await createDoc(a, owner);
    const url = `${a.wsUrl}/${docId}`;

    expect(await handshakeStatus(url, { origin: ORIGIN })).toBe(401);
    expect(await handshakeStatus(url, { origin: 'https://evil.example', cookie: owner.cookie })).toBe(403);
    expect(await handshakeStatus(url, { origin: ORIGIN, cookie: stranger.cookie })).toBe(404);
    expect(await handshakeStatus(url, { origin: ORIGIN, cookie: owner.cookie })).toBe(101);
  });

  it('drops edits from viewers on the server, but viewers still receive edits', async () => {
    const owner = await registerUser(a);
    const viewer = await registerUser(a);
    const docId = await createDoc(a, owner);
    const share = await api(a, owner, 'POST', `/api/documents/${docId}/members`, { email: viewer.email, role: 'viewer' });
    expect(share.status).toBe(201);

    const ownerClient = open(connect(a, owner, docId));
    const viewerClient = open(connect(a, viewer, docId));
    await Promise.all([synced(ownerClient), synced(viewerClient)]);

    viewerClient.doc.getText('t').insert(0, 'HACKED');
    ownerClient.doc.getText('t').insert(0, 'legit');

    await waitFor(() => text(viewerClient).includes('legit'), 5000, 'viewer receives');
    await new Promise((r) => setTimeout(r, 200));
    expect(text(ownerClient)).toBe('legit');
  });

  it('disconnects a member when their access is revoked', async () => {
    const owner = await registerUser(a);
    const editor = await registerUser(a);
    const docId = await createDoc(a, owner);
    await api(a, owner, 'POST', `/api/documents/${docId}/members`, { email: editor.email, role: 'editor' });

    // Connect the editor to instance B; revoke via instance A's API. The kick must cross the bus.
    const c = open(connect(b, editor, docId));
    await synced(c);
    const closed = new Promise<number>((resolve) => {
      c.provider.on('connection-close', (event) => resolve(event?.code ?? 0));
    });
    const res = await api(a, owner, 'DELETE', `/api/documents/${docId}/members/${editor.id}`);
    expect(res.status).toBe(204);
    expect(await closed).toBe(4403);
  });
});
