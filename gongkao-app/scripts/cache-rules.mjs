/**
 * scripts/cache-rules.mjs — `.cache` 清理规则（纯函数，供 clean-cache.mjs 与单测共用）。
 *
 * 设计原则：
 * 1. 默认只删「可再生成的测试/打包残留」，不动个人数据备份与工具链缓存；
 * 2. 不认识且体积较大的条目只报告、不删除，避免误删；
 * 3. 规则用前缀/正则匹配，覆盖 package-out2、manual-run3、smoke4、eb-cache5 这类
 *    带数字后缀的历史写法，避免「脚本跑了但一条都没删」（PITFALLS P9）。
 */

/**
 * 工具链缓存 / 需要保留的目录。`db-archive` 是个人数据库备份，默认保留。
 * 注意：这里只写**完整名字**，`electron` 不会误伤 `electron-cache`。
 */
export const KEEP_DIRS = new Set([
  'db-archive',
  'electron',
  'npm',
  'binaries',
  'electron-builder',
  'electron-builder-cache',
  'tools',
  'fenbi-assets',
  'personal-data'
]);

/** 打包临时目录：每次打包都可能生成，必须清掉；--package-cache 只清这一类。 */
export const PACKAGE_PATTERNS = [/^package-out\d*$/, /^package-out-/, /^inspect-/];

/**
 * 测试 / 检查 / 临时构建产生的目录。全部可再生成，不参与应用运行。
 * 覆盖历史命名：audit-ui、audit-fixed、audit-all-buttons、recovery-verify、pdf-userdata9 …
 */
export const TEST_DIR_PATTERNS = [
  /^live-verify-?\d*$/,
  /^manual-(?:run|personal)-?/,
  /^(?:audit|recheck)-/,
  /^(?:audit|recheck)-?\d*$/,
  /^smoke-?\d*$/,
  /^close-test-?\d*$/,
  /^probe-?\d*$/,
  /^debug-/,
  /^build-(?:verify|check-out)-?\d*$/,
  /^(?:old-builds|shots|shots-current|perf|tmp|temp|logs)$/,
  /^electron-(?:latest|probe|cache)-?\d*$/,
  /^eb-cache-?\d*$/,
  /^recovery-verify-?\d*$/,
  /^release-old$/,
  /^old-release$/,
  /^symbols$/,
  /^packaged-personal-?\d*$/,
  /^personal-layout-test$/,
  /^pdf-userdata-?\d*$/,
  /^app-builder\.exe\./,
  /^fake-data-backup-/
];

/** --deep 额外清理：个人数据库备份（可从 user-data JSON 重建）。 */
export const DEEP_DIR_PATTERNS = [/^db-archive$/];

/** 根目录里的临时脚本/日志/文本（不处理子目录）。保留可复用的发布脚本。 */
const KEEP_FILES = new Set(['upload-release.mjs']);
export const TEST_FILE_PATTERNS = [
  /\.log$/i,
  /^(?:test|build|package|verify|audit|all-buttons|recheck)[\w.-]*\.log$/i,
  /\.(?:cjs|mjs|js|py)$/i,
  /\.txt$/i,
  /^data-manifest-.*\.txt$/i,
  /^app-builder\.exe\./
];

function matches(name, patterns) {
  return patterns.some((re) => re.test(name));
}

/**
 * @param {string} name 顶层条目名
 * @param {{ isDirectory: boolean, packageOnly?: boolean, deep?: boolean }} options
 * @returns {'delete' | 'keep' | 'unknown'}
 */
export function classifyCacheEntry(name, options) {
  const { isDirectory, packageOnly = false, deep = false } = options;

  if (packageOnly) {
    return isDirectory && matches(name, PACKAGE_PATTERNS) ? 'delete' : 'keep';
  }

  if (isDirectory) {
    // --deep 优先：db-archive 默认在 KEEP_DIRS 里，只有显式 --deep 才删除。
    if (deep && matches(name, DEEP_DIR_PATTERNS)) return 'delete';
    if (KEEP_DIRS.has(name)) return 'keep';
    if (matches(name, PACKAGE_PATTERNS)) return 'delete';
    if (matches(name, TEST_DIR_PATTERNS)) return 'delete';
    return 'unknown';
  }

  if (KEEP_FILES.has(name)) return 'keep';
  if (matches(name, TEST_FILE_PATTERNS)) return 'delete';
  return 'unknown';
}
