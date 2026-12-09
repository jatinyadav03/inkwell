import * as Y from 'yjs';
import { Room, SERVER_ORIGIN, CONTENT_FIELD, type RoomDeps } from './Room.js';
import type { ControlMessage } from './bus.js';
import { metrics } from '../lib/metrics.js';

/**
 * Owns the set of documents loaded on this instance.
 *
 * - Rooms are loaded on first connection and unloaded after `idleMs` with no clients,
 *   so memory tracks active documents, not all documents.
 * - Concurrent connects to the same doc share one load (the map stores the promise).
 * - A connect that races an unload waits for the unload's final flush to finish before
 *   reloading from Postgres, so it can't read state that is missing the last writes.
 */
export class RoomManager {
  private readonly rooms = new Map<string, Promise<Room | null>>();
  private readonly unloading = new Map<string, Promise<void>>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly deps: RoomDeps,
    private readonly idleMs: number,
  ) {}

  /**
   * Get (loading if needed) the room for a document and take a hold on it. Every
   * acquire must be paired with release(). Returns null if the document doesn't exist.
   */
  async acquire(docId: string): Promise<Room | null> {
    for (;;) {
      this.cancelIdle(docId);
      const pendingUnload = this.unloading.get(docId);
      if (pendingUnload) {
        await pendingUnload;
        continue;
      }
      let entry = this.rooms.get(docId);
      if (!entry) {
        entry = this.load(docId);
        this.rooms.set(docId, entry);
      }
      const room = await entry;
      if (!room) return null;
      // An unload may have started while we were awaiting; if so, start over.
      if (this.rooms.get(docId) !== entry) continue;
      room.holds += 1;
      this.cancelIdle(docId);
      return room;
    }
  }

  private async load(docId: string): Promise<Room | null> {
    const room = new Room(docId, this.deps);
    room.onControl = (msg) => this.applyControl(room, msg);
    try {
      const exists = await room.load();
      if (!exists) {
        this.rooms.delete(docId);
        await room.destroy();
        return null;
      }
      metrics.rooms.inc();
      return room;
    } catch (err) {
      this.rooms.delete(docId);
      await room.destroy().catch(() => {});
      throw err;
    }
  }

  /** Drop a hold taken by acquire(). Schedules an unload once nobody holds the room. */
  release(room: Room): void {
    room.holds = Math.max(0, room.holds - 1);
    if (room.holds > 0) return;
    this.cancelIdle(room.docId);
    if (this.idleMs === 0) {
      void this.unload(room.docId);
      return;
    }
    this.idleTimers.set(
      room.docId,
      setTimeout(() => void this.unload(room.docId), this.idleMs),
    );
  }

  private cancelIdle(docId: string): void {
    const t = this.idleTimers.get(docId);
    if (t) {
      clearTimeout(t);
      this.idleTimers.delete(docId);
    }
  }

  async unload(docId: string): Promise<void> {
    this.cancelIdle(docId);
    const entry = this.rooms.get(docId);
    if (!entry) return;
    const room = await entry;
    if (!room || room.holds > 0) return;
    this.rooms.delete(docId);
    const done = room
      .destroy()
      .catch((err) => this.deps.log.error({ err, docId }, 'room destroy failed'))
      .finally(() => {
        this.unloading.delete(docId);
        metrics.rooms.dec();
      });
    this.unloading.set(docId, done);
    await done;
  }

  /** Only returns a room that is already loaded. */
  async peek(docId: string): Promise<Room | null> {
    return (await this.rooms.get(docId)) ?? null;
  }

  // ---------------------------------------------------------------- admin actions

  /** Current full state, from memory if loaded (includes unflushed edits), else from Postgres. */
  async currentState(docId: string): Promise<Uint8Array | null> {
    const room = await this.peek(docId);
    if (room) return Y.encodeStateAsUpdate(room.doc);
    const loaded = await this.deps.store.load(docId);
    if (!loaded) return null;
    return Y.mergeUpdates(loaded.updates);
  }

  /**
   * Restore a version: replace the live content with the version's content as a NEW edit.
   * History is never rewritten, so clients just receive a normal update, and the restore
   * itself can be undone by restoring an earlier version.
   */
  async restore(docId: string, versionState: Uint8Array): Promise<void> {
    const room = await this.acquire(docId);
    if (!room) throw new Error('document not found');
    const source = new Y.Doc();
    try {
      Y.applyUpdate(source, versionState);
      const from = source.getXmlFragment(CONTENT_FIELD);
      const to = room.doc.getXmlFragment(CONTENT_FIELD);
      room.doc.transact(() => {
        to.delete(0, to.length);
        // ProseMirror content only contains elements and text (no hooks).
        to.insert(0, from.toArray().map((node) => node.clone()) as (Y.XmlElement | Y.XmlText)[]);
      }, SERVER_ORIGIN);
      await room.flush();
    } finally {
      source.destroy();
      this.release(room);
    }
  }

  async notify(docId: string, msg: ControlMessage): Promise<void> {
    this.deps.bus.publishControl(docId, msg);
    const room = await this.peek(docId);
    if (room) this.applyControl(room, msg);
  }

  private applyControl(room: Room, msg: ControlMessage): void {
    switch (msg.kind) {
      case 'deleted':
        room.closeAll(4404, 'document deleted');
        break;
      case 'revoked':
        room.closeUser(msg.userId, 4403, 'access revoked');
        break;
      case 'role-changed':
        // Reconnecting re-reads the role from Postgres.
        room.closeUser(msg.userId, 4001, 'role changed');
        break;
    }
  }

  get loadedCount(): number {
    return this.rooms.size;
  }

  async shutdown(): Promise<void> {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    const rooms = await Promise.all(this.rooms.values());
    await Promise.all(
      rooms.map(async (room) => {
        if (!room) return;
        room.closeAll(1012, 'server restarting');
        await room.destroy().catch(() => {});
      }),
    );
    this.rooms.clear();
    await Promise.all(this.unloading.values());
  }
}
