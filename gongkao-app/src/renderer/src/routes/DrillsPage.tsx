/**
 * routes/DrillsPage.tsx — 专题练习（提示词 7）：规则生成（默认）+ AI 优化选题，一键开始。
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { invoke } from '@renderer/lib/ipc';
import { DRILL_MAX_QUESTIONS, EXAM_MODULE_LABELS, EXAM_MODULES } from '@shared/constants';
import type { SpecialDrill } from '@shared/types';
import { BookOpen, Play, Sparkles, Trash2, Wand2 } from 'lucide-react';

const STATUS_LABELS: Record<SpecialDrill['status'], string> = {
  pending: '未开始',
  in_progress: '进行中',
  completed: '已完成'
};

export function DrillsPage(): JSX.Element {
  const navigate = useNavigate();
  const [drills, setDrills] = useState<SpecialDrill[]>([]);
  const [targetModule, setTargetModule] = useState<string>('verbal');
  const [count, setCount] = useState(10);
  const [useAi, setUseAi] = useState(false);
  const [answerScope, setAnswerScope] = useState<'all' | 'undone' | 'wrong'>('all');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    // 必须防御：IPC 失败 / 返回结构异常时若把 undefined 塞进 state，
    // 下面的 drills.map 会抛错 → 被 ErrorBoundary 捕获 → 整个界面（含侧边栏）被错误页替换，
    // 用户被困在错误页里无法导航（真实踩过的坑）。
    try {
      const res = await invoke('drill:list', {});
      setDrills(Array.isArray(res?.drills) ? res.drills : []);
      setError(null);
    } catch (e) {
      setDrills([]);
      setError(`加载专题失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const generate = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await invoke('drill:generate', {
        targetModule: targetModule as (typeof EXAM_MODULES)[number],
        count,
        useAi,
        answerScope
      });
      const warn =
        res.warnings.length > 0 ? `。提示：${res.warnings.join('；')}` : '';
      setMessage(
        `已生成「${res.drill.title}」（${res.drill.questionIds.length} 题，${res.drill.generatedBy === 'ai' ? 'AI 优化选题' : '规则模式'}）${warn}`
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const start = async (id: string, studyMode: boolean): Promise<void> => {
    try {
      const res = await invoke('drill:start', { id, studyMode });
      navigate(`/practice/${res.sessionId}`);
    } catch (e) {
      setError(`${studyMode ? '开始背题' : '开始练习'}失败：${e instanceof Error ? e.message : String(e)}`);
      await load().catch(() => undefined);
    }
  };

  const markCompleted = async (id: string): Promise<void> => {
    try {
      await invoke('drill:updateStatus', { id, status: 'completed' });
      await load();
    } catch (e) {
      setError(`状态更新失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-5 p-6">
      <h1 className="text-xl font-bold">专题练习</h1>

      <div className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <span className="text-slate-500">目标模块</span>
            <select className="input w-36" value={targetModule} onChange={(e) => setTargetModule(e.target.value)}>
              {EXAM_MODULES.map((m) => (
                <option key={m} value={m}>
                  {EXAM_MODULE_LABELS[m]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <span className="text-slate-500">题量（{10}–{DRILL_MAX_QUESTIONS}）</span>
            <input
              type="number"
              className="input w-20"
              min={1}
              max={100}
              value={count}
              onChange={(e) => setCount(Math.max(1, Math.min(100, Number.parseInt(e.target.value, 10) || 10)))}
            />
          </label>
          <label className={`chip ${useAi ? 'border-blue-500 text-blue-600' : 'border-slate-300'}`}>
            <input type="checkbox" className="mr-1" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
            <Wand2 size={12} className="mr-1" /> AI 优化选题（需配置 AI，失败自动回退规则）
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-500">出题范围</span>
          {(
            [
              { key: 'all', label: '全部' },
              { key: 'undone', label: '仅未做' },
              { key: 'wrong', label: '仅错题' }
            ] as const
          ).map((opt) => (
            <button
              key={opt.key}
              type="button"
              className={`chip ${
                answerScope === opt.key ? 'border-blue-500 bg-blue-50 text-blue-600 dark:bg-blue-900/40' : 'border-slate-300'
              }`}
              onClick={() => setAnswerScope(opt.key)}
            >
              {opt.label}
            </button>
          ))}
          <span className="text-xs text-slate-400">（仅未做/仅错题筛选后无题时自动回退全部题池）</span>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void generate()}>
            <Sparkles size={14} /> {busy ? '生成中…' : '生成专题'}
          </button>
        </div>
        {message !== null && <p className="text-sm text-green-600">{message}</p>}
        {error !== null && <p className="text-sm text-red-600">{error}</p>}
        <p className="text-xs text-slate-400">
          规则模式按薄弱知识点优先抽取；AI 模式让 LLM 从现有题库中选择最合适的题（不会凭空造题）。
        </p>
      </div>

      <ul className="space-y-2">
        {drills.map((d) => (
          <li key={d.id} className="card flex items-center gap-3 p-3">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{d.title}</div>
              <div className="text-xs text-slate-400">
                {d.questionIds.length} 题
                {d.answeredCount !== undefined && (
                  <> · 已做 {Math.min(d.answeredCount, d.questionIds.length)}/{d.questionIds.length}</>
                )}{' '}
                · {d.generatedBy === 'ai' ? 'AI 优化' : '规则'} ·{' '}
                {STATUS_LABELS[d.status]} · {new Date(d.createdAt).toLocaleString('zh-CN', { hour12: false })}
              </div>
            </div>
            <button type="button" className="btn-primary text-xs" onClick={() => void start(d.id, false)}>
              <Play size={12} /> 开始
            </button>
            <button
              type="button"
              className="btn-outline text-xs"
              title="背题模式：直接展示答案与解析，不记录作答"
              onClick={() => void start(d.id, true)}
            >
              <BookOpen size={12} /> 背题
            </button>
            <button type="button" className="btn-outline text-xs" onClick={() => void markCompleted(d.id)}>
              标记完成
            </button>
            <button
              type="button"
              className="btn-ghost text-red-500"
              title="删除"
              onClick={async () => {
                if (!window.confirm(`删除专题「${d.title}」？（不影响题目与作答记录）`)) return;
                try {
                  await invoke('drill:delete', { id: d.id });
                  await load();
                } catch (e) {
                  setError(`删除失败：${e instanceof Error ? e.message : String(e)}`);
                }
              }}
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
        {drills.length === 0 && (
          <li className="card p-6 text-center text-sm text-slate-500">
            还没有专题练习。选择模块和题量，点击「生成专题」。
          </li>
        )}
      </ul>
    </div>
  );
}
