/**
 * components/practice/DraftPad.tsx — 浮层草稿纸（提示词 4）。
 * Canvas 笔迹 + 橡皮擦 + 多色笔 + 撤销/重做，按 session 保存为 JSON 点集（app_kv: draft:{sessionId}）。
 * 坐标归一化到 0–1，窗口大小变化时等比还原。
 *
 * 关键修复（2026-11-27）：
 * - 「清空」后原来不会保存（保存 effect 在 strokes.length === 0 时直接 return），
 *   重新打开又会加载旧笔迹；现在首次加载完成后，空笔迹也会落盘；
 * - 关闭浮层时原来会清掉 3 秒防抖定时器，最后几笔丢失；现在关闭/卸载前强制 flush；
 * - 增加撤销/重做与 4 种颜色。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { registerFlush } from '@renderer/lib/flushRegistry';
import { Eraser, Pen, Redo2, Trash2, Undo2, X } from 'lucide-react';

interface Stroke {
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
}

const PEN_COLORS = ['#334155', '#dc2626', '#2563eb', '#059669'] as const;

const SAVE_DEBOUNCE_MS = 800;

function isStroke(value: unknown): value is Stroke {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Partial<Stroke>;
  return (
    typeof s.color === 'string' &&
    typeof s.width === 'number' &&
    Array.isArray(s.points) &&
    s.points.every(
      (p) =>
        typeof p === 'object' &&
        p !== null &&
        typeof (p as { x?: unknown }).x === 'number' &&
        typeof (p as { y?: unknown }).y === 'number'
    )
  );
}

type SaveOutcome = { ok: true } | { ok: false; error: unknown };

export function DraftPad({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [mode, setMode] = useState<'pen' | 'eraser'>('pen');
  const [penColor, setPenColor] = useState<string>(PEN_COLORS[0]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // 撤销 / 重做栈（保存完整笔迹快照，草稿纸规模很小，简单可靠）
  const [past, setPast] = useState<Stroke[][]>([]);
  const [future, setFuture] = useState<Stroke[][]>([]);
  const drawing = useRef(false);
  const currentStroke = useRef<Stroke | null>(null);
  // 手势开始前的快照：一次拖动/擦除只入栈一次
  const gestureSnapshot = useRef<Stroke[] | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const loadedRef = useRef(false);
  const loadFailedRef = useRef(false);
  const savedValueRef = useRef<string>('');
  // 会话代次：切换 sessionId 后，旧会话的加载/保存响应必须被丢弃，不能写进新会话。
  const epochRef = useRef(0);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  /** 当前已加载笔迹所属会话：切会话时先把旧笔迹落回旧会话 */
  const activeSessionRef = useRef<string | null>(null);
  const saveInFlightRef = useRef(false);
  const pendingSaveRef = useRef<{ value: string; epoch: number; sessionId: string } | null>(null);
  const pendingResolversRef = useRef<Array<(outcome: SaveOutcome) => void>>([]);
  const retryTimerRef = useRef<number | null>(null);
  strokesRef.current = strokes;
  loadedRef.current = loaded;

  const redraw = useCallback((): void => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const stroke of strokes) {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.width * (canvas.width / 800);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < stroke.points.length; i += 1) {
        const p = stroke.points[i];
        if (p === undefined) continue;
        const x = p.x * canvas.width;
        const y = p.y * canvas.height;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }, [strokes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const resize = (): void => {
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.floor(rect.width));
      canvas.height = Math.max(1, Math.floor(rect.height));
      redraw();
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [redraw]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  /**
   * 保存一笔笔迹。
   * - 成功后才推进 savedValueRef：旧实现在 invoke 前就更新，保存失败后同一内容
   *   永远不会再触发保存（用户以为已保存，关掉应用就丢了）；
   * - 失败 2 秒后自动重试；
   * - 保存中又有新笔迹时排队最新一份，旧响应不会覆盖新内容；
   * - 所有回调都校验会话代次，切会话不会把旧笔迹写到新会话。
   */
  const performSave = useCallback(
    (value: string, epoch: number, targetSessionId: string): Promise<SaveOutcome> => {
      if (epoch !== epochRef.current || targetSessionId !== sessionIdRef.current) {
        return Promise.resolve({ ok: true });
      }
      if (!loadedRef.current || loadFailedRef.current) return Promise.resolve({ ok: true });
      if (value === savedValueRef.current) return Promise.resolve({ ok: true });
      if (saveInFlightRef.current) {
        // 保存进行中：只保留最新一份，flush 必须等它真正落盘后才 resolve。
        pendingSaveRef.current = { value, epoch, sessionId: targetSessionId };
        return new Promise<SaveOutcome>((resolve) => {
          pendingResolversRef.current.push(resolve);
        });
      }
      saveInFlightRef.current = true;
      let queued: Promise<SaveOutcome> | null = null;
      const run = (async (): Promise<SaveOutcome> => {
        try {
          await invoke('draft:set', { sessionId: targetSessionId, value });
          if (epoch === epochRef.current && targetSessionId === sessionIdRef.current) {
            savedValueRef.current = value;
            setSaveError(null);
          }
          return { ok: true };
        } catch (error) {
          if (epoch === epochRef.current && targetSessionId === sessionIdRef.current) {
            setSaveError(
              `草稿纸保存失败（会自动重试）：${error instanceof Error ? error.message : String(error)}`
            );
            if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              void performSave(JSON.stringify(strokesRef.current), epoch, targetSessionId);
            }, 2000);
          }
          return { ok: false, error };
        } finally {
          saveInFlightRef.current = false;
          const pending = pendingSaveRef.current;
          const resolvers = pendingResolversRef.current;
          pendingSaveRef.current = null;
          pendingResolversRef.current = [];
          if (
            pending !== null &&
            pending.epoch === epochRef.current &&
            pending.sessionId === sessionIdRef.current
          ) {
            // 排队内容必须继续串行保存；所有等它的 flush/调用方在它完成后统一结算。
            queued = performSave(pending.value, pending.epoch, pending.sessionId);
            void queued.then((result) => resolvers.forEach((resolve) => resolve(result)));
          } else {
            resolvers.forEach((resolve) => resolve({ ok: true }));
          }
        }
      })();
      return run.then(async (result) => (queued === null ? result : await queued));
    },
    []
  );

  const performSaveRef = useRef(performSave);
  performSaveRef.current = performSave;

  /** 立即保存当前笔迹（关闭 / 卸载时也走这里，避免防抖窗口内丢最后几笔） */
  const flushSave = useCallback(async (): Promise<void> => {
    // 读取失败时禁止写入：否则加载失败的空白笔迹会覆盖服务端已有草稿
    if (!loadedRef.current || loadFailedRef.current) return;
    const value = JSON.stringify(strokesRef.current);
    if (value === savedValueRef.current) return;
    const outcome = await performSaveRef.current(
      value,
      epochRef.current,
      sessionIdRef.current
    );
    if (!outcome.ok) {
      throw outcome.error instanceof Error
        ? outcome.error
        : new Error('草稿纸保存失败，关闭前未能写入最后一笔');
    }
  }, []);

  useEffect(
    () =>
      registerFlush(() => flushSave()),
    [flushSave]
  );

  // 防抖保存：首次加载完成后才写；空笔迹（用户清空）也要落盘
  useEffect(() => {
    if (!loaded || loadFailedRef.current) return;
    const value = JSON.stringify(strokes);
    if (value === savedValueRef.current) return;
    const epoch = epochRef.current;
    const timer = setTimeout(() => {
      void performSave(value, epoch, sessionId);
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [strokes, loaded, sessionId, performSave]);

  // 卸载时强制保存（StrictMode 首次卸载发生在 loaded 之前，会安全跳过）
  useEffect(
    () => () => {
      // 卸载后无法再把错误展示给用户；至少不能留下 unhandled rejection。
      void flushSave().catch((error: unknown) => {
        console.warn('[draft] 卸载前保存草稿纸失败:', error);
      });
    },
    [flushSave]
  );

  // 加载历史笔迹：切会话先重置全部本地状态，加载完成前画布不可绘制。
  useEffect(() => {
    const epoch = epochRef.current + 1;
    epochRef.current = epoch;
    // 同一组件内切会话：先把旧会话防抖窗口内的笔迹落回**旧会话**，再重置。
    const previousSession = activeSessionRef.current;
    if (
      previousSession !== null &&
      previousSession !== sessionId &&
      loadedRef.current &&
      !loadFailedRef.current
    ) {
      const oldValue = JSON.stringify(strokesRef.current);
      if (oldValue !== savedValueRef.current) {
        void invoke('draft:set', { sessionId: previousSession, value: oldValue }).catch(
          () => undefined
        );
      }
    }
    activeSessionRef.current = sessionId;
    setStrokes([]);
    setPast([]);
    setFuture([]);
    setLoaded(false);
    setLoadError(null);
    setSaveError(null);
    loadedRef.current = false;
    loadFailedRef.current = false;
    savedValueRef.current = '';
    pendingSaveRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

    const load = async (): Promise<void> => {
      try {
        const res = await invoke('draft:get', { sessionId });
        if (epoch !== epochRef.current) return;
        let parsed: Stroke[] = [];
        if (res.value !== null) {
          const raw: unknown = JSON.parse(res.value);
          if (Array.isArray(raw)) parsed = raw.filter(isStroke);
        }
        setStrokes(parsed);
        savedValueRef.current = JSON.stringify(parsed);
      } catch (error) {
        // 读取失败 ≠ 没有历史笔迹：如果随后自动保存空笔迹，会覆盖服务端已有草稿
        if (epoch !== epochRef.current) return;
        loadFailedRef.current = true;
        setLoadError(
          `读取草稿纸失败，本次不自动保存（避免覆盖已有笔迹）：${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        if (epoch === epochRef.current) setLoaded(true);
      }
    };
    void load();
    return () => {
      // 卸载后旧请求不再写状态
      if (epochRef.current === epoch) epochRef.current += 1;
    };
  }, [sessionId]);

  const commit = (next: Stroke[], before: Stroke[]): void => {
    setPast((p) => [...p, before]);
    setFuture([]);
    setStrokes(next);
  };

  const undo = (): void => {
    const prev = past[past.length - 1];
    if (prev === undefined) return;
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [strokes, ...f]);
    setStrokes(prev);
  };

  const redo = (): void => {
    const next = future[0];
    if (next === undefined) return;
    setFuture((f) => f.slice(1));
    setPast((p) => [...p, strokes]);
    setStrokes(next);
  };

  const clearAll = (): void => {
    if (strokes.length === 0) return;
    commit([], strokes);
  };

  // F19-24：键盘监听只在挂载时绑定一次 —— 通过 ref 调用最新的 undo/redo，
  // 不再由于每次渲染重挂监听器（旧实现 useEffect 无依赖数组）。
  const undoRef = useRef(undo);
  const redoRef = useRef(redo);
  undoRef.current = undo;
  redoRef.current = redo;

  // Ctrl+Z / Ctrl+Y（或 Ctrl+Shift+Z）撤销重做
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoRef.current();
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault();
        redoRef.current();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const toNorm = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    // 历史笔迹加载完成前禁止绘制：否则加载响应会把刚画的笔迹清空，或把空白笔迹写回服务端
    if (!loadedRef.current || loadFailedRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = toNorm(e);
    drawing.current = true;
    gestureSnapshot.current = strokesRef.current;
    currentStroke.current =
      mode === 'pen'
        ? { color: penColor, width: 2.2, points: [p] }
        : { color: 'eraser', width: 24, points: [p] };
    if (mode === 'eraser') {
      eraseAt(p);
    }
  };

  const eraseAt = (p: { x: number; y: number }): void => {
    const threshold = 0.04;
    setStrokes((prev) =>
      prev.filter(
        (s) => !s.points.some((pt) => Math.hypot(pt.x - p.x, (pt.y - p.y) * 0.6) < threshold)
      )
    );
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!drawing.current || currentStroke.current === null) return;
    const p = toNorm(e);
    if (mode === 'eraser') {
      eraseAt(p);
      return;
    }
    const stroke = currentStroke.current;
    stroke.points.push(p);
    // 实时绘制当前段
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas !== null && canvas !== undefined && ctx !== null && ctx !== undefined && stroke.points.length >= 2) {
      const prev = stroke.points[stroke.points.length - 2];
      if (prev !== undefined) {
        ctx.strokeStyle = stroke.color;
        ctx.lineWidth = stroke.width * (canvas.width / 800);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(prev.x * canvas.width, prev.y * canvas.height);
        ctx.lineTo(p.x * canvas.width, p.y * canvas.height);
        ctx.stroke();
      }
    }
  };

  const onPointerUp = (): void => {
    if (!drawing.current) return;
    drawing.current = false;
    const before = gestureSnapshot.current ?? strokesRef.current;
    if (mode === 'pen' && currentStroke.current !== null && currentStroke.current.points.length > 0) {
      const finished = currentStroke.current;
      commit([...strokesRef.current, finished], before);
    } else if (mode === 'eraser' && strokesRef.current.length !== before.length) {
      // 橡皮擦过程中 setStrokes 已生效；这里只补一次撤销栈
      commit(strokesRef.current, before);
    }
    currentStroke.current = null;
    gestureSnapshot.current = null;
  };

  const handleClose = (): void => {
    // 先等最后一笔真正落盘；失败时保留浮层，saveError 会显示原因，避免静默丢笔迹。
    void flushSave().then(
      () => onClose(),
      () => undefined
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/15">
      {/* 全屏透明画布：整页轻微变暗，鼠标在页面任意位置都能画；工具栏悬浮在右上角。 */}
      <canvas
        ref={canvasRef}
        className="absolute inset-0 h-full w-full touch-none cursor-crosshair"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
      />
      <div className="absolute right-3 top-3 z-10 w-[min(42rem,calc(100vw-1.5rem))] rounded-xl border border-slate-200 bg-white/95 shadow-xl backdrop-blur dark:border-slate-700 dark:bg-slate-800/95">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <span className="text-sm font-medium">草稿纸</span>
          <button
            type="button"
            className={`chip ${mode === 'pen' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setMode('pen')}
            title="画笔"
          >
            <Pen size={12} className="mr-1" /> 笔
          </button>
          <button
            type="button"
            className={`chip ${mode === 'eraser' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setMode('eraser')}
            title="橡皮（擦除整条笔画）"
          >
            <Eraser size={12} className="mr-1" /> 橡皮
          </button>
          <span className="mx-1 flex items-center gap-1">
            {PEN_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={`画笔颜色 ${color}`}
                title={`画笔颜色 ${color}`}
                className={`h-4 w-4 rounded-full border transition-transform ${
                  penColor === color ? 'scale-110 border-slate-700 ring-2 ring-blue-300' : 'border-slate-300'
                }`}
                style={{ backgroundColor: color }}
                onClick={() => {
                  setPenColor(color);
                  setMode('pen');
                }}
              />
            ))}
          </span>
          <button
            type="button"
            className="chip border-slate-300 disabled:opacity-40"
            disabled={past.length === 0}
            onClick={undo}
            title="撤销（Ctrl+Z）"
          >
            <Undo2 size={12} className="mr-1" /> 撤销
          </button>
          <button
            type="button"
            className="chip border-slate-300 disabled:opacity-40"
            disabled={future.length === 0}
            onClick={redo}
            title="重做（Ctrl+Y）"
          >
            <Redo2 size={12} className="mr-1" /> 重做
          </button>
          <button
            type="button"
            className="chip border-slate-300 disabled:opacity-40"
            disabled={strokes.length === 0}
            onClick={clearAll}
          >
            <Trash2 size={12} className="mr-1" /> 清空
          </button>
          <span className="ml-auto text-xs text-slate-400">笔迹自动保存到本会话</span>
          <button type="button" className="btn-ghost" onClick={handleClose} aria-label="关闭草稿纸">
            <X size={16} />
          </button>
        </div>
        {loadError !== null && (
          <p className="border-t border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/30 dark:text-red-300">
            {loadError}
          </p>
        )}
        {saveError !== null && (
          <p className="border-t border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
            {saveError}
          </p>
        )}
      </div>
      <p className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full bg-slate-900/60 px-4 py-1.5 text-xs text-white/90">
        整页已变暗，可直接在页面任意位置用鼠标画；关闭后笔迹保留
      </p>
    </div>
  );
}
