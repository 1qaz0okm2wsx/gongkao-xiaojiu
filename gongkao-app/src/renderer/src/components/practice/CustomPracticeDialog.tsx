/**
 * components/practice/CustomPracticeDialog.tsx — 专项练习「自定义刷题」设置。
 *
 * 对标粉笔自定义刷题：出题模式 / 年份 / 地区筛选 / 出题难度（正确率区间）/
 * 每组题的数量（统一题量或按模块预设）。保存后只作用于「专项练习」的题库，
 * 不会改变快速练习（快速练习固定使用历年试卷）。
 */
import { useEffect, useState } from 'react';
import type { ExamModule } from '@shared/types';

export type CustomPracticeYearRange = 'all' | '3y' | '5y' | '10y';
export type CustomPracticeMode = 'practice' | 'study';
export type CustomPracticeRegionMode = 'all' | 'block';
export type CustomPracticeCountMode = 'uniform' | 'byPoint';

export interface CustomPracticeSettings {
  mode: CustomPracticeMode;
  yearRange: CustomPracticeYearRange;
  regionMode: CustomPracticeRegionMode;
  accuracyMin: number;
  accuracyMax: number;
  countMode: CustomPracticeCountMode;
  uniformCount: number;
  moduleCounts: Record<string, number>;
}

const CURRENT_YEAR = new Date().getFullYear();

export const DEFAULT_CUSTOM_PRACTICE: CustomPracticeSettings = {
  mode: 'practice',
  yearRange: 'all',
  regionMode: 'all',
  accuracyMin: 0,
  accuracyMax: 100,
  countMode: 'uniform',
  uniformCount: 15,
  moduleCounts: {}
};

const XINGCE_MODULES: readonly ExamModule[] = [
  'political_theory',
  'common_knowledge',
  'verbal',
  'quantitative',
  'judgment',
  'data_analysis'
];
const SHENLUN_MODULES: readonly ExamModule[] = [
  'shenlun_summary',
  'shenlun_analysis',
  'shenlun_countermeasure',
  'shenlun_practical_writing',
  'shenlun_essay'
];
const MODULE_LABELS: Record<string, string> = {
  political_theory: '政治理论',
  common_knowledge: '常识判断',
  verbal: '言语理解与表达',
  quantitative: '数量关系',
  judgment: '判断推理',
  data_analysis: '资料分析',
  shenlun_summary: '归纳概括',
  shenlun_analysis: '综合分析',
  shenlun_countermeasure: '提出对策',
  shenlun_practical_writing: '贯彻执行',
  shenlun_essay: '文章写作'
};

const YEAR_OPTIONS: ReadonlyArray<[CustomPracticeYearRange, string]> = [
  ['all', '不限'],
  ['3y', '近3年'],
  ['5y', '近5年'],
  ['10y', '近10年']
];
const UNIFORM_COUNTS = [5, 10, 15, 20, 25, 30, 35, 40] as const;

export function customYearFrom(range: CustomPracticeYearRange): number | undefined {
  if (range === 'all') return undefined;
  if (range === '3y') return CURRENT_YEAR - 2;
  return CURRENT_YEAR - (range === '5y' ? 4 : 9);
}

/** 正确率区间 -> 难度区间（正确率越高，题目越简单） */
export function difficultyRangeFromAccuracy(
  accuracyMin: number,
  accuracyMax: number
): { difficultyMin: number; difficultyMax: number } {
  const min = Math.max(0, Math.min(100, accuracyMin));
  const max = Math.max(min, Math.min(100, accuracyMax));
  const difficultyMin = Math.max(1, Math.min(5, Math.floor((100 - max) / 20) + 1));
  const difficultyMax = Math.max(1, Math.min(5, Math.ceil((100 - min) / 20)));
  return { difficultyMin, difficultyMax: Math.max(difficultyMin, difficultyMax) };
}

/**
 * 按当前 countMode 解析某个模块/考点的最终题量。
 * uniform 模式必须使用 uniformCount；moduleCounts 只是切到 byPoint 时保留的历史值。
 */
export function resolveCustomPracticeCount(
  settings: CustomPracticeSettings,
  module: ExamModule
): number {
  if (settings.countMode === 'uniform') return settings.uniformCount;
  return settings.moduleCounts[module] ?? settings.uniformCount;
}

export function sanitizeCustomPractice(value: unknown): CustomPracticeSettings {
  if (typeof value !== 'object' || value === null) return { ...DEFAULT_CUSTOM_PRACTICE };
  const raw = value as Record<string, unknown>;
  const accuracyMin = Math.max(0, Math.min(100, Number(raw['accuracyMin'] ?? 0)));
  const accuracyMax = Math.max(accuracyMin, Math.min(100, Number(raw['accuracyMax'] ?? 100)));
  const moduleCounts: Record<string, number> = {};
  if (typeof raw['moduleCounts'] === 'object' && raw['moduleCounts'] !== null) {
    for (const [key, count] of Object.entries(raw['moduleCounts'] as Record<string, unknown>)) {
      const n = Number(count);
      if (Number.isFinite(n) && n > 0) moduleCounts[key] = Math.min(500, Math.floor(n));
    }
  }
  return {
    // 2026-12-02：已移除背题模式，旧设置一律按做题处理。
    mode: 'practice',
    yearRange:
      raw['yearRange'] === '3y' || raw['yearRange'] === '5y' || raw['yearRange'] === '10y'
        ? raw['yearRange']
        : 'all',
    regionMode: raw['regionMode'] === 'block' ? 'block' : 'all',
    accuracyMin: Number.isFinite(accuracyMin) ? accuracyMin : 0,
    accuracyMax: Number.isFinite(accuracyMax) ? accuracyMax : 100,
    countMode: raw['countMode'] === 'byPoint' ? 'byPoint' : 'uniform',
    uniformCount: Math.max(1, Math.min(500, Math.floor(Number(raw['uniformCount'] ?? 15)) || 15)),
    moduleCounts
  };
}

export function CustomPracticeDialog({
  open,
  section,
  initial,
  onClose,
  onSave
}: {
  open: boolean;
  section: 'xingce' | 'shenlun';
  initial: CustomPracticeSettings;
  onClose: () => void;
  onSave: (settings: CustomPracticeSettings) => void;
}): JSX.Element | null {
  const [draft, setDraft] = useState<CustomPracticeSettings>(initial);
  const modules = section === 'xingce' ? XINGCE_MODULES : SHENLUN_MODULES;

  useEffect(() => {
    if (open) setDraft(initial);
  }, [open, initial]);

  if (!open) return null;

  const set = <K extends keyof CustomPracticeSettings>(
    key: K,
    value: CustomPracticeSettings[K]
  ): void => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const setModuleCount = (module: ExamModule, value: number): void => {
    setDraft((prev) => ({
      ...prev,
      moduleCounts: {
        ...prev.moduleCounts,
        [module]: Math.max(1, Math.min(500, Math.floor(value) || 1))
      }
    }));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="自定义刷题设置"
        className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-xl bg-white p-6 shadow-xl dark:bg-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-800 dark:text-slate-100">自定义刷题</h2>
            <p className="mt-0.5 text-xs text-slate-400">上次未完成的题组不受此设置影响</p>
          </div>
          <span className="rounded-full bg-blue-50 px-2.5 py-1 text-[11px] text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300">
            仅作用于专项练习
          </span>
        </div>

        <section className="mt-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">设置出题年份</h3>
          <div className="mt-2 grid grid-cols-4 gap-2">
            {YEAR_OPTIONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`rounded-md border py-2 text-xs ${
                  draft.yearRange === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                }`}
                onClick={() => set('yearRange', value)}
              >
                {label}
              </button>
            ))}
          </div>
        </section>

        <section className="mt-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
            地区筛选
            <span className="ml-2 text-[11px] font-normal text-slate-400">
              {draft.regionMode === 'all' ? '不限制题目所属地区，所有题目都会出现' : '屏蔽指定地区题目'}
            </span>
          </h3>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(
              [
                ['all', '不限地区'],
                ['block', '屏蔽地区']
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`rounded-md border py-2 text-sm ${
                  draft.regionMode === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                }`}
                onClick={() => set('regionMode', value)}
              >
                {label}
              </button>
            ))}
          </div>
          {draft.regionMode === 'block' && (
            <p className="mt-2 text-[11px] text-slate-400">
              屏蔽地区会排除该地区试卷中的专项题；专项题库有题目后按地区筛选生效。
            </p>
          )}
        </section>

        <section className="mt-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
            出题难度
            <span className="ml-2 text-[11px] font-normal text-slate-400">
              只推送所选正确率范围内的试题
            </span>
          </h3>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
            <span className="rounded-full bg-blue-50 px-2 py-1 text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300">
              {draft.accuracyMin}%
            </span>
            <span className="rounded-full bg-blue-50 px-2 py-1 text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300">
              {draft.accuracyMax}%
            </span>
          </div>
          <div className="mt-2 flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={draft.accuracyMin}
              aria-label="最低正确率"
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  accuracyMin: Math.min(Number(e.target.value), prev.accuracyMax)
                }))
              }
              className="w-full accent-[#4775FE]"
            />
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={draft.accuracyMax}
              aria-label="最高正确率"
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  accuracyMax: Math.max(Number(e.target.value), prev.accuracyMin)
                }))
              }
              className="w-full accent-[#4775FE]"
            />
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-slate-400">
            <span>0%</span>
            <span>20%</span>
            <span>40%</span>
            <span>60%</span>
            <span>80%</span>
            <span>100%</span>
          </div>
        </section>

        <section className="mt-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
          <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">每组题的数量</h3>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(
              [
                ['uniform', '统一题量'],
                ['byPoint', '按考点设置']
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`rounded-md border py-2 text-sm ${
                  draft.countMode === value
                    ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                    : 'border-slate-200 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                }`}
                onClick={() => {
                  setDraft((prev) => {
                    if (value === 'uniform') return { ...prev, countMode: value };
                    const nextCounts = { ...prev.moduleCounts };
                    for (const module of modules) {
                      nextCounts[module] = nextCounts[module] ?? prev.uniformCount;
                    }
                    return { ...prev, countMode: value, moduleCounts: nextCounts };
                  });
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {draft.countMode === 'uniform' ? (
            <div className="mt-3 grid grid-cols-4 gap-2 sm:grid-cols-8">
              {UNIFORM_COUNTS.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`rounded-md border py-2 text-sm ${
                    draft.uniformCount === value
                      ? 'border-[#4775FE] bg-blue-50 font-medium text-[#4775FE] dark:bg-blue-900/30 dark:text-blue-300'
                      : 'border-slate-200 text-slate-600 dark:border-slate-600 dark:text-slate-300'
                  }`}
                  onClick={() => set('uniformCount', value)}
                >
                  {value}
                </button>
              ))}
            </div>
          ) : (
            <div className="mt-3 space-y-1.5">
              <p className="text-[11px] text-slate-400">
                按大考点预设每组题量；具体小考点有题后可在专项练习中单独点「去练习」。
              </p>
              {modules.map((module) => (
                <label key={module} className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-slate-600 dark:text-slate-300">
                    {MODULE_LABELS[module] ?? module}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    className="input w-20 py-1 text-center text-xs"
                    value={draft.moduleCounts[module] ?? draft.uniformCount}
                    onChange={(e) => setModuleCount(module, Number(e.target.value))}
                  />
                </label>
              ))}
            </div>
          )}
        </section>

        <div className="mt-5 flex items-center justify-center gap-3">
          <button
            type="button"
            className="rounded-full border border-slate-200 px-8 py-2 text-sm text-slate-600 hover:border-slate-300 dark:border-slate-600 dark:text-slate-300"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="rounded-full bg-[#4775FE] px-8 py-2 text-sm font-medium text-white hover:bg-[#3563f0]"
            onClick={() => onSave(draft)}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
