import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, type DocumentSummary } from '../lib/api';
import { useAuth } from '../lib/auth';
import { timeAgo } from '../lib/colors';
import { Header } from './Header';

export function Documents() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'mine' | 'shared'>('all');

  useEffect(() => {
    api<{ documents: DocumentSummary[] }>('/documents').then((r) => setDocs(r.documents), (e) => setError(e.message));
  }, []);

  async function create() {
    try {
      const { id } = await api<{ id: string }>('/documents', { method: 'POST', body: { title: 'Untitled' } });
      navigate(`/d/${id}`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function remove(doc: DocumentSummary) {
    if (!confirm(`Delete "${doc.title}" for everyone? This cannot be undone.`)) return;
    try {
      await api(`/documents/${doc.id}`, { method: 'DELETE' });
      setDocs((d) => d?.filter((x) => x.id !== doc.id) ?? null);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const shown = (docs ?? []).filter((d) => filter === 'all' || (filter === 'mine' ? d.role === 'owner' : d.role !== 'owner'));

  return (
    <>
      <Header />
      <main className="docs-page">
        <div className="docs-head">
          <h1>Documents</h1>
          <button className="btn primary" onClick={create}>+ New document</button>
        </div>
        <div className="tabs" role="tablist">
          {(['all', 'mine', 'shared'] as const).map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'tab active' : 'tab'} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All' : f === 'mine' ? 'Owned by me' : 'Shared with me'}
            </button>
          ))}
        </div>
        {error && <p className="error">{error}</p>}
        {docs === null ? (
          <p className="muted">Loading…</p>
        ) : shown.length === 0 ? (
          <div className="empty">
            <p>No documents here yet.</p>
            {filter !== 'shared' && <button className="btn" onClick={create}>Create your first document</button>}
          </div>
        ) : (
          <ul className="doc-list">
            {shown.map((d) => (
              <li key={d.id}>
                <Link to={`/d/${d.id}`} className="doc-row">
                  <span className="doc-icon">▤</span>
                  <span className="doc-title">{d.title}</span>
                  <span className="doc-meta">{d.role === 'owner' ? 'You' : d.ownerName}</span>
                  <span className="doc-meta">{timeAgo(d.updatedAt)}</span>
                  {d.role !== 'owner' && <span className="badge">{d.role}</span>}
                </Link>
                {d.role === 'owner' && user && (
                  <button className="icon-btn danger" title="Delete" aria-label={`Delete ${d.title}`} onClick={() => remove(d)}>🗑</button>
                )}
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
