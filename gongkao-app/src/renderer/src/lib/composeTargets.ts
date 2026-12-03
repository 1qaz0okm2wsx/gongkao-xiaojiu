/**
 * 智能组卷的子模块目标。
 *
 * 行测标准卷面：
 * - 言语理解与表达：选词填空 15 / 片段阅读 10 / 语句表达 5
 * - 判断推理：图形推理 10 / 定义判断 10 / 逻辑判断 10 / 类比推理 5
 *
 * 这里只做「按模块总题量等比缩放」；默认 130 题时就是标准值。
 */
export const SUB_MODULE_TARGETS: Record<string, ReadonlyArray<readonly [string, number]>> = {
  verbal: [
    ['选词填空', 15],
    ['片段阅读', 10],
    ['语句表达', 5]
  ],
  judgment: [
    ['图形推理', 10],
    ['定义判断', 10],
    ['逻辑判断', 10],
    ['类比推理', 5]
  ]
};

/** 把标准子模块目标按模块总题量等比缩放，取整后再把余数补给前面的项。 */
export function scaleSubModuleTargets(
  targets: ReadonlyArray<readonly [string, number]>,
  total: number
): Record<string, number> {
  const base = targets.reduce((sum, [, count]) => sum + count, 0);
  if (total <= 0 || base <= 0) return {};
  const raw = targets.map(([name, count]) => ({ name, value: (count / base) * total }));
  const out: Record<string, number> = {};
  let used = 0;
  for (const item of raw) {
    const value = Math.max(0, Math.floor(item.value));
    out[item.name] = value;
    used += value;
  }
  let remainder = Math.max(0, total - used);
  for (const item of raw) {
    if (remainder <= 0) break;
    out[item.name] = (out[item.name] ?? 0) + 1;
    remainder -= 1;
  }
  return out;
}

export function buildSubModuleCounts(
  moduleCounts: Record<string, number>
): Record<string, Record<string, number>> {
  const result: Record<string, Record<string, number>> = {};
  for (const module of ['verbal', 'judgment'] as const) {
    const total = Math.max(0, Math.floor(moduleCounts[module] ?? 0));
    const scaled = scaleSubModuleTargets(SUB_MODULE_TARGETS[module] ?? [], total);
    if (Object.values(scaled).some((count) => count > 0)) result[module] = scaled;
  }
  return result;
}

/**
 * 学习报告薄弱卡「针对该模块组卷」的落点。
 * 申论必须回到首页申论页签，由 ComposeDialog 固定 5 题组卷；
 * 行测才进入 /compose 行测组卷页（该页没有申论模块行）。
 */
export function composePathForModule(module: string): string {
  return module.startsWith('shenlun_')
    ? '/home?section=shenlun&compose=1'
    : `/compose?module=${encodeURIComponent(module)}`;
}