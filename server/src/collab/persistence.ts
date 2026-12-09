import * as Y from 'yjs';
import { withTransaction, type Db } from '../db/pool.js';
import { metrics } from '../lib/metrics.js';

export interface LoadedDocument {
  /** Snapshot + every update in the log, already applied to a fresh Y.Doc's worth of state. */
  updates: Uint8Array[];
  /** Number of rows currently in the update log (used to decide when to compact). */
  logLength: number;
}

/**
 * Durable storage for Yjs documents.
 *
 * Writes are append-only: each flush inserts one row with the merged updates since the
 * previous flush. Periodically the log is compacted into `documents.snapshot`.
 * Yjs updates are commutative and idempotent, so the order rows are applied in, and
 * duplicates written by two instances, never change the result.
 */
export class DocumentStore {
  constructor(private readonly db: Db) {}

  /**
   * Load snapshot and log in ONE statement so both come from the same MVCC snapshot.
   * Two separate queries could race with a compaction (read old snapshot, then find the
   * log rows already deleted) and silently lose data.
   */
  async load(docId: string): Promise<LoadedDocument | null> {
    const { rows } = await this.db.query<{ snapshot: Buffer | null; updates: Buffer[] }>(
      `SELECT d.snapshot,
              COALESCE((SELECT array_agg(u.data ORDER BY u.id)
                          FROM document_updates u WHERE u.doc_id = d.id), '{}') AS updates
         FROM documents d
        WHERE d.id = $1`,
      [docId],
    );
    const row = rows[0];
    if (!row) return null;
    const updates: Uint8Array[] = [];
    if (row.snapshot) updates.push(new Uint8Array(row.snapshot));
    for (const u of row.updates) updates.push(new Uint8Array(u));
    return { updates, logLength: row.updates.length };
  }

  async append(docId: string, update: Uint8Array): Promise<void> {
    const end = metrics.persistFlushSeconds.startTimer();
    try {
      await this.db.query(
        `WITH ins AS (INSERT INTO document_updates (doc_id, data) VALUES ($1, $2))
         UPDATE documents SET updated_at = now() WHERE id = $1`,
        [docId, Buffer.from(update)],
      );
    } finally {
      end();
    }
  }

  /**
   * Fold the update log into the snapshot.
   *
   * - `FOR UPDATE` on the document row serialises concurrent compactions (two instances
   *   may hold the same document).
   * - We delete exactly the row ids we merged, never `id <= max`: a concurrent insert can
   *   hold a lower sequence value but commit later, and a range delete would drop it.
   * - Loading into a Y.Doc and re-encoding (rather than Y.mergeUpdates) lets Yjs garbage
   *   collect deleted content, so the snapshot shrinks.
   */
  async compact(docId: string): Promise<{ merged: number; bytes: number }> {
    return withTransaction(this.db, async (client) => {
      const doc = await client.query<{ snapshot: Buffer | null }>(
        'SELECT snapshot FROM documents WHERE id = $1 FOR UPDATE',
        [docId],
      );
      if (!doc.rows[0]) return { merged: 0, bytes: 0 };
      const log = await client.query<{ id: string; data: Buffer }>(
        'SELECT id, data FROM document_updates WHERE doc_id = $1 ORDER BY id',
        [docId],
      );
      if (log.rows.length === 0) return { merged: 0, bytes: 0 };

      const ydoc = new Y.Doc();
      try {
        Y.transact(ydoc, () => {
          if (doc.rows[0]!.snapshot) Y.applyUpdate(ydoc, doc.rows[0]!.snapshot);
          for (const r of log.rows) Y.applyUpdate(ydoc, r.data);
        });
        const state = Y.encodeStateAsUpdate(ydoc);
        await client.query('UPDATE documents SET snapshot = $2 WHERE id = $1', [docId, Buffer.from(state)]);
        await client.query('DELETE FROM document_updates WHERE id = ANY($1::bigint[])', [
          log.rows.map((r) => r.id),
        ]);
        metrics.compactions.inc();
        return { merged: log.rows.length, bytes: state.byteLength };
      } finally {
        ydoc.destroy();
      }
    });
  }

  async setTitle(docId: string, title: string): Promise<void> {
    await this.db.query('UPDATE documents SET title = $2, updated_at = now() WHERE id = $1', [docId, title]);
  }
}
