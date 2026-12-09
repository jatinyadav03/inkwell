import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { Placeholder } from '@tiptap/extensions';
import { api, ApiError, type DocumentDetail, type User } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useCollab, type CollabSession } from '../lib/useCollab';
import { colorFor } from '../lib/colors';
import { Toolbar } from '../components/Toolbar';
import { Presence, StatusPill } from '../components/Presence';
import { ShareDialog } from '../components/ShareDialog';
import { VersionPanel } from '../components/VersionPanel';
import { Header } from './Header';

export function EditorPage() {
  const { id = '' } = useParams();
  const { user } = useAuth();
  const [meta, setMeta] = useState<DocumentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadMeta = useCallback(() => {
    api<{ document: DocumentDetail }>(`/documents/${id}`).then(
      (r) => setMeta(r.document),
      (e: ApiError) => setLoadError(e.status === 404 ? "This document doesn't exist or you don't have access." : e.message),
    );
  }, [id]);
  useEffect(loadMeta, [loadMeta]);

  if (loadError) return <Gone message={loadError} />;
  if (!meta || !user) return <p className="muted center">Loading…</p>;
  return <EditorWithSession key={id} meta={meta} user={user} onRoleChanged={loadMeta} />;
}

function Gone({ message }: { message: string }) {
  return (
    <>
      <Header />
      <main className="center-message">
        <p>{message}</p>
        <Link to="/" className="btn">Back to documents</Link>
      </main>
    </>
  );
}

function EditorWithSession({ meta, user, onRoleChanged }: { meta: DocumentDetail; user: User; onRoleChanged: () => void }) {
  const session = useCollab(meta.id, user, onRoleChanged);
  if (!session) return null;
  if (session.fatal) return <Gone message={session.fatal} />;
  return <DocumentEditor meta={meta} user={user} session={session} />;
}

function DocumentEditor({ meta, user, session }: { meta: DocumentDetail; user: User; session: CollabSession }) {
  const { doc, provider } = session;
  const editable = meta.role !== 'viewer';
  const [showShare, setShowShare] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const title = useSharedTitle(session, meta.title);

  const editor = useEditor(
    {
      editable,
      extensions: [
        // The collaboration extension brings its own undo manager that only undoes YOUR
        // changes, not other people's, so the default one is turned off.
        StarterKit.configure({ undoRedo: false }),
        Placeholder.configure({ placeholder: editable ? 'Start writing…' : 'This document is empty.' }),
        Collaboration.configure({ document: doc, field: 'content' }),
        CollaborationCaret.configure({
          provider,
          // Same fields useCollab sets, so this doesn't wipe the id used for presence.
          user: { id: user.id, name: user.name, color: colorFor(user.id) },
        }),
      ],
      editorProps: { attributes: { class: 'prose', 'aria-label': 'Document content' } },
    },
    [doc, provider],
  );

  useEffect(() => {
    editor?.setEditable(editable);
  }, [editor, editable]);

  return (
    <div className="editor-layout">
      <Header>
        <input
          className="title-input"
          value={title.value}
          onChange={(e) => title.set(e.target.value)}
          disabled={!editable}
          aria-label="Document title"
          placeholder="Untitled"
          maxLength={200}
        />
        <StatusPill status={session.status} synced={session.synced} />
        {!editable && <span className="badge">View only</span>}
        <span className="spacer" />
        <Presence peers={session.peers} selfId={user.id} />
        <button className="btn" onClick={() => setShowHistory((s) => !s)} aria-pressed={showHistory}>History</button>
        <button className="btn primary" onClick={() => setShowShare(true)}>Share</button>
      </Header>
      {editable && editor && <Toolbar editor={editor} />}
      <div className="editor-body">
        <div className="page">{session.ready && <EditorContent editor={editor} />}</div>
        {showHistory && <VersionPanel docId={meta.id} canEdit={editable} onClose={() => setShowHistory(false)} />}
      </div>
      {showShare && <ShareDialog docId={meta.id} canManage={meta.role === 'owner'} onClose={() => setShowShare(false)} />}
    </div>
  );
}

/** The title lives in a shared Y.Map, so renames appear live for everyone. */
function useSharedTitle(session: CollabSession, initial: string) {
  const map = session.doc.getMap<string>('meta');
  const [value, setValue] = useState(() => map.get('title') ?? initial);
  useEffect(() => {
    const sync = () => setValue(map.get('title') ?? initial);
    map.observe(sync);
    sync();
    return () => map.unobserve(sync);
  }, [map, initial]);
  useEffect(() => {
    document.title = `${value || 'Untitled'} · Inkwell`;
  }, [value]);
  return { value, set: (v: string) => map.set('title', v) };
}
