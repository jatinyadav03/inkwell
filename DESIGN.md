# Inkwell: design

This document explains how Inkwell works and why it was built this way. Each section
gives the decision, what it costs, and what the alternatives were. The last section
lists likely interview questions with short answers.

---

## 1. The core problem: concurrent edits

Two people type into the same paragraph at the same moment. Each sees their own keystroke
instantly (we can't wait for a server round trip on every key), so for a short time their
copies differ. We need every copy to end up **identical** without losing anyone's text.

### Options

| Approach | How it works | Trade-off |
|---|---|---|
| Locking | Only one person edits a section at a time | Simple, but bad UX and needs a lock server |
| Last-writer-wins | Send whole document; newest wins | Loses edits. Unacceptable |
| **Operational Transformation (OT)** | Server orders operations and *transforms* each one against concurrent ones (Google Docs) | Proven, compact; needs a central server to order ops, and transform functions are notoriously hard to get right |
| **CRDT** (chosen) | Data structure where concurrent operations commute: apply them in any order, same result | No central ordering needed (works offline / peer-to-peer); costs extra metadata per character |

### Why a CRDT (Yjs)

- **Offline editing falls out for free.** Edits made offline are just more operations;
  merging them later is the same as merging live ones. With OT, long offline divergence is hard.
- **The server doesn't have to order anything.** Updates are commutative and idempotent:
  applying the same update twice, or two updates in either order, gives the same result.
  That property is what makes the multi-instance design simple (section 4): two servers
  can both apply an update, in any order, possibly twice, and still agree.
- **Yjs** is a mature, fast CRDT library. Text is a sequence of items; each item has a
  unique id `(clientID, clock)` and remembers its left/right neighbours at insertion time.
  Concurrent inserts at the same position are ordered deterministically by those ids,
  so every replica picks the same order. Deletes are tombstones (the item is marked
  deleted; its content can be garbage collected).

**Cost:** metadata. Every inserted run of characters carries an id and neighbour
references, and deleted items leave small tombstones. Yjs merges adjacent items from the
same user, so in practice documents stay compact, but a document's encoded state can be
several times larger than its plain text.

> **What I built vs. what the library does.** Yjs supplies the CRDT data structure and
> the standard sync message format. I built the server: authentication and
> authorisation at the handshake, server-side read-only enforcement, rooms and their
> lifecycle, the Redis fan-out between instances (including the catch-up handshake),
> batched persistence with compaction, version history and restore, rate limiting,
> back-pressure, heartbeats, graceful shutdown, metrics, and the tests and load test.

---

## 2. Sync protocol

Messages over the WebSocket are binary: `[type][payload]` (`server/src/collab/protocol.ts`).

1. **Handshake (state vectors).** A *state vector* is a map `clientID → highest clock seen`.
   It summarises "what I have" in a few bytes.
   - Server → client: `SyncStep1(server's state vector)`
   - Client → server: `SyncStep2(everything the server is missing)`, plus its own `SyncStep1`
   - Server → client: `SyncStep2(everything the client is missing)`

   After this both sides have the same state. This is also how a client that was offline
   for an hour catches up, and how lost messages get repaired: **every reconnect
   re-runs this handshake**, so the protocol never depends on every message being delivered.
2. **Live updates.** Each local edit produces a small binary update that is sent as `Update`.
   The server applies it to its copy and forwards it to everyone else in the room.
3. **Awareness (presence).** Cursor position, name and colour. Separate from the document
   (it isn't saved); each client's entry expires if it isn't refreshed within 30 seconds.

---

## 3. Server: rooms

`Room` (`server/src/collab/Room.ts`) is one document's in-memory copy on one instance.

- **Loaded on first connection, unloaded when idle.** Memory scales with *active*
  documents, not all documents. A hold counter (`acquire`/`release`) prevents unloading a
  room someone is about to join. A connect that races an unload waits for the unload's
  final flush before reloading, so it never reads a database state missing the last edits.
- **Fan-out.** An update from client X is applied, then sent to every other connection in
  the room (not back to X).
- **Messages that arrive while the room is still loading** are queued, then replayed.

### Persistence: snapshot + append-only log

`documents.snapshot` holds a compacted state; `document_updates` is an append-only log.

- **Batching.** Writing every keystroke would mean thousands of INSERTs per second.
  Updates are buffered for 250 ms (or 100 updates) and merged into one row. In the load test
  ~1,400 edits/s became ~300 INSERTs/s across both instances (about 5x fewer), and the
  saving grows with the number of editors per document.
- **What if the process crashes with unflushed updates?** Up to 250 ms of edits are only
  in memory, *but every connected client also has them*. When clients reconnect to another
  instance, the handshake sends those edits again. So durability comes from the client
  copies plus Postgres together. (The remaining risk: the server crashes AND the only
  client that made those edits closes its tab before reconnecting. Even then, the edits
  are in that browser's IndexedDB and sync the next time the document is opened.)
- **Compaction.** After 200 log rows, the log is folded into the snapshot. Three
  correctness details (all in `persistence.ts`):
  1. Load reads the snapshot and the log **in one SQL statement**, so both come from the
     same MVCC snapshot. Two queries could interleave with a compaction (read old snapshot,
     then find the rows already deleted) and silently lose data.
  2. Compaction locks the document row (`SELECT … FOR UPDATE`) so two instances can't
     compact the same document concurrently.
  3. It deletes **exactly the row ids it merged** (`id = ANY(...)`), never `id <= max`.
     Sequence values are assigned at insert time but become visible at commit time,
     so a row with a *lower* id can commit *after* we read. A range delete would drop it.
- Compaction loads the state into a `Y.Doc` and re-encodes it (instead of just
  concatenating updates), which lets Yjs garbage-collect deleted content.

---

## 4. Horizontal scaling

**Goal:** run N identical instances behind a plain round-robin load balancer. Two people
editing the same document will often be connected to different instances.

### Options

| Option | Trade-off |
|---|---|
| Sticky routing: all clients of a doc go to one instance (consistent hashing on doc id) | No cross-instance sync, but needs a smart router; a hot doc overloads one box; rebalancing on scale up/down disconnects people |
| **Every instance can serve every doc; instances sync via pub/sub** (chosen) | Plain load balancer, any instance can die; costs one Redis message per update per instance holding the doc |

### How it works (`server/src/collab/bus.ts`)

Each instance that has a document loaded subscribes to the Redis channel `inkwell:doc:<id>`.

- A **local** edit (from one of this instance's clients) is published to the channel.
- Other instances apply it with origin `BUS` and forward it to their own clients.
  They **don't** republish it (that would loop) and **don't** persist it: the instance
  where the edit originated is responsible for writing it. Duplicate writes would be harmless
  anyway, because Yjs updates are idempotent.
- Presence updates go over the same channel.

### The gap: pub/sub drops messages for late subscribers

Redis pub/sub is fire-and-forget. If instance B loads a doc *while* A has edits sitting in
its 250 ms buffer, B reads Postgres (missing those edits) and never saw them published.

**Fix: a catch-up handshake over the bus (`SyncRequest` / `SyncReply`).**
1. B **subscribes first**, then reads Postgres. Anything published after subscribing reaches B.
2. B publishes `SyncRequest(B's state vector)`.
3. Every instance holding the doc replies with exactly what B is missing.

There is a test for this case: one instance never flushes, and a client on another
instance must still see its edits (`collab.test.ts`, "late joiner").

**Why not Redis Streams or Kafka for durability?** Durability already comes from
Postgres plus the client copies, and the handshake repairs gaps. The bus only needs to
be fast. A durable log would add operational cost for no gain here.

### Failure cases

| Failure | What happens |
|---|---|
| An instance crashes | Its clients reconnect (the provider retries with backoff) to another instance; the handshake re-sends anything that wasn't persisted |
| Redis down | Documents already open keep syncing between clients on the *same* instance, and Postgres still gets every edit; cross-instance sync pauses, and opening a document that isn't loaded yet waits for Redis. `/healthz` reports it. When Redis returns, the reconnect handshake closes the gaps |
| Postgres down | Live editing continues in memory; flushes fail and are retried every second, without losing the buffered updates |
| Slow client | If its send buffer exceeds 8 MB it's disconnected (code 1013) instead of growing server memory without limit. It resyncs on reconnect |
| Dead TCP connection (laptop lid closed) | Ping every 30 s; no pong means terminate |
| Deploy / SIGTERM | Stop accepting connections, flush every room to Postgres, close sockets with 1012 so clients reconnect to a new instance |

---

## 5. Security

- **Sessions:** a JWT in an `httpOnly`, `SameSite=Lax`, `Secure` (in production) cookie.
  JavaScript can't read it (limits damage from XSS); it isn't sent on cross-site POSTs (CSRF).
  Passwords use bcrypt (cost 12). Login compares against a dummy hash when the email
  doesn't exist, so response time doesn't reveal which emails are registered.
- **WebSocket auth happens during the HTTP upgrade**, before a socket is accepted.
- **Cross-Site WebSocket Hijacking (CSWSH).** Browsers attach cookies to WebSocket
  handshakes from *any* site, and the same-origin policy doesn't apply to WebSockets. A
  malicious page could open a socket to our server with the victim's cookie. The server
  checks the `Origin` header against an allowlist (tested).
- **Authorisation on the server.** A viewer's UI is read-only, but that isn't a security
  boundary: a modified client could still send updates. The server drops `SyncStep2` and
  `Update` messages from viewer connections (tested; the test fails if the check is removed).
- **Access changes take effect immediately.** Revoking access or changing a role publishes a
  control message; whichever instance holds that user's socket closes it (code 4403 or 4001).
  On reconnect, the role is read again from Postgres.
- **Don't reveal what exists.** No access and "doesn't exist" both return 404.
- **Abuse limits.** 2 MB maximum message size, a token-bucket rate limit per connection
  (100 msg/s sustained, bursts of 300), malformed messages close only the sender's
  connection, and request bodies are validated with zod.
- **Shared computers:** signing out deletes the browser's offline copies (IndexedDB).

**Known limitations:** awareness (presence) data comes from the client, so a modified
client could show a fake name in its cursor label. The fix is to have the server stamp
the authenticated name on presence data. A JWT can't be revoked before it expires
(7 days); a server-side session table or a short-lived token plus refresh token would fix that.

---

## 6. Version history

- **Save:** store the full encoded state (from memory if the room is loaded, so it includes
  edits not yet flushed).
- **Preview:** the client loads that state into a throwaway `Y.Doc` and renders it read-only.
- **Restore:** a new edit that replaces the content with the version's content. History is
  never rewritten, so connected clients just receive a normal update. Before restoring, the
  current state is saved as a version ("Before restoring …"), so a restore can itself be undone.

Why not use Yjs snapshots (state vector + delete set) for versions? They are tiny, but
they require turning off garbage collection, so the document would grow forever. Full
states cost more storage, but only when someone saves a version.

---

## 7. Client

- `useCollab.ts` wires one `Y.Doc` to two providers: **IndexedDB** (instant load,
  offline edits survive refresh) and **WebSocket** (live sync). The CRDT merges whatever
  each one delivers.
- The editor (TipTap/ProseMirror) is bound to a `Y.XmlFragment`. The built-in undo is
  replaced by Yjs's undo manager, which **only undoes your own changes**, not your collaborators'.
- The title is in a shared `Y.Map`, so renames appear live for everyone. The server mirrors it
  to Postgres for the document list. Concurrent title edits are last-writer-wins, which
  is fine for a title.
- Connection state shown to the user: Live / Syncing / Offline.

---

## 8. What I'd do next / at bigger scale

- **Very hot documents (1,000+ editors in one doc):** every update reaches every client,
  O(n) per edit. Batch outgoing updates per tick, and for huge audiences split readers
  from writers.
- **Many documents per instance:** one Redis channel per document is fine up to tens of
  thousands; beyond that, use sharded pub/sub (Redis 7 `SPUBLISH`) or route documents to
  instances by consistent hashing.
- **Large documents:** load time grows with the log; compact more aggressively, or keep
  the snapshot in object storage.
- **Security:** server-stamped presence, revocable sessions, per-user rate limits.
- **Features:** comments anchored to text (Yjs relative positions), suggestion mode,
  link sharing.

---

## 9. Interview questions

**Q: Why a CRDT instead of OT?**
OT needs a central server to order operations and transform each one against concurrent
ones. A CRDT's operations commute, so replicas converge in any order. That gives offline
editing for free and made multi-instance scaling simple, because instances don't need to
agree on an order. The cost is metadata per inserted item and tombstones for deletes.

**Q: Two users type at the same position at the same time. What happens?**
Each insert records its left and right neighbours at the time it was made. When two inserts
share the same neighbours, Yjs orders them deterministically by client id, so every
replica puts them in the same order. Neither is lost.

**Q: How do clients on different servers stay in sync?**
Redis pub/sub per document. Local edits are published; other instances apply and forward
them. When an instance loads a doc, it subscribes first, reads Postgres, then asks peers for
anything it's missing (state-vector handshake). That last step closes the "unflushed buffer"
gap that plain pub/sub has.

**Q: What if a server crashes before flushing?**
Up to 250 ms of edits are only in memory there, but every client that saw them also has
them. Clients reconnect to another instance, the handshake re-sends the edits, and that
instance persists them. Offline copies in IndexedDB are a further backstop.

**Q: Why batch writes? What's the trade-off?**
One INSERT per keystroke doesn't scale. Batching per 250 ms cut writes about 5x in the
load test, and more for documents with more editors. The trade-off is a small window of edits held only in memory, which the
client copies cover.

**Q: Explain the compaction race you guarded against.**
Postgres sequences hand out ids at insert time, but rows become visible at commit. A row with
id 100 can commit after row 101. If compaction read rows up to 101 and then ran
`DELETE … WHERE id <= 101`, it could delete row 100 without having merged it. So it deletes
only the exact ids it read. A related race on load (old snapshot plus already-deleted log
rows) is avoided by reading both in one statement.

**Q: How do you stop a viewer from editing?**
On the server: messages that carry document changes from a viewer's connection are dropped.
The read-only UI is just convenience. When a role changes, the user's socket is closed so the
new role is checked on reconnect.

**Q: What's CSWSH and how did you prevent it?**
Cross-Site WebSocket Hijacking. Cookies are sent with WebSocket handshakes from any
origin and the same-origin policy doesn't apply, so a malicious site could act as the
user. The server checks `Origin` against an allowlist before upgrading.

**Q: How do you know it works?**
Integration tests against real Postgres and Redis with two server instances: convergence,
cross-instance sync, late-joiner catch-up, persistence through compaction, restore, auth
rejection, viewer enforcement, revocation. A load test with 500 concurrent editors checks that
every replica ends identical and measures latency (p50 4.7 ms, p99 99 ms on a laptop).

**Q: How would you scale to 1M concurrent users?**
Instances are stateless apart from caches, so add more. Bottlenecks in order: Redis
pub/sub fan-out (shard it, or route each doc to an owning instance with consistent
hashing so most traffic stays local), Postgres write volume (larger batches, partition
the log table, or move snapshots to object storage), and very hot single documents
(batch outgoing updates, separate readers from writers).

**Q: What would you change if you started again?**
Stamp presence with the authenticated identity on the server, use revocable sessions,
and add an explicit per-document "owner instance" option for very hot documents.

---

## Glossary

- **CRDT**: Conflict-free Replicated Data Type. Replicas that receive the same set of
  operations end in the same state, in any order.
- **State vector**: a map `clientID → number of operations seen from that client`. A compact
  summary of "what I have".
- **Tombstone**: a deleted item kept as a marker so concurrent operations that reference it still work.
- **Awareness**: ephemeral per-user state (cursor, name). Not saved.
- **Room**: one document's in-memory copy on one server instance.
- **Fan-out**: sending one incoming update to all other subscribers.
