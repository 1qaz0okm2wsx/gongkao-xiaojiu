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

  const questionIdRef = useRef(questionId);
  const noteIdRef = useRef<string | null>(initialNoteId);
  const titleRef = useRef('题目笔记');
  const valueRef = useRef('');
  const savedRef = useRef('');
  const loadedRef = useRef(false);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  questionIdRef.current = questionId;
  noteIdRef.current = noteId;
  titleRef.current = title;
  valueRef.current = value;
  savedRef.current = savedValue;
  loadedRef.current = loaded;

  const showStatus = useCallback((text: string): void => {
    setStatus(text);
    if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null;
      setStatus('');
    }, 2500);
  }, []);

  const persist = useCallback(
    (text: string, targetQuestionId = questionIdRef.current): Promise<void> => {
      const targetTitle = titleRef.current.trim() === '' ? '题目笔记' : titleRef.current;
      const normalized = text;
      chainRef.current = chainRef.current
        .then(async () => {
          const currentNoteId = noteIdRef.current;
          if (normalized.trim() === '') {
            if (currentNoteId !== null) {
              await invoke('notes:delete', { ids: [currentNoteId] });
            }
            if (questionIdRef.current === targetQuestionId) {
              noteIdRef.current = null;
              setNoteId(null);
              savedRef.current = '';
              setSavedValue('');
              setError(null);
            }
            return;
          }
          const res = await invoke('notes:save', {
            id: currentNoteId ?? undefined,
            targetType: 'question',
            targetId: targetQuestionId,
            title: targetTitle,
            contentMarkdown: normalized
          });
          if (questionIdRef.current !== targetQuestionId) return;
          noteIdRef.current = res.id;
          setNoteId(res.id);
          savedRef.current = normalized;
          setSavedValue(normalized);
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
    savedRef.current = '';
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
        if (id !== null) {
          const res = await invoke('notes:get', { id });
          content = res.note.contentMarkdown;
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
    return () => {
      if (loadedRef.current && valueRef.current !== savedRef.current) {
        // 使用 effect 闭包里的旧 questionId，而不是 render 时已更新的 ref：
        // 防止切题瞬间把上一题内容写到下一题。
        void persist(valueRef.current, questionId);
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
        <span className="text-[11px] text-slate-400">
          {error !== null ? <span className="text-red-500">{error}</span> : status !== '' ? status : '3 秒自动保存'}
        </span>
      </div>
      <textarea
        className="input min-h-[88px] w-full resize-y text-sm leading-6"
        placeholder={loaded ? '添加笔记：写下做题思路、错因、相关考点…' : '正在加载笔记…'}
        value={value}
        disabled={!loaded}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (loaded && value !== savedValue) void persist(value);
        }}
      />
    </div>
  );
}
