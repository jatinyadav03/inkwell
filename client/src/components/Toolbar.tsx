import { useEditorState, type Editor } from '@tiptap/react';

interface Item {
  label: string;
  title: string;
  active?: (e: Editor) => boolean;
  run: (e: Editor) => void;
}

const ITEMS: (Item | 'sep')[] = [
  { label: 'B', title: 'Bold (⌘B)', active: (e) => e.isActive('bold'), run: (e) => e.chain().focus().toggleBold().run() },
  { label: 'I', title: 'Italic (⌘I)', active: (e) => e.isActive('italic'), run: (e) => e.chain().focus().toggleItalic().run() },
  { label: 'S', title: 'Strikethrough', active: (e) => e.isActive('strike'), run: (e) => e.chain().focus().toggleStrike().run() },
  { label: '</>', title: 'Inline code', active: (e) => e.isActive('code'), run: (e) => e.chain().focus().toggleCode().run() },
  'sep',
  { label: 'H1', title: 'Heading 1', active: (e) => e.isActive('heading', { level: 1 }), run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run() },
  { label: 'H2', title: 'Heading 2', active: (e) => e.isActive('heading', { level: 2 }), run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run() },
  { label: 'H3', title: 'Heading 3', active: (e) => e.isActive('heading', { level: 3 }), run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run() },
  'sep',
  { label: '•', title: 'Bullet list', active: (e) => e.isActive('bulletList'), run: (e) => e.chain().focus().toggleBulletList().run() },
  { label: '1.', title: 'Numbered list', active: (e) => e.isActive('orderedList'), run: (e) => e.chain().focus().toggleOrderedList().run() },
  { label: '❝', title: 'Quote', active: (e) => e.isActive('blockquote'), run: (e) => e.chain().focus().toggleBlockquote().run() },
  { label: '{ }', title: 'Code block', active: (e) => e.isActive('codeBlock'), run: (e) => e.chain().focus().toggleCodeBlock().run() },
  { label: '—', title: 'Divider', run: (e) => e.chain().focus().setHorizontalRule().run() },
  'sep',
  { label: '↶', title: 'Undo your last change (⌘Z)', run: (e) => e.chain().focus().undo().run() },
  { label: '↷', title: 'Redo (⌘⇧Z)', run: (e) => e.chain().focus().redo().run() },
];

export function Toolbar({ editor }: { editor: Editor }) {
  // Re-render only when the active marks/nodes at the cursor change.
  const active = useEditorState({
    editor,
    selector: ({ editor: e }) => ITEMS.map((it) => (it !== 'sep' && it.active ? it.active(e) : false)),
  });

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      {ITEMS.map((it, i) =>
        it === 'sep' ? (
          <span key={i} className="toolbar-sep" />
        ) : (
          <button
            key={i}
            type="button"
            title={it.title}
            aria-label={it.title}
            aria-pressed={active[i] ?? false}
            className={active[i] ? 'tb-btn active' : 'tb-btn'}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => it.run(editor)}
          >
            {it.label}
          </button>
        ),
      )}
    </div>
  );
}
