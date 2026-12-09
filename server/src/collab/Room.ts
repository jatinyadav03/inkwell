import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import type { WebSocket } from 'ws';
import { MessageType, SyncMessageType, encodeAwareness, encodeSyncStep1, encodeUpdate } from './protocol.js';
import { BusMessageType, type Bus, type BusMessage, type ControlMessage } from './bus.js';
import type { DocumentStore } from './persistence.js';
import type { Role } from '../services/permissions.js';
import { canEdit } from '../services/permissions.js';
import { TokenBucket } from '../lib/rateLimit.js';
import { metrics } from '../lib/metrics.js';
import type { Logger } from '../lib/logger.js';

/** Transaction origins that are NOT local edits (so we don't republish or re-persist them). */
export const LOAD_ORIGIN = Symbol('load');
export const BUS_ORIGIN = Symbol('bus');
/** A server-side edit (e.g. restoring a version). Treated like a local edit. */
export const SERVER_ORIGIN = Symbol('server');

export const TITLE_KEY = 'title';
export const CONTENT_FIELD = 'content';

/** Close a client whose outgoing buffer grows past this; it can't keep up. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export interface Connection {
  ws: WebSocket;
  userId: string;
  role: Role;
  /** Awareness client ids this socket controls, removed when it disconnects. */
  awarenessIds: Set<number>;
  bucket: TokenBucket;
}

export interface RoomDeps {
  store: DocumentStore;
  bus: Bus;
  log: Logger;
  flushMs: number;
  compactThreshold: number;
}

/**
 * One in-memory replica of a document, shared by every client connected to this
 * instance. Responsibilities:
 *  - apply client updates and fan them out (locally + via the bus)
 *  - batch updates and persist them
 *  - track presence (awareness)
 *  - enforce read-only access for viewers
 */
export class Room {
  readonly doc = new Y.Doc({ gc: true });
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  readonly conns = new Map<WebSocket, Connection>();
  /** Number of outstanding RoomManager.acquire() holds. The room is unloaded only at zero. */
  holds = 0;

  private pending: Uint8Array[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private logLength = 0;
  private compacting = false;
  private titleTimer: NodeJS.Timeout | null = null;
  private destroyed = false;

  constructor(
    readonly docId: string,
    private readonly deps: RoomDeps,
  ) {
    // The server is not a participant in presence.
    this.awareness.setLocalState(null);
    this.doc.on('update', this.onDocUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);
    this.doc.getMap('meta').observe(this.onMetaChange);
  }

  /** Subscribe to the bus first, then read Postgres, so no update can fall in between. */
  async load(): Promise<boolean> {
    const end = metrics.roomLoadSeconds.startTimer();
    await this.deps.bus.subscribe(this.docId, this.onBusMessage);
    const loaded = await this.deps.store.load(this.docId);
    if (!loaded) {
      end();
      return false;
    }
    Y.transact(
      this.doc,
      () => {
        for (const u of loaded.updates) Y.applyUpdate(this.doc, u, LOAD_ORIGIN);
      },
      LOAD_ORIGIN,
    );
    this.logLength = loaded.logLength;
    // Ask other instances for anything they have that isn't in Postgres yet
    // (their unflushed buffer), and for their clients' presence.
    this.deps.bus.publish(this.docId, BusMessageType.SyncRequest, Y.encodeStateVector(this.doc));
    end();
    return true;
  }

  // ---------------------------------------------------------------- connections

  addConnection(ws: WebSocket, userId: string, role: Role): Connection {
    const conn: Connection = {
      ws,
      userId,
      role,
      awarenessIds: new Set(),
      // ~100 msgs/s sustained, bursts of 300 (typing + cursor moves are small and frequent).
      bucket: new TokenBucket(300, 100),
    };
    this.conns.set(ws, conn);
    metrics.connections.inc();

    // Standard Yjs handshake: send our state vector; the client answers with what we lack.
    this.send(conn, encodeSyncStep1(this.doc));
    const states = this.awareness.getStates();
    if (states.size > 0) this.send(conn, encodeAwareness(this.awareness, [...states.keys()]));
    return conn;
  }

  removeConnection(ws: WebSocket): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    this.conns.delete(ws);
    metrics.connections.dec();
    if (conn.awarenessIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.awarenessIds], null);
    }
  }

  get size(): number {
    return this.conns.size;
  }

  handleMessage(conn: Connection, data: Uint8Array): void {
    if (!conn.bucket.tryTake()) {
      metrics.rejectedUpdates.inc({ reason: 'rate_limited' });
      conn.ws.close(1008, 'rate limit exceeded');
      return;
    }
    try {
      const decoder = decoding.createDecoder(data);
      const type = decoding.readVarUint(decoder);
      switch (type) {
        case MessageType.Sync:
          metrics.messagesIn.inc({ type: 'sync' });
          this.handleSync(conn, decoder);
          break;
        case MessageType.Awareness:
          metrics.messagesIn.inc({ type: 'awareness' });
          awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), conn);
          break;
        case MessageType.QueryAwareness:
          this.send(conn, encodeAwareness(this.awareness, [...this.awareness.getStates().keys()]));
          break;
        default:
          metrics.rejectedUpdates.inc({ reason: 'unknown_message' });
      }
    } catch (err) {
      // Malformed or malicious input. Don't let it affect anyone else.
      this.deps.log.warn({ err, docId: this.docId, userId: conn.userId }, 'bad message, closing connection');
      metrics.rejectedUpdates.inc({ reason: 'malformed' });
      conn.ws.close(1003, 'malformed message');
    }
  }

  private handleSync(conn: Connection, decoder: decoding.Decoder): void {
    const syncType = decoding.readVarUint(decoder);
    if (syncType === SyncMessageType.Step1) {
      // Client sent its state vector; reply with everything it is missing.
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MessageType.Sync);
      syncProtocol.readSyncStep1(decoder, enc, this.doc);
      this.send(conn, encoding.toUint8Array(enc));
      return;
    }
    if (syncType === SyncMessageType.Step2 || syncType === SyncMessageType.Update) {
      // Server-side authorisation: a viewer's client could be modified to send edits.
      // The editor UI being read-only is not a security boundary; this check is.
      if (!canEdit(conn.role)) {
        metrics.rejectedUpdates.inc({ reason: 'read_only' });
        return;
      }
      const update = decoding.readVarUint8Array(decoder);
      Y.applyUpdate(this.doc, update, conn);
      return;
    }
    throw new Error(`unknown sync message type ${syncType}`);
  }

  // ---------------------------------------------------------------- fan-out

  private onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === LOAD_ORIGIN) return;
    const message = encodeUpdate(update);
    for (const conn of this.conns.values()) {
      if (conn.ws !== (origin as Connection | undefined)?.ws) this.send(conn, message);
    }
    if (origin === BUS_ORIGIN) return; // the instance that produced it persists it
    this.deps.bus.publish(this.docId, BusMessageType.Update, update);
    this.enqueuePersist(update);
  };

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    const conn = origin as Connection | null;
    if (conn && this.conns.get(conn.ws) === conn) {
      for (const id of added) conn.awarenessIds.add(id);
      for (const id of removed) conn.awarenessIds.delete(id);
    }
    const changed = [...added, ...updated, ...removed];
    const message = encodeAwareness(this.awareness, changed);
    for (const c of this.conns.values()) this.send(c, message);
    if (origin !== BUS_ORIGIN) {
      this.deps.bus.publish(
        this.docId,
        BusMessageType.Awareness,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
      );
    }
  };

  private onBusMessage = (msg: BusMessage): void => {
    if (this.destroyed) return;
    switch (msg.type) {
      case BusMessageType.Update:
      case BusMessageType.SyncReply:
        Y.applyUpdate(this.doc, msg.data, BUS_ORIGIN);
        break;
      case BusMessageType.Awareness:
        awarenessProtocol.applyAwarenessUpdate(this.awareness, msg.data, BUS_ORIGIN);
        break;
      case BusMessageType.SyncRequest: {
        const diff = Y.encodeStateAsUpdate(this.doc, msg.data);
        // An empty update encodes to 2 bytes; skip it.
        if (diff.byteLength > 2) this.deps.bus.publish(this.docId, BusMessageType.SyncReply, diff);
        const local = [...this.conns.values()].flatMap((c) => [...c.awarenessIds]);
        if (local.length > 0) {
          this.deps.bus.publish(
            this.docId,
            BusMessageType.Awareness,
            awarenessProtocol.encodeAwarenessUpdate(this.awareness, local),
          );
        }
        break;
      }
      case BusMessageType.Control:
        this.onControl?.(JSON.parse(new TextDecoder().decode(msg.data)) as ControlMessage);
        break;
    }
  };

  /** Set by RoomManager so control messages (delete, revoke) can close sockets. */
  onControl: ((msg: ControlMessage) => void) | null = null;

  private send(conn: Connection, message: Uint8Array): void {
    const { ws } = conn;
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // Slow consumer: dropping messages would corrupt its replica, so disconnect it.
      // On reconnect the sync handshake brings it up to date.
      metrics.rejectedUpdates.inc({ reason: 'slow_consumer' });
      ws.close(1013, 'client too slow');
      return;
    }
    ws.send(message, (err) => {
      if (err) this.removeConnection(ws);
    });
  }

  // ---------------------------------------------------------------- persistence

  private enqueuePersist(update: Uint8Array): void {
    this.pending.push(update);
    if (this.pending.length >= 100) {
      void this.flush();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.flush(), this.deps.flushMs);
    }
  }

  /**
   * Write buffered updates as one merged row. Flushes are chained so they never run
   * concurrently. If a write fails, the updates go back into the buffer and are retried.
   * Updates that are lost only if this process crashes in the flush window are still
   * held by every connected client, and get re-sent by the sync handshake on reconnect.
   */
  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushing = this.flushing.then(async () => {
      if (this.pending.length === 0) return;
      const batch = this.pending;
      this.pending = [];
      try {
        await this.deps.store.append(this.docId, Y.mergeUpdates(batch));
        this.logLength += 1;
      } catch (err) {
        this.deps.log.error({ err, docId: this.docId }, 'persist failed; will retry');
        this.pending = batch.concat(this.pending);
        if (!this.destroyed && !this.flushTimer) {
          this.flushTimer = setTimeout(() => void this.flush(), 1000);
        }
        return;
      }
      if (this.logLength >= this.deps.compactThreshold) void this.compact();
    });
    return this.flushing;
  }

  private async compact(): Promise<void> {
    if (this.compacting) return;
    this.compacting = true;
    try {
      const { merged, bytes } = await this.deps.store.compact(this.docId);
      this.logLength = Math.max(0, this.logLength - merged);
      this.deps.log.debug({ docId: this.docId, merged, bytes }, 'compacted');
    } catch (err) {
      this.deps.log.error({ err, docId: this.docId }, 'compaction failed');
    } finally {
      this.compacting = false;
    }
  }

  // ---------------------------------------------------------------- title

  /** The title lives in the shared doc so renames show up live; mirror it to Postgres for listings. */
  private onMetaChange = (event: Y.YMapEvent<unknown>): void => {
    const origin = event.transaction.origin;
    if (origin === LOAD_ORIGIN || origin === BUS_ORIGIN) return;
    if (!event.keysChanged.has(TITLE_KEY)) return;
    if (this.titleTimer) clearTimeout(this.titleTimer);
    this.titleTimer = setTimeout(() => {
      this.titleTimer = null;
      void this.persistTitle();
    }, 500);
  };

  private async persistTitle(): Promise<void> {
    const raw = this.doc.getMap('meta').get(TITLE_KEY);
    const title = (typeof raw === 'string' ? raw : '').trim().slice(0, 200) || 'Untitled';
    try {
      await this.deps.store.setTitle(this.docId, title);
    } catch (err) {
      this.deps.log.error({ err, docId: this.docId }, 'title persist failed');
    }
  }

  // ---------------------------------------------------------------- lifecycle

  closeAll(code: number, reason: string): void {
    for (const conn of [...this.conns.values()]) conn.ws.close(code, reason);
  }

  closeUser(userId: string, code: number, reason: string): void {
    for (const conn of [...this.conns.values()]) if (conn.userId === userId) conn.ws.close(code, reason);
  }

  async destroy(): Promise<void> {
    if (this.titleTimer) {
      clearTimeout(this.titleTimer);
      this.titleTimer = null;
      await this.persistTitle();
    }
    // Nobody is connected any more, so these buffered edits exist only here (and in
    // browsers' offline caches). Retry for a while before giving up on Postgres.
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.flush();
      if (this.pending.length === 0) break;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    if (this.pending.length > 0) {
      this.deps.log.error({ docId: this.docId, updates: this.pending.length }, 'dropping unsaved updates on unload');
    }
    this.destroyed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    await this.deps.bus.unsubscribe(this.docId).catch(() => {});
    this.awareness.destroy();
    this.doc.destroy();
  }
}
