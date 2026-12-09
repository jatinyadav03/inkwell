import { useEffect, useState, type FormEvent } from 'react';
import { api, type Member, type Role } from '../lib/api';
import { colorFor, initials } from '../lib/colors';

export function ShareDialog({ docId, canManage, onClose }: { docId: string; canManage: boolean; onClose: () => void }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Exclude<Role, 'owner'>>('editor');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ members: Member[] }>(`/documents/${docId}/members`).then((r) => setMembers(r.members), (e) => setError(e.message));
  }, [docId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function invite(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ members: Member[] }>(`/documents/${docId}/members`, { method: 'POST', body: { email, role } });
      setMembers(r.members);
      setEmail('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(userId: string, next: Exclude<Role, 'owner'>) {
    try {
      const r = await api<{ members: Member[] }>(`/documents/${docId}/members/${userId}`, { method: 'PATCH', body: { role: next } });
      setMembers(r.members);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function remove(userId: string) {
    try {
      await api(`/documents/${docId}/members/${userId}`, { method: 'DELETE' });
      setMembers((m) => m.filter((x) => x.userId !== userId));
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="share-title" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2 id="share-title">Share</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {canManage && (
          <form className="invite" onSubmit={invite}>
            <input type="email" required placeholder="Email address" value={email} onChange={(e) => setEmail(e.target.value)} />
            <select value={role} onChange={(e) => setRole(e.target.value as 'editor' | 'viewer')} aria-label="Role">
              <option value="editor">Can edit</option>
              <option value="viewer">Can view</option>
            </select>
            <button className="btn primary" disabled={busy}>Invite</button>
          </form>
        )}
        {error && <p className="error">{error}</p>}
        <ul className="member-list">
          {members.map((m) => (
            <li key={m.userId}>
              <span className="avatar" style={{ background: colorFor(m.userId) }}>{initials(m.name)}</span>
              <span className="member-info">
                <strong>{m.name}</strong>
                <small>{m.email}</small>
              </span>
              {m.role === 'owner' || !canManage ? (
                <span className="role-label">{m.role === 'owner' ? 'Owner' : m.role === 'editor' ? 'Can edit' : 'Can view'}</span>
              ) : (
                <>
                  <select value={m.role} onChange={(e) => changeRole(m.userId, e.target.value as 'editor' | 'viewer')} aria-label={`Role for ${m.name}`}>
                    <option value="editor">Can edit</option>
                    <option value="viewer">Can view</option>
                  </select>
                  <button className="icon-btn" title="Remove" aria-label={`Remove ${m.name}`} onClick={() => remove(m.userId)}>✕</button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
