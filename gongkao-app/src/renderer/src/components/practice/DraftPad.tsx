/**
 * components/practice/DraftPad.tsx — 浮层草稿纸（提示词 4）。
 * Canvas 笔迹 + 橡皮擦，按 session 保存为 JSON 点集（app_kv: draft:{sessionId}）。
 * 坐标归一化到 0–1，窗口大小变化时等比还原。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@renderer/lib/ipc';
import { Eraser, Pen, Trash2, X } from 'lucide-react';

interface Stroke {
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
}

const KV_KEY_PREFIX = 'draft:';

function loadStrokes(sessionId: string): Stroke[] {
  void sessionId;
  return [];
}

export function DraftPad({ sessionId, onClose }: { sessionId: string; onClose: () => void }): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<Stroke[]>(() => loadStrokes(sessionId));
  const [mode, setMode] = useState<'pen' | 'eraser'>('pen');
  const drawing = useRef(false);
  const currentStroke = useRef<Stroke | null>(null);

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

  // 防抖保存（3s）
  useEffect(() => {
    if (strokes.length === 0) return;
    const timer = setTimeout(() => {
      void invoke('settings:set', { key: `${KV_KEY_PREFIX}${sessionId}`, value: JSON.stringify(strokes) }).catch(
        () => undefined
      );
    }, 3000);
    return () => clearTimeout(timer);
  }, [strokes, sessionId]);

  // 加载历史笔迹
  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const res = await invoke('settings:get', { key: `${KV_KEY_PREFIX}${sessionId}` });
        if (res.value !== null) {
          const parsed: unknown = JSON.parse(res.value);
          if (Array.isArray(parsed)) {
            setStrokes(
              parsed.filter(
                (s): s is Stroke =>
                  typeof s === 'object' &&
                  s !== null &&
                  Array.isArray((s as Stroke).points) &&
                  typeof (s as Stroke).color === 'string'
              )
            );
          }
        }
      } catch {
        // 无历史笔迹
      }
    };
    void load();
  }, [sessionId]);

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
    currentStroke.current =
      mode === 'pen'
        ? { color: '#334155', width: 2.2, points: [p] }
        : { color: 'eraser', width: 24, points: [p] };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!drawing.current || currentStroke.current === null) return;
    const p = toNorm(e);
    const stroke = currentStroke.current;
    if (mode === 'eraser') {
      // 擦除：删除任一点落在擦除半径内的笔画
      const threshold = 0.04;
      setStrokes((prev) =>
        prev.filter(
          (s) =>
            !s.points.some(
              (pt) => Math.hypot(pt.x - p.x, (pt.y - p.y) * 0.6) < threshold
            )
        )
      );
      return;
    }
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
    if (currentStroke.current !== null && mode === 'pen' && currentStroke.current.points.length > 0) {
      const finished = currentStroke.current;
      setStrokes((prev) => [...prev, finished]);
    }
    currentStroke.current = null;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onClick={onClose}>
      <div className="card w-full max-w-3xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
          <span className="text-sm font-medium">草稿纸</span>
          <button
            type="button"
            className={`chip ${mode === 'pen' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setMode('pen')}
          >
            <Pen size={12} className="mr-1" /> 笔
          </button>
          <button
            type="button"
            className={`chip ${mode === 'eraser' ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}
            onClick={() => setMode('eraser')}
          >
            <Eraser size={12} className="mr-1" /> 橡皮
          </button>
          <button
            type="button"
            className="chip border-slate-300"
            onClick={() => setStrokes([])}
          >
            <Trash2 size={12} className="mr-1" /> 清空
          </button>
          <span className="ml-auto text-xs text-slate-400">笔迹自动保存到本会话</span>
          <button type="button" className="btn-ghost" onClick={onClose}>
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
