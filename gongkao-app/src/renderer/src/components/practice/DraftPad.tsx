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

export function DraftPad({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [mode, setMode] = useState<'pen' | 'eraser'>('pen');
  const [penColor, setPenColor] = useState<string>(PEN_COLORS[0]);
  const [loaded, setLoaded] = useState(false);
  // 撤销 / 重做栈（保存完整笔迹快照，草稿纸规模很小，简单可靠）
  const [past, setPast] = useState<Stroke[][]>([]);
  const [future, setFuture] = useState<Stroke[][]>([]);
  const drawing = useRef(false);
  const currentStroke = useRef<Stroke | null>(null);
  // 手势开始前的快照：一次拖动/擦除只入栈一次
  const gestureSnapshot = useRef<Stroke[] | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const loadedRef = useRef(false);
  const savedValueRef = useRef<string>('');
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

  /** 立即保存当前笔迹（关闭 / 卸载时也走这里，避免防抖窗口内丢最后几笔） */
  const flushSave = useCallback((): void => {
    if (!loadedRef.current) return;
    const value = JSON.stringify(strokesRef.current);
    if (value === savedValueRef.current) return;
    savedValueRef.current = value;
    void invoke('draft:set', { sessionId, value }).catch(() => undefined);
  }, [sessionId]);

  // 防抖保存：首次加载完成后才写；空笔迹（用户清空）也要落盘
  useEffect(() => {
    if (!loaded) return;
    const value = JSON.stringify(strokes);
    if (value === savedValueRef.current) return;
    const timer = setTimeout(() => {
      savedValueRef.current = value;
      void invoke('draft:set', { sessionId, value }).catch(() => undefined);
    }, SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [strokes, loaded, sessionId]);

  // 卸载时强制保存（StrictMode 首次卸载发生在 loaded 之前，会安全跳过）
  useEffect(
    () => () => {
      flushSave();
    },
    [flushSave]
  );

  // 加载历史笔迹
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const res = await invoke('draft:get', { sessionId });
        if (cancelled) return;
        let parsed: Stroke[] = [];
        if (res.value !== null) {
          const raw: unknown = JSON.parse(res.value);
          if (Array.isArray(raw)) parsed = raw.filter(isStroke);
        }
        setStrokes(parsed);
        savedValueRef.current = JSON.stringify(parsed);
      } catch {
        // 无历史笔迹
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void load();
    return () => {
      cancelled = true;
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

  // Ctrl+Z / Ctrl+Y（或 Ctrl+Shift+Z）撤销重做
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  const toNorm = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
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
    flushSave();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onClick={handleClose}>
      <div className="card w-full max-w-3xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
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
        <canvas
          ref={canvasRef}
          className="h-[60vh] w-full touch-none bg-amber-50 dark:bg-slate-700"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={onPointerUp}
        />
      </div>
    </div>
  );
}
