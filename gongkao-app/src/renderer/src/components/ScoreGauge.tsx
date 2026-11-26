/**
 * components/ScoreGauge.tsx — 对标粉笔模考报告的得分仪表盘（实录：半圆弧 + 得分大字 + 85+ 封顶 + 说明条）。
 * 得分 = 加权正确率 × 100（Σcorrect/Σanswered）；无作答时占位显示。
 */
import { AlertTriangle } from 'lucide-react';

export function ScoreGauge({ correct, answered }: { correct: number; answered: number }): JSX.Element {
  const score = answered > 0 ? (correct / answered) * 100 : 0;
  const capped = answered > 0 && score > 85;
  const display = answered === 0 ? '—' : capped ? '85+' : String(Math.round(score));

  const R = 100;
  const cx = 130;
  const cy = 132;
  const arcPath = `M ${cx - R} ${cy} A ${R} ${R} 0 0 1 ${cx + R} ${cy}`;
  const arcLen = Math.PI * R;
  const pct = answered > 0 ? Math.max(0, Math.min(1, score / 100)) : 0;

  return (
    <div className="card relative p-4">
      <div className="absolute right-3 top-3 rounded-md bg-blue-500 px-2 py-0.5 text-xs font-medium text-white">
        答题 {answered}
      </div>
      <h2 className="mb-1 text-sm font-semibold">综合得分</h2>
      <svg viewBox="0 0 260 150" className="mx-auto block w-full max-w-72">
        <defs>
          <linearGradient id="scoreGaugeGrad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#93c5fd" />
            <stop offset="100%" stopColor="#3b82f6" />
          </linearGradient>
        </defs>
        <path d={arcPath} fill="none" stroke="#e2e8f0" strokeWidth="18" strokeLinecap="round" />
        <path
          d={arcPath}
          fill="none"
          stroke="url(#scoreGaugeGrad)"
          strokeWidth="18"
          strokeLinecap="round"
          strokeDasharray={`${arcLen * pct} ${arcLen}`}
        />
        <text x={cx} y="62" textAnchor="middle" className="fill-slate-400" fontSize="13">
          得分
        </text>
        <text x={cx} y="106" textAnchor="middle" className="fill-slate-800 font-bold" fontSize="40">
          {display}
        </text>
        <text x={cx} y="126" textAnchor="middle" className="fill-slate-400" fontSize="13">
          /100
        </text>
      </svg>
      <div className="mt-1 flex items-center justify-between rounded-md bg-slate-50 px-3 py-1.5 text-xs text-slate-500 dark:bg-slate-800">
        <span className="flex items-center gap-1">
          <AlertTriangle size={12} /> 超过 85 分展示为 85+
        </span>
        <span>正确率 {answered > 0 ? `${Math.round(score)}%` : '暂无'}</span>
      </div>
    </div>
  );
}
