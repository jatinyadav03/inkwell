import { Router, type Request } from 'express';
import { z } from 'zod';
import * as Y from 'yjs';
import type { Db } from '../db/pool.js';
import { currentUser } from '../auth/middleware.js';
import { canEdit, canManage, getRole, isUuid, type Role } from '../services/permissions.js';
import { getDocument, listDocuments, listMembers } from '../services/documents.js';
import type { RoomManager } from '../collab/RoomManager.js';
import { CONTENT_FIELD, TITLE_KEY } from '../collab/Room.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';

const createDoc = z.object({ title: z.string().trim().max(200).optional() });
const addMember = z.object({ email: z.string().trim().toLowerCase().email(), role: z.enum(['editor', 'viewer']) });
const changeRole = z.object({ role: z.enum(['editor', 'viewer']) });
const createVersion = z.object({ name: z.string().trim().min(1).max(100) });

/** Load the caller's role, 404ing if they can't see the document (never 403: don't leak existence). */
async function access(db: Db, req: Request): Promise<{ docId: string; userId: string; role: Role }> {
  const docId = String(req.params.id);
  if (!isUuid(docId)) throw notFound();
  const userId = currentUser(req).sub;
  const role = await getRole(db, docId, userId);
  if (!role) throw notFound('Document not found');
  return { docId, userId, role };
}

/** Initial Yjs state for a new document, with the title set. */
function initialState(title: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap('meta').set(TITLE_KEY, title);
  doc.getXmlFragment(CONTENT_FIELD);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

export function documentsRouter(db: Db, rooms: RoomManager): Router {
  const r = Router();

  r.get('/', async (req, res) => {
    res.json({ documents: await listDocuments(db, currentUser(req).sub) });
  });

  r.post('/', async (req, res) => {
    const { title = 'Untitled' } = createDoc.parse(req.body ?? {});
    const name = title || 'Untitled';
    const { rows } = await db.query<{ id: string }>(
      'INSERT INTO documents (owner_id, title, snapshot) VALUES ($1, $2, $3) RETURNING id',
      [currentUser(req).sub, name, Buffer.from(initialState(name))],
    );
    res.status(201).json({ id: rows[0]!.id });
  });

  r.get('/:id', async (req, res) => {
    const { docId, role } = await access(db, req);
    const doc = await getDocument(db, docId);
    if (!doc) throw notFound();
    res.json({ document: { ...doc, role } });
  });

  r.delete('/:id', async (req, res) => {
    const { docId, role } = await access(db, req);
    if (!canManage(role)) throw forbidden('Only the owner can delete this document');
    await db.query('DELETE FROM documents WHERE id = $1', [docId]);
    await rooms.notify(docId, { kind: 'deleted' });
    res.status(204).end();
  });

  // ------------------------------------------------------------------ sharing

  r.get('/:id/members', async (req, res) => {
    const { docId } = await access(db, req);
    res.json({ members: await listMembers(db, docId) });
  });

  r.post('/:id/members', async (req, res) => {
    const { docId, userId, role } = await access(db, req);
    if (!canManage(role)) throw forbidden('Only the owner can share this document');
    const body = addMember.parse(req.body);
    const { rows } = await db.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = $1', [body.email]);
    const target = rows[0];
    if (!target) throw notFound('No user with that email. Ask them to sign up first.');
    if (target.id === userId) throw badRequest('You already own this document');
    await db.query(
      `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [docId, target.id, body.role],
    );
    await rooms.notify(docId, { kind: 'role-changed', userId: target.id });
    res.status(201).json({ members: await listMembers(db, docId) });
  });

  r.patch('/:id/members/:userId', async (req, res) => {
    const { docId, role } = await access(db, req);
    if (!canManage(role)) throw forbidden();
    const body = changeRole.parse(req.body);
    const targetId = String(req.params.userId);
    if (!isUuid(targetId)) throw notFound();
    const result = await db.query('UPDATE document_members SET role = $3 WHERE doc_id = $1 AND user_id = $2', [
      docId,
      targetId,
      body.role,
    ]);
    if (result.rowCount === 0) throw notFound('Member not found');
    // Open connections cached the old role; make them reconnect and re-check.
    await rooms.notify(docId, { kind: 'role-changed', userId: targetId });
    res.json({ members: await listMembers(db, docId) });
  });

  r.delete('/:id/members/:userId', async (req, res) => {
    const { docId, userId, role } = await access(db, req);
    const targetId = String(req.params.userId);
    if (!isUuid(targetId)) throw notFound();
    // Owners can remove anyone; members can remove themselves (leave).
    if (!canManage(role) && targetId !== userId) throw forbidden();
    await db.query('DELETE FROM document_members WHERE doc_id = $1 AND user_id = $2', [docId, targetId]);
    await rooms.notify(docId, { kind: 'revoked', userId: targetId });
    res.status(204).end();
  });

  // ------------------------------------------------------------------ version history

  r.get('/:id/versions', async (req, res) => {
    const { docId } = await access(db, req);
    const { rows } = await db.query(
      `SELECT v.id, v.name, v.created_at AS "createdAt", u.name AS "createdBy"
         FROM document_versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.doc_id = $1 ORDER BY v.created_at DESC LIMIT 100`,
      [docId],
    );
    res.json({ versions: rows });
  });

  r.post('/:id/versions', async (req, res) => {
    const { docId, userId, role } = await access(db, req);
    if (!canEdit(role)) throw forbidden('Viewers cannot save versions');
    const { name } = createVersion.parse(req.body);
    const state = await rooms.currentState(docId);
    if (!state) throw notFound();
    const { rows } = await db.query(
      `INSERT INTO document_versions (doc_id, name, state, created_by) VALUES ($1, $2, $3, $4)
       RETURNING id, name, created_at AS "createdAt"`,
      [docId, name, Buffer.from(state), userId],
    );
    res.status(201).json({ version: rows[0] });
  });

  /** Returns the version's Yjs state (base64) so the client can render a read-only preview. */
  r.get('/:id/versions/:versionId', async (req, res) => {
    const { docId } = await access(db, req);
    const versionId = String(req.params.versionId);
    if (!isUuid(versionId)) throw notFound();
    const { rows } = await db.query<{ id: string; name: string; state: Buffer; createdAt: string }>(
      'SELECT id, name, state, created_at AS "createdAt" FROM document_versions WHERE id = $1 AND doc_id = $2',
      [versionId, docId],
    );
    const v = rows[0];
    if (!v) throw notFound('Version not found');
    res.json({ version: { id: v.id, name: v.name, createdAt: v.createdAt, state: v.state.toString('base64') } });
  });

  r.post('/:id/versions/:versionId/restore', async (req, res) => {
    const { docId, userId, role } = await access(db, req);
    if (!canEdit(role)) throw forbidden('Viewers cannot restore versions');
    const versionId = String(req.params.versionId);
    if (!isUuid(versionId)) throw notFound();
    const { rows } = await db.query<{ state: Buffer; name: string }>(
      'SELECT state, name FROM document_versions WHERE id = $1 AND doc_id = $2',
      [versionId, docId],
    );
    const v = rows[0];
    if (!v) throw notFound('Version not found');
    // Save the current state first so a restore is never destructive.
    const current = await rooms.currentState(docId);
    if (current) {
      await db.query(
        'INSERT INTO document_versions (doc_id, name, state, created_by) VALUES ($1, $2, $3, $4)',
        [docId, `Before restoring "${v.name}"`, Buffer.from(current), userId],
      );
    }
    await rooms.restore(docId, new Uint8Array(v.state));
    res.status(204).end();
  });

  return r;
}
