import type { Db } from '../db/pool.js';
import type { Role } from './permissions.js';

export interface DocumentSummary {
  id: string;
  title: string;
  role: Role;
  ownerName: string;
  updatedAt: string;
}

export async function listDocuments(db: Db, userId: string): Promise<DocumentSummary[]> {
  const { rows } = await db.query<DocumentSummary>(
    `SELECT d.id, d.title, d.updated_at AS "updatedAt", u.name AS "ownerName",
            CASE WHEN d.owner_id = $1 THEN 'owner' ELSE m.role END AS role
       FROM documents d
       JOIN users u ON u.id = d.owner_id
       LEFT JOIN document_members m ON m.doc_id = d.id AND m.user_id = $1
      WHERE d.owner_id = $1 OR m.user_id IS NOT NULL
      ORDER BY d.updated_at DESC
      LIMIT 200`,
    [userId],
  );
  return rows;
}

export async function getDocument(db: Db, docId: string) {
  const { rows } = await db.query<{ id: string; title: string; ownerId: string; ownerName: string; updatedAt: string }>(
    `SELECT d.id, d.title, d.owner_id AS "ownerId", u.name AS "ownerName", d.updated_at AS "updatedAt"
       FROM documents d JOIN users u ON u.id = d.owner_id WHERE d.id = $1`,
    [docId],
  );
  return rows[0] ?? null;
}

export async function listMembers(db: Db, docId: string) {
  const { rows } = await db.query<{ userId: string; name: string; email: string; role: Role }>(
    `SELECT * FROM (
       SELECT u.id AS "userId", u.name, u.email, 'owner' AS role
         FROM documents d JOIN users u ON u.id = d.owner_id WHERE d.id = $1
       UNION ALL
       SELECT u.id, u.name, u.email, m.role
         FROM document_members m JOIN users u ON u.id = m.user_id WHERE m.doc_id = $1
     ) x
     ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, name`,
    [docId],
  );
  return rows;
}
