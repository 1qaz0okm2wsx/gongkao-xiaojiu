/**
 * components/practice/QuestionNoteInline.tsx — 题目解析下方的「笔记」输入框。
 *
 * - 每道题一块，不带独立标题/列表项；
 * - 输入停止 3 秒或失焦、离开页面（组件卸载）时自动保存；
 * - 保存后主进程同步到桌面 gongkao-xiaojiu 个人数据（试卷 JSON + 笔记集合 JSON）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { registerFlush } from '@renderer/lib/flushRegistry';
import { RichTextNoteEditor } from '@renderer/components/common/RichTextNoteEditor';

export function QuestionNoteInline({
  questionId,
  initialNoteId = null,
  className = ''
}: {
  questionId: string;
  /** 详情接口已知笔记 id 时直接读取，省一次列表查询 */
  initialNoteId?: string | null;
  className?: string;
}): JSX.Element {
  const [value, setValue] = useState('');
  const [savedValue, setSavedValue] = useState('');
  const [noteId, setNoteId] = useState<string | null>(initialNoteId);
  const [title, setTitle] = useState('题目笔记');
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  /** F-3：TipTap 富文本模式（contentJson 存 TipTap JSON；Markdown 模式保存时清空） */
  const [contentJson, setContentJson] = useState<string | null>(null);
  const [richMode, setRichMode] = useState(false);

  const questionIdRef = useRef(questionId);
  const noteIdRef = useRef<string | null>(initialNoteId);
  const titleRef = useRef('题目笔记');
  const valueRef = useRef('');
  const savedRef = useRef('');
  const loadedRef = useRef(false);
  const contentJsonRef = useRef<string | null>(null);
  const richModeRef = useRef(false);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * F19-25：按 questionId 保存最近一次渲染快照（noteId/title/value/savedValue/loaded）。
   * 组件若被原地复用到另一道题，refs 会在新 render 时被覆盖，旧题 cleanup 再读 ref 会拿到新题的
   * noteId/内容；从本 map 取旧题自己的快照才能保证「旧题内容 + 旧题笔记 id」。
   */
  const contextMapRef = useRef(
    new Map<
      string,
      {
        noteId: string | null;
        title: string;
        value: string;
        savedValue: string;
        loaded: boolean;
        contentJson: string | null;
        richMode: boolean;
      }
    >()
  );

  questionIdRef.current = questionId;
  noteIdRef.current = noteId;
  titleRef.current = title;
  valueRef.current = value;
  savedRef.current = savedValue;
  loadedRef.current = loaded;
  contentJsonRef.current = contentJson;
  richModeRef.current = richMode;
  contextMapRef.current.set(questionId, {
    noteId,
    title,
    value,
    savedValue,
    loaded,
    contentJson,
    richMode
  });

  const showStatus = useCallback((text: string): void => {
    setStatus(text);
    if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null;
      setStatus('');
    }, 2500);
  }, []);

  const persist = useCallback(
    (
      text: string,
      targetQuestionId = questionIdRef.current,
      contextOverride?: { noteId: string | null; title: string; contentJson?: string | null; richMode?: boolean }
    ): Promise<void> => {
      const normalized = text;
      chainRef.current = chainRef.current
        .then(async () => {
          // F19-25：目标题的笔记 id/标题优先取该题自己的快照，避免切题后旧题 flush 写进新题笔记
          const snapshot = contextMapRef.current.get(targetQuestionId);
          const currentNoteId =
            contextOverride !== undefined
              ? contextOverride.noteId
              : (snapshot?.noteId ?? noteIdRef.current);
          const rawTitle =
            contextOverride !== undefined
              ? contextOverride.title
              : (snapshot?.title ?? titleRef.current);
          const targetTitle = rawTitle.trim() === '' ? '题目笔记' : rawTitle;
          const targetRichMode =
            contextOverride?.richMode ?? snapshot?.richMode ?? richModeRef.current;
          const targetJson =
            contextOverride?.contentJson !== undefined
              ? contextOverride.contentJson
              : (snapshot?.contentJson ?? contentJsonRef.current);
          // F-3：富文本模式写 TipTap JSON；Markdown 模式传空串让服务端清空 contentJson
          const jsonToSave = targetRichMode ? (targetJson ?? '') : '';
          if (normalized.trim() === '') {
            if (currentNoteId !== null) {
              await invoke('notes:delete', { ids: [currentNoteId] });
            }
            if (snapshot !== undefined) {
              snapshot.noteId = null;
              snapshot.value = '';
              snapshot.savedValue = '';
              snapshot.contentJson = null;
            }
            if (questionIdRef.current === targetQuestionId) {
              noteIdRef.current = null;
              setNoteId(null);
              savedRef.current = '';
              setSavedValue('');
              setContentJson(null);
              setError(null);
            }
            return;
          }
          const res = await invoke('notes:save', {
            id: currentNoteId ?? undefined,
            targetType: 'question',
            targetId: targetQuestionId,
            title: targetTitle,
            contentMarkdown: normalized,
            contentJson: jsonToSave
          });
          const normalizedJson = jsonToSave === '' ? null : jsonToSave;
          if (snapshot !== undefined) {
            snapshot.noteId = res.id;
            snapshot.value = normalized;
            snapshot.savedValue = normalized;
            snapshot.contentJson = normalizedJson;
          }
          if (questionIdRef.current !== targetQuestionId) return;
          noteIdRef.current = res.id;
          setNoteId(res.id);
          savedRef.current = normalized;
          setSavedValue(normalized);
          setContentJson(normalizedJson);
          setError(null);
          const now = new Date();
          showStatus(
            `已自动保存 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
          );
        })
        .catch((e: unknown) => {
          if (questionIdRef.current !== targetQuestionId) return;
          setError(`保存失败：${e instanceof Error ? e.message : String(e)}`);
        });
      return chainRef.current;
    },
    [showStatus]
  );

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    loadedRef.current = false;
    setValue('');
    setSavedValue('');
    setContentJson(null);
    setRichMode(false);
    savedRef.current = '';
    contentJsonRef.current = null;
    richModeRef.current = false;
    setNoteId(initialNoteId);
    noteIdRef.current = initialNoteId;
    setTitle('题目笔记');
    titleRef.current = '题目笔记';
    setError(null);
    void (async () => {
      try {
        let id = initialNoteId;
        let loadedTitle = '题目笔记';
        if (id === null) {
          const list = await invoke('notes:list', {
            page: 1,
            pageSize: 1,
            filters: { targetType: 'question', questionId }
          });
          id = list.items[0]?.id ?? null;
          loadedTitle = list.items[0]?.title ?? '题目笔记';
        }
        let content = '';
        let json: string | null = null;
        if (id !== null) {
          const res = await invoke('notes:get', { id });
          content = res.note.contentMarkdown;
          json = res.note.contentJson;
          loadedTitle = res.note.title || loadedTitle;
        }
        if (cancelled) return;
        setNoteId(id);
        noteIdRef.current = id;
        setTitle(loadedTitle || '题目笔记');
        titleRef.current = loadedTitle || '题目笔记';
        setValue(content);
        setSavedValue(content);
        savedRef.current = content;
        setContentJson(json);
        contentJsonRef.current = json;
        const rich = json !== null && json.trim() !== '';
        setRichMode(rich);
        richModeRef.current = rich;
        setLoaded(true);
        loadedRef.current = true;
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoaded(true);
        loadedRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [questionId, initialNoteId]);

  // 单篇导出 Markdown（F-1：notes:export 原先无渲染层调用）。导出前先把防抖窗口内的修改落库，
  // 保证导出的就是眼前输入的内容。
  const exportNote = useCallback(async (): Promise<void> => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      if (valueRef.current !== savedRef.current) await persist(valueRef.current);
      const id = noteIdRef.current;
      if (id === null) {
        showStatus('还没保存好的笔记');
        return;
      }
      const res = await invoke('notes:export', { id });
      showStatus(res.savedPath === null ? '已取消导出' : `已导出：${res.savedPath}`);
    } catch (e) {
      setError(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setExporting(false);
    }
  }, [exporting, persist, showStatus]);

  // 输入停止 3 秒自动保存
  useEffect(() => {
    if (!loaded) return;
    if (value === savedValue) return;
    const timer = setTimeout(() => {
      void persist(value);
    }, 3000);
    return () => clearTimeout(timer);
  }, [loaded, persist, value, savedValue]);

  // 关闭应用前主进程会调用 flush 桥：把防抖窗口内的最后一段笔记立即落库。
  useEffect(
    () =>
      registerFlush(() => {
        if (!loadedRef.current) return;
        if (valueRef.current === savedRef.current) return;
        return persist(valueRef.current);
      }),
    [persist]
  );

  // 离开本页/切换题目：组件卸载时把未保存内容立即落盘
  useEffect(() => {
    const contextMap = contextMapRef.current;
    return () => {
      // F19-25：读该 questionId 自己的渲染快照（不是可能已被新题覆盖的 refs）
      const snapshot = contextMap.get(questionId);
      contextMap.delete(questionId);
      if (snapshot !== undefined && snapshot.loaded && snapshot.value !== snapshot.savedValue) {
        void persist(snapshot.value, questionId, {
          noteId: snapshot.noteId,
          title: snapshot.title,
          contentJson: snapshot.contentJson,
          richMode: snapshot.richMode
        });
      }
      if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
    };
  }, [persist, questionId]);

  return (
    <div className={className}>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-[#4775FE]" />
          笔记
        </span>
        <span className="flex items-center gap-2 text-[11px] text-slate-400">
          {loaded && (
            <button
              type="button"
              className={`btn-ghost px-1.5 py-0.5 text-[11px] ${richMode ? 'text-blue-600 dark:text-blue-400' : ''}`}
              aria-pressed={richMode}
              title="切换 Markdown / TipTap 富文本编辑（富文本内容存 contentJson）"
              onClick={() => setRichMode((prev) => !prev)}
            >
              {richMode ? '富文本 ✓' : '富文本'}
            </button>
          )}
          {(noteId !== null || value.trim() !== '') && (
            <button
              type="button"
              className="btn-ghost px-1.5 py-0.5 text-[11px]"
              disabled={!loaded || exporting}
              title="把这篇笔记导出为 Markdown 文件"
              onClick={() => void exportNote()}
            >
              {exporting ? '导出中…' : '导出 Markdown'}
            </button>
          )}
          <span>
            {error !== null ? (
              <span className="text-red-500">{error}</span>
            ) : status !== '' ? (
              status
            ) : (
              '3 秒自动保存'
            )}
          </span>
        </span>
      </div>
      {richMode ? (
        <RichTextNoteEditor
          key={`${questionId}:rich:${loaded ? 'loaded' : 'loading'}`}
          initialMarkdown={value}
          initialJson={contentJson}
          ariaLabel="题目笔记富文本"
          minHeightClass="min-h-[88px]"
          onChange={(markdown, json) => {
            setValue(markdown);
            setContentJson(json);
          }}
        />
      ) : (
        <textarea
          className="input min-h-[88px] w-full resize-y text-sm leading-6"
          placeholder={loaded ? '添加笔记：写下做题思路、错因、相关考点…' : '正在加载笔记…'}
          value={value}
          disabled={!loaded}
          onChange={(e) => {
            setValue(e.target.value);
            // 手改 Markdown 后旧富文本结构过期：清空，下次切富文本按当前 Markdown 重建
            if (contentJson !== null) setContentJson(null);
          }}
          onBlur={() => {
            if (loaded && value !== savedValue) void persist(value);
          }}
        />
      )}
    </div>
  );
}
