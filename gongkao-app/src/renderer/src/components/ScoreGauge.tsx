/**
 * components/ScoreGauge.tsx — 预测分圆环仪表（对标粉笔用户报告的「粉笔预测分」卡）：
 * 约 270° 蓝色圆环 + 圆头端点 + 浅灰轨道，中心为大号分数与「满分 100」。
 * 数据口径：得分 = Σcorrect / Σanswered × 100；无作答时中心显示占位。
 * 超过 85 分沿用旧规则展示为 85+（title 中保留实际分值）。
 */
import { useId } from 'react';

const RADIUS = 78;
const STROKE = 13;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** 270° 弧长，底部留 90° 缺口 */
const ARC_LENGTH = CIRCUMFERENCE * 0.75;

export function ScoreGauge({
  correct,
  answered,
  className = ''
}: {
  correct: number;
  answered: number;
  className?: string;
}): JSX.Element {
  const gradientId = useId().replace(/:/g, '');
  const score = answered > 0 ? (correct / answered) * 100 : 0;
  const capped = answered > 0 && score > 85;
  const ratio = answered > 0 ? Math.max(0, Math.min(1, score / 100)) : 0;
  const display = answered === 0 ? '—' : capped ? '85+' : (Math.round(score * 10) / 10).toFixed(1);

  return (
    <div
      className={`relative mx-auto aspect-square w-full max-w-[210px] ${className}`}
      title={capped ? `实际预测分 ${score.toFixed(1)}，按规则超过 85 展示为 85+` : undefined}
    >
      <svg
        viewBox="0 0 200 200"
        className="h-full w-full"
        role="img"
        aria-label={`预测分 ${display}，满分 100`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#7FA0FF" />
            <stop offset="100%" stopColor="#4775FE" />
          </linearGradient>
        </defs>
        {/* 旋转 135°：从 7:30 方向起笔，顺时针扫 270°，缺口落在正下方 */}
        <g transform="rotate(135 100 100)">
          <circle
            cx="100"
            cy="100"
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={STROKE}
            strokeLinecap="round"
            strokeDasharray={`${ARC_LENGTH} ${CIRCUMFERENCE}`}
            className="text-slate-100 dark:text-slate-700"
          />
          {ratio > 0 && (
            <circle
              cx="100"
              cy="100"
              r={RADIUS}
              fill="none"
              stroke={`url(#${gradientId})`}
              strokeWidth={STROKE}
              strokeLinecap="round"
              strokeDasharray={`${ARC_LENGTH * ratio} ${CIRCUMFERENCE}`}
            />
          )}
        </g>
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-[42px] font-bold leading-none tracking-tight text-slate-800 dark:text-slate-100">
          {display}
        </span>
        <span className="mt-2 text-xs text-slate-400 dark:text-slate-500">满分 100</span>
      </div>
    </div>
  );
}
