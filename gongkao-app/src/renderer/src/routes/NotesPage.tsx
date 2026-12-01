/**
 * routes/NotesPage.tsx — 笔记列表 + 编辑器（提示词 8）。
 * Markdown / 富文本（TipTap）双模式；FTS 全文搜索；导出为 Markdown 文件。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { confirmDialog } from '@renderer/components/common/confirm';
import { QuestionPreviewDialog } from '@renderer/components/common/QuestionPreviewDialog';
import { ReportTabs } from '@renderer/components/report/ReportTabs';
import type { Note, NoteSummary, NoteTargetType } from '@shared/types';
import { Download, Eye, FilePlus2, Pencil, Search, Trash2 } from 'lucide-react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { marked } from 'marked';
import TurndownService from 'turndown';

type EditorTab = 'markdown' | 'rich';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

function NoteRichEditor({
  html,
  onChange
}: {
  html: string;
  onChange: (markdown: string, json: string) => void;
}): JSX.Element {
  const turndownRef = useRef(turndown);
  const editor = useEditor({
    extensions: [StarterKit],
    content: html,
    onUpdate: ({ editor: ed }) => {
      const htmlOut = ed.getHTML();
      const json = JSON.stringify(ed.getJSON());
      onChange(turndownRef.current.turndown(htmlOut), json);
    }
  });
  return (
    <div className="min-h-[220px] rounded border border-slate-200 p-3 dark:border-slate-600">
      <EditorContent editor={editor} />
    </div>
  );
}

export function NotesPage(): JSX.Element {
  const [items, setItems] = useState<NoteSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [keyword, setKeyword] = useState('');
  const [targetType, setTargetType] = useState<NoteTargetType | ''>('');
  const [current, setCurrent] = useState<Note | null>(null);
  const [tab, setTab] = useState<EditorTab>('markdown');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [contentJson, setContentJson] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [previewQuestionId, setPreviewQuestionId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [saving, setSaving] = useState(false);
  const loadSeqRef = useRef(0);
  /** 编辑器代次：打开/新建/删除笔记后，旧的保存响应不能改写当前编辑器 */
  const editorEpochRef = useRef(0);

  const load = useCallback(
    async (targetPage: number): Promise<void> => {
      const seq = ++loadSeqRef.current;
      try {
        setError(null);
        const res = await invoke('notes:list', {
          page: targetPage,
          pageSize: 20,
          filters: {
            targetType: targetType === '' ? undefined : targetType,
            keyword: keyword === '' ? undefined : keyword
          }
        });
        if (seq !== loadSeqRef.current) return;
        setItems(res.items);
        setTotal(res.total);
        setPage(targetPage);
      } catch (e) {
        if (seq === loadSeqRef.current) setError(e instanceof Error ? e.message : String(e));
      }
    },
    [keyword, targetType]
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  const openNote = async (id: string): Promise<void> => {
    const epoch = ++editorEpochRef.current;
    try {
      const res = await invoke('notes:get', { id });
      // 用户可能又点了另一篇：慢响应不能覆盖后打开的内容
      if (epoch !== editorEpochRef.current) return;
      setCurrent(res.note);
      setTitle(res.note.title);
      setContent(res.note.contentMarkdown);
      setContentJson(res.note.contentJson);
      setTab('markdown');
    } catch (e) {
      if (epoch !== editorEpochRef.current) return;
      setError(`笔记已不存在（可能被清理）：${e instanceof Error ? e.message : String(e)}`);
      await load(page).catch(() => undefined);
    }
  };

  const newNote = (): void => {
    editorEpochRef.current += 1;
    setCurrent(null);
    setTitle('');
    setContent('');
    setContentJson(null);
    setTab('markdown');
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    // 保存期间允许用户切换笔记，但响应回来时代次已变，绝不能用旧载荷改写新编辑器
    // （旧实现 setCurrent(prev => ...) 会把 A 的 id 与 B 的目标字段合成，后续保存把 A 改挂到 B）。
    const epoch = editorEpochRef.current;
    const savedNoteId = current?.id ?? null;
    const targetType = current?.targetType ?? 'free';
    const targetId = current?.targetId ?? undefined;
    const createdAt = current?.createdAt;
    try {
      const res = await invoke('notes:save', {
        id: savedNoteId ?? undefined,
        targetType,
        targetId,
        title,
        contentMarkdown: content,
        contentJson: contentJson ?? undefined
      });
      if (epoch !== editorEpochRef.current) {
        setMessage('已保存（当前已切换到其他笔记）');
        return;
      }
      // 新建笔记第一次保存后必须回填 id：否则 current 永远是 null，
      // 再点保存会不断插入新笔记（每次都是「新建」）。
      const now = Date.now();
      setCurrent({
        id: res.id,
        targetType,
        targetId: targetId ?? null,
        title,
        contentMarkdown: content,
        contentJson: contentJson ?? null,
        createdAt: createdAt ?? now,
        updatedAt: now
      });
      setMessage('已保存 ✓');
      await load(page);
    } catch (e) {
      if (epoch === editorEpochRef.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string): Promise<void> => {
    // 笔记删除无回收站，误删不可恢复，加确认
    if (
      !(await confirmDialog({
        title: '确认删除',
        message: '删除该笔记？（不可恢复）',
        confirmText: '删除',
        danger: true
      }))
    ) {
      return;
    }
    try {
      await invoke('notes:delete', { ids: [id] });
      if (current?.id === id) newNote();
      await load(page);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const exportNote = async (id: string): Promise<void> => {
    try {
      const res = await invoke('notes:export', { id });
      if (res.savedPath !== null) {
        setError(null);
        setMessage(`已导出到 ${res.savedPath}`);
      } else {
        setMessage('已取消导出');
      }
    } catch (err) {
      setError(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const exportAllNotes = async (): Promise<void> => {
    try {
      const res = await invoke('notes:exportAll', {});
      if (res.savedPath !== null) {
        setError(null);
        setMessage(`已导出 ${res.count} 篇笔记`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / 20));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 学习报告一级页签：笔记属于「用户报告」体系，不再占用左侧主导航 */}
      <div className="shrink-0 bg-white px-4 pt-3 dark:bg-slate-800">
        <ReportTabs active="notes" />
      </div>
      <div className="flex min-h-0 flex-1">
      {/* 列表 */}
      <div className="flex w-80 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800">
        <div className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-700">
          <div className="relative">
            <Search size={14} className="absolute left-2 top-2.5 text-slate-400" />
            <input
              className="input w-full pl-7"
              placeholder="全文搜索（FTS5）"
              maxLength={200}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-1 text-xs">
            <select
              className="input flex-1 py-1"
              value={targetType}
              onChange={(e) => setTargetType(e.target.value as NoteTargetType | '')}
            >
              <option value="">全部类型</option>
              <option value="question">题目笔记</option>
              <option value="module">模块笔记</option>
              <option value="essay_material">申论材料</option>
              <option value="free">自由笔记</option>
            </select>
            <button
              type="button"
              className="btn-ghost py-1 text-xs"
              title="全部笔记打包为 zip（每篇一个 Markdown）"
              onClick={() => void exportAllNotes()}
            >
              <Download size={13} /> 导出全部
            </button>
            <button type="button" className="btn-primary py-1 text-xs" onClick={newNote}>
              <FilePlus2 size={13} /> 新建
            </button>
          </div>
          <div className="text-xs text-slate-400">
            共 {total} 条 · 第 {page}/{totalPages} 页{message !== null ? ` · ${message}` : ''}
          </div>
        </div>
        <ul className="min-h-0 flex-1 divide-y divide-slate-100 overflow-auto dark:divide-slate-700">
          {items.map((n) => (
            <li key={n.id} className="group flex items-center gap-1 px-3 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-700">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => void openNote(n.id)}>
                <div className="truncate text-sm font-medium">{n.title || n.excerpt || '（无标题）'}</div>
                <div className="truncate text-xs text-slate-400">
                  {n.excerpt} · {new Date(n.updatedAt).toLocaleDateString('zh-CN')}
                </div>
              </button>
              <button
                type="button"
                className="btn-ghost px-1 py-0.5 opacity-0 group-hover:opacity-100"
                title="导出 Markdown"
                onClick={() => void exportNote(n.id)}
              >
                <Download size={13} />
              </button>
              <button
                type="button"
                className="btn-ghost px-1 py-0.5 text-red-500 opacity-0 group-hover:opacity-100"
                title="删除"
                onClick={() => void remove(n.id)}
              >
                <Trash2 size={13} />
              </button>
            </li>
          ))}
          {items.length === 0 && <li className="p-6 text-center text-xs text-slate-400">没有笔记</li>}
        </ul>
        <div className="flex justify-between border-t border-slate-200 px-3 py-2 text-xs dark:border-slate-700">
          <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => void load(page - 1)}>
            上一页
          </button>
          <button type="button" className="btn-ghost" disabled={page >= totalPages} onClick={() => void load(page + 1)}>
            下一页
          </button>
        </div>
      </div>

      {/* 编辑区 */}
      <div className="flex min-w-0 flex-1 flex-col p-4">
        {error !== null && <div className="mb-2 text-sm text-red-600">{error}</div>}
        <input
          className="input mb-3 w-full"
          placeholder="笔记标题"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <div className="mb-2 flex gap-2 text-xs">
          <button
            type="button"
            className={`chip ${tab === 'markdown' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setTab('markdown')}
          >
            <Pencil size={12} className="mr-1" /> Markdown
          </button>
          <button
            type="button"
            className={`chip ${tab === 'rich' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setTab('rich')}
          >
            <Eye size={12} className="mr-1" /> 富文本（TipTap）
          </button>
          <div className="ml-auto flex gap-2">
            <button
              type="button"
              className="btn-outline py-1 text-xs"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          {tab === 'markdown' ? (
            <textarea
              className="input h-full min-h-[300px] w-full font-mono"
              placeholder="Markdown 笔记…"
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                // 手改 Markdown 后旧 TipTap JSON 已不对应，保存前清掉避免双份内容不一致
                setContentJson(null);
              }}
            />
          ) : (
            <div className="h-full overflow-auto">
              <NoteRichEditor
                key={current?.id ?? 'new'}
                html={marked.parse(content, { async: false }) as string}
                onChange={(md, json) => {
                  setContent(md);
                  setContentJson(json);
                }}
              />
            </div>
          )}
        </div>

        {content.trim() !== '' && tab === 'rich' && (
          <div className="mt-3 rounded border border-slate-200 p-3 text-sm dark:border-slate-600">
            <div className="mb-1 text-xs text-slate-400">Markdown 预览（TipTap 输入规则自动转换；支持 [[question:题目id]] 链接）</div>
            <MarkdownView content={content} onQuestionLink={setPreviewQuestionId} />
          </div>
        )}
      </div>
      </div>

      {previewQuestionId !== null && (
        <QuestionPreviewDialog questionId={previewQuestionId} onClose={() => setPreviewQuestionId(null)} />
      )}
    </div>
  );
}
