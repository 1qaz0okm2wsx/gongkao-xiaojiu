/**
 * components/common/RichTextNoteEditor.tsx — F-3：TipTap 富文本笔记编辑器（StarterKit）。
 *
 * 双模式笔记的「富文本」一侧：内容以 contentJson（TipTap JSON）为准，
 * 每次 update 同步导出 contentMarkdown（tiptapDocToMarkdown）交给上层保存/搜索/导出。
 * 初始化优先用 contentJson；没有（旧纯 Markdown 笔记首次切到富文本）时由 contentMarkdown 转换。
 */
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  Code2,
  Heading2,
  Italic,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Undo2
} from 'lucide-react';
import { useRef } from 'react';
import {
  markdownToTipTapDoc,
  parseTipTapDoc,
  tiptapDocToMarkdown,
  type TipTapDoc
} from '@renderer/lib/richText';

function ToolbarButton({
  editor,
  label,
  active,
  disabled,
  onClick,
  children
}: {
  editor: Editor;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: JSX.Element;
}): JSX.Element {
  void editor;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active === true}
      disabled={disabled === true}
      className={`rounded px-1.5 py-1 text-xs ${
        active === true
          ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300'
          : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700'
      } disabled:opacity-40`}
      // 防止点击工具栏时编辑器失焦（否则 chain().focus() 后选区丢失）
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function RichTextNoteEditor({
  initialMarkdown,
  initialJson,
  onChange,
  ariaLabel = '富文本笔记',
  minHeightClass = 'min-h-[220px]'
}: {
  initialMarkdown: string;
  initialJson: string | null;
  onChange: (markdown: string, contentJson: string) => void;
  ariaLabel?: string;
  minHeightClass?: string;
}): JSX.Element {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const initialDocRef = useRef<TipTapDoc>(
    parseTipTapDoc(initialJson) ?? markdownToTipTapDoc(initialMarkdown)
  );

  const editor = useEditor({
    extensions: [StarterKit],
    content: initialDocRef.current,
    editorProps: {
      attributes: {
        class: `tiptap ${minHeightClass} overflow-y-auto rounded border border-slate-200 p-2 text-sm dark:border-slate-600`,
        'aria-label': ariaLabel,
        role: 'textbox',
        'aria-multiline': 'true'
      }
    },
    onUpdate: ({ editor: current }) => {
      const doc = current.getJSON() as unknown as TipTapDoc;
      onChangeRef.current(tiptapDocToMarkdown(doc), JSON.stringify(doc));
    }
  });

  if (editor === null) {
    return (
      <div className="min-h-[220px] rounded border border-slate-200 p-3 text-xs text-slate-400 dark:border-slate-600">
        正在初始化富文本编辑器…
      </div>
    );
  }

  return (
    <div>
      <div
        role="toolbar"
        aria-label="富文本工具栏"
        className="mb-1 flex flex-wrap items-center gap-1 rounded border border-slate-200 p-1 dark:border-slate-600"
      >
        <ToolbarButton
          editor={editor}
          label="加粗"
          active={editor.isActive('bold')}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Bold size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="斜体"
          active={editor.isActive('italic')}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Italic size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="标题"
          active={editor.isActive('heading', { level: 2 })}
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          <Heading2 size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="无序列表"
          active={editor.isActive('bulletList')}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          <List size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="有序列表"
          active={editor.isActive('orderedList')}
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
        >
          <ListOrdered size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="引用"
          active={editor.isActive('blockquote')}
          onClick={() => editor.chain().focus().toggleBlockquote().run()}
        >
          <Quote size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="代码块"
          active={editor.isActive('codeBlock')}
          onClick={() => editor.chain().focus().toggleCodeBlock().run()}
        >
          <Code2 size={13} />
        </ToolbarButton>
        <span className="mx-1 h-4 w-px bg-slate-200 dark:bg-slate-600" />
        <ToolbarButton
          editor={editor}
          label="撤销"
          disabled={!editor.can().chain().focus().undo().run()}
          onClick={() => editor.chain().focus().undo().run()}
        >
          <Undo2 size={13} />
        </ToolbarButton>
        <ToolbarButton
          editor={editor}
          label="重做"
          disabled={!editor.can().chain().focus().redo().run()}
          onClick={() => editor.chain().focus().redo().run()}
        >
          <Redo2 size={13} />
        </ToolbarButton>
      </div>
      <EditorContent editor={editor} />
    </div>
  );
}
