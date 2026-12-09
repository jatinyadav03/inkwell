import { useCallback, useEffect, useState, type FormEvent } from 'react';
import * as Y from 'yjs';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import { api, type Version } from '../lib/api';
import { timeAgo } from '../lib/colors';

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Read-only render of a saved version: load its Yjs state into a throwaway doc. */
function VersionPreview({ state }: { state: Uint8Array }) {
  const [doc] = useState(() => {
    const d = new Y.Doc();
    Y.applyUpdate(d, state);
    return d;
  });
  useEffect(() => () => doc.destroy(), [doc]);
  const editor = useEditor({
    editable: false,
    extensions: [StarterKit.configure({ undoRedo: false }), Collaboration.configure({ document: doc, field: 'content' })],
  });
  return <EditorContent editor={editor} className="prose preview" />;
}

export function VersionPanel({ docId, canEdit, onClose }: { docId: string; canEdit: boolean; onClose: () => void }) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<{ id: string; name: string; state: Uint8Array } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    api<{ versions: Version[] }>(`/documents/${docId}/versions`).then((r) => setVersions(r.versions), (e) => setError(e.message));
  }, [docId]);
  useEffect(refresh, [refresh]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/documents/${docId}/versions`, { method: 'POST', body: { name: name || `Version ${versions.length + 1}` } });
      setName('');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function open(v: Version) {
    try {
      const r = await api<{ version: { id: string; name: string; state: string } }>(`/documents/${docId}/versions/${v.id}`);
      setSelected({ id: r.version.id, name: r.version.name, state: decodeBase64(r.version.state) });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function restore() {
    if (!selected || !confirm(`Restore "${selected.name}"? The current content is saved as a version first.`)) return;
    setBusy(true);
    try {
      await api(`/documents/${docId}/versions/${selected.id}/restore`, { method: 'POST' });
      setSelected(null);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="side-panel" aria-label="Version history">
      <div className="panel-head">
        <h2>Version history</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
      </div>
      {canEdit && (
        <form className="version-form" onSubmit={save}>
          <input placeholder="Name this version" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          <button className="btn" disabled={busy}>Save</button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
      {versions.length === 0 && <p className="muted">No saved versions yet.</p>}
      <ul className="version-list">
        {versions.map((v) => (
          <li key={v.id}>
            <button className={selected?.id === v.id ? 'version active' : 'version'} onClick={() => open(v)}>
              <strong>{v.name}</strong>
              <small>
                {timeAgo(v.createdAt)}
                {v.createdBy ? ` · ${v.createdBy}` : ''}
              </small>
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <div className="modal-backdrop" onMouseDown={() => setSelected(null)}>
          <div className="modal wide" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>{selected.name}</h2>
              <div className="row">
                {canEdit && <button className="btn primary" onClick={restore} disabled={busy}>Restore this version</button>}
                <button className="icon-btn" onClick={() => setSelected(null)} aria-label="Close">✕</button>
              </div>
            </div>
            <VersionPreview key={selected.id} state={selected.state} />
          </div>
        </div>
      )}
    </aside>
  );
}
