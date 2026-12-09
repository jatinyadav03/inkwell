import type { Db } from '../db/pool.js';

export type Role = 'owner' | 'editor' | 'viewer';

export const canEdit = (role: Role | null): boolean => role === 'owner' || role === 'editor';
export const canManage = (role: Role | null): boolean => role === 'owner';

/** The caller's role on a document, or null if the document doesn't exist or they have no access. */
export async function getRole(db: Db, docId: string, userId: string): Promise<Role | null> {
  const { rows } = await db.query<{ role: Role }>(
    `SELECT CASE WHEN d.owner_id = $2 THEN 'owner' ELSE m.role END AS role
       FROM documents d
       LEFT JOIN document_members m ON m.doc_id = d.id AND m.user_id = $2
      WHERE d.id = $1 AND (d.owner_id = $2 OR m.user_id IS NOT NULL)`,
    [docId, userId],
  );
  return rows[0]?.role ?? null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string): boolean => UUID_RE.test(s);
