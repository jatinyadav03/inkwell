# Inkwell

A real-time collaborative document editor. Several people can edit the same document at
once, see each other's cursors, keep working offline, and restore earlier versions.
The server scales horizontally: clients editing the same document can be connected to
different server instances and still see each other's edits within milliseconds.

**Live demo:** https://inkwell-08la.onrender.com
(free hosting: the first visit after a quiet spell can take up to a minute while the server wakes up)

**Stack:** TypeScript · React · Node.js · WebSockets · Yjs (CRDT) · PostgreSQL · Redis · Docker

## Features

- **Live co-editing** with rich text (headings, lists, code blocks, quotes). Concurrent edits merge automatically with a CRDT, with no locking and no lost keystrokes.
- **Live cursors and presence**: see who is in the document and where they are typing.
- **Offline editing**: edits are stored in the browser (IndexedDB) and sync when the connection returns.
- **Sharing with roles**: owner / editor / viewer. Viewer restrictions are enforced on the server, not just in the UI.
- **Version history**: save named versions, preview them, restore one (restoring never destroys the current content).
- **Horizontal scaling**: any number of stateless server instances behind a plain round-robin load balancer, kept in sync through Redis pub/sub.
- **Operations**: health check, Prometheus metrics, graceful shutdown that flushes unsaved edits, CI.

## Results

Load test (`server/loadtest/run.ts`) on a single laptop (Apple Silicon), two server
instances, local Postgres and Redis. Editors were spread across both instances, so most
edits had to cross Redis to reach the other editors:

| Editors | Documents | Edits/sec | p50 latency | p95 | p99 | Replicas diverged |
|---|---|---|---|---|---|---|
| 500 | 50 (10 editors each) | ~1,430 | 4.7 ms | 60 ms | 99 ms | 0 |

Latency is measured end to end: an edit leaves one editor and arrives at another
(editor → server A → Redis → server B → editor). The load generator runs all 500
editors in one Node process on the same machine, so it is part of what is being measured.
Run it yourself; your numbers will differ.

## Architecture

```
 Browser (React + editor)                 Browser                     Browser
   Y.Doc ── IndexedDB (offline)             Y.Doc                       Y.Doc
     │ WebSocket                              │                           │
     ▼                                        ▼                           ▼
 ┌──────────────── load balancer (round-robin, no sticky sessions) ──────────────┐
 └───────────────┬──────────────────────────────────────────────┬────────────────┘
                 ▼                                              ▼
       ┌──────────────────┐        Redis pub/sub        ┌──────────────────┐
       │ server instance A│◄──── doc:<id> channel ─────►│ server instance B│
       │  Room (Y.Doc)    │   updates, presence, sync   │  Room (Y.Doc)    │
       └────────┬─────────┘                             └────────┬─────────┘
                │      batched appends + compaction              │
                └─────────────────────►  PostgreSQL ◄────────────┘
                          snapshot + update log, users, members, versions
```

Each server instance keeps one in-memory copy (a "room") of every document that has
someone connected to it. See **[DESIGN.md](DESIGN.md)** for how sync, persistence, scaling,
security and failure handling work, and for the trade-offs.

## Run it locally

Requirements: Node 24+, Docker.

```bash
npm install
docker compose up -d          # Postgres + Redis
cp .env.example .env          # then set JWT_SECRET (openssl rand -hex 32)
npm run migrate
npm run dev                   # API on :4000, app on http://localhost:5173
```

Open http://localhost:5173 in two different browsers (or one normal and one private window),
create two accounts, share a document from one to the other, and type in both.

### Two server instances behind a load balancer

```bash
docker compose -f docker-compose.yml -f docker-compose.scale.yml up --build
# open http://localhost:8088
```

### Tests

```bash
docker compose up -d   # also creates the inkwell_test database on first start
npm test
```

The integration tests start real server instances against real Postgres and Redis. They cover:
convergence on one instance and across instances, catching up on edits that haven't been
saved to the database yet, presence across instances, persistence through unload and
compaction, version restore, handshake rejection (no session / wrong origin / not a
member), server-side enforcement of read-only access, and access revocation across instances.

### Load test

```bash
# terminal 1 and 2: two instances
PORT=4001 npm run dev --workspace server
PORT=4002 npm run dev --workspace server
# terminal 3
SERVERS=http://localhost:4001,http://localhost:4002 DOCS=50 CLIENTS=10 DURATION=30 npm run loadtest
```

## Deploy (Render)

`render.yaml` is a Render Blueprint that creates the web service (from the Dockerfile),
a Postgres database and a Redis instance.

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo.
3. When asked, set `ALLOWED_ORIGINS` to the app's URL (e.g. `https://inkwell-xxxx.onrender.com`).

The server serves the built frontend itself, so the whole app is one origin: no CORS
setup, and the session cookie works for both HTTP and WebSocket requests.

## Project layout

```
server/src
  collab/        real-time engine
    Room.ts          one document's in-memory copy: sync, fan-out, batching, viewer checks
    RoomManager.ts   loads/unloads rooms, restore, access-change notifications
    bus.ts           Redis pub/sub between instances
    persistence.ts   Postgres snapshot + update log, compaction
    wsServer.ts      WebSocket upgrade: origin check, auth, permissions, heartbeats
    protocol.ts      wire format
  routes/        REST API (auth, documents, sharing, versions)
  db/            pool, migrations
server/test      integration + unit tests
server/loadtest  load generator
client/src
  lib/useCollab.ts   Y.Doc + WebSocket + IndexedDB wiring, presence, connection state
  pages/Editor.tsx   editor, toolbar, title, sharing, history
```
