/**
 * shared/constants.ts — 主/渲染进程共享的常量。
 */

/** 导入分批大小（每批 200 条，主进程分批处理并推送进度） */
export const IMPORT_BATCH_SIZE = 200;

/** 导入预览条数上限（完整数据驻主进程暂存区，渲染层只拿前 N 条预览） */
export const IMPORT_PREVIEW_LIMIT = 50;

/** 默认每道题的预估用时（秒），组卷 totalTimeEstimate 兜底值 */
export const DEFAULT_SECONDS_PER_QUESTION = 60;

/** 倒计时最低 2 分钟（提示词 4：倒计时最低 2 分钟，超时后继续计时） */
export const MIN_COUNTDOWN_SECONDS = 120;

/** 组卷默认避重窗口（天）：排除过去 30 天内出现在练习中的题目 */
export const DEFAULT_EXCLUDE_RECENT_DAYS = 30;

/** 同一 sub_module 在模块均衡组卷中允许的最大占比 */
export const MAX_SUB_MODULE_RATIO = 0.4;

/** 薄弱诊断阈值（提示词 6） */
export const WEAK_ACCURACY_THRESHOLD = 0.6;
export const WATCH_ACCURACY_THRESHOLD = 0.75;
export const SLOW_TIME_FACTOR = 1.3;

/** 弱项强化组卷权重下限（提示词 5：weight = max(0.1, 1 - (accuracy - 0.5))） */
export const MIN_WEAKNESS_WEIGHT = 0.1;

/** 弱项强化样本量下限：作答数低于该值的模块正确率噪声大，组卷权重按样本量线性降权 */
export const WEAK_MIN_SAMPLE = 5;

/** 专题练习默认题量区间 */
export const DRILL_MIN_QUESTIONS = 10;
export const DRILL_MAX_QUESTIONS = 20;

/** AI 请求默认超时（毫秒）与重试上限（提示词 7：超时 30s，重试上限 1 次） */
export const AI_TIMEOUT_MS = 30_000;
export const AI_MAX_RETRIES = 1;

/** 各 AI 服务商默认 Base URL */
export const AI_DEFAULT_BASE_URLS: Record<string, string> = {
  openai_compatible: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  ollama: 'http://localhost:11434/v1'
};

/** app_kv 中 appearance 设置的键 */
export const KV_KEY_APPEARANCE = 'appearance';
/** 启动时是否自动导入内置内容包（'1' = 开启；缺省关闭）。关闭后仍可在设置页手动导入。 */
export const KV_KEY_AUTO_IMPORT_BUNDLED = 'ui.autoImportBundled';
/** 做题页题目下方是否显示「做题思路 / 笔记」折叠面板（'0' = 关闭；缺省开启）。 */
export const KV_KEY_SHOW_QUESTION_NOTES = 'ui.showQuestionNotes';
/** 专项练习「自定义做题设置」（题量 / 年份 / 难度 / 做题模式） */
export const KV_KEY_CUSTOM_PRACTICE = 'ui.customPractice';
/** app_kv 中 AI 配置的键 */
export const KV_KEY_AI_CONFIG = 'ai.config';
export const KV_KEY_AI_KEY_ENC = 'ai.apiKey.enc';
/** 按 provider + endpoint origin 保存的密钥表（JSON）；旧单键仅用于迁移 */
export const KV_KEY_AI_KEYS = 'ai.apiKeys';
/** 草稿纸笔迹键前缀（draft:{sessionId}） */
export const KV_KEY_DRAFT_PREFIX = 'draft:';
/** 申论材料高亮键前缀（essay:highlights:{questionId}） */
export const KV_KEY_HIGHLIGHT_PREFIX = 'essay:highlights:';

/** 题库内容包：仓库配置 / 加密令牌 / 已导入版本状态键 */
export const KV_KEY_CONTENT_REPO_CONFIG = 'content.repo.config';
export const KV_KEY_CONTENT_REPO_TOKEN_ENC = 'content.repo.token.enc';
export const KV_KEY_CONTENT_PACK_PREFIX = 'content.pack.';
/** 仓库配置独立小文件（放在 userData，数据库损坏时仍可读取以从私有仓库恢复） */
export const CONTENT_REPO_CONFIG_FILE = 'content-repo.json';
/** 内置内容包目录名（安装包 resources/content-packs） */
export const CONTENT_PACK_DIR_NAME = 'content-packs';
/** 开发态内置内容包目录（题库内构建缓存；打包时由 electron-builder 复制到 resources/content-packs） */
export const DEV_CONTENT_PACK_DIR_NAME = '历年试卷/题库/.build/发布包';

/** 选项字母序列 */
export const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;

/** 难度标签 */
export const DIFFICULTY_LABELS: Record<number, string> = {
  1: '极易',
  2: '较易',
  3: '中等',
  4: '较难',
  5: '极难'
};

/* ==== 枚举常量与中文标签的统一出口（转引自 types.ts，UI 统一从本文件导入） ==== */
export {
  QUESTION_TYPES,
  EXAM_MODULES,
  XINGCE_MODULES,
  SHENLUN_MODULES,
  COGNITIVE_LEVELS,
  SESSION_MODES,
  COMPOSE_MODES,
  ERROR_REASON_TAGS,
  NOTE_TARGET_TYPES,
  AI_PROVIDERS,
  WEAK_PRIORITIES,
  IMPORT_STRATEGIES,
  DRILL_STATUSES,
  SCOPE_ORDERS,
  PAPER_MODULE_ORDER,
  QUESTION_TYPE_LABELS,
  EXAM_MODULE_LABELS,
  EXAM_MODULE_DESCRIPTIONS,
  COGNITIVE_LEVEL_LABELS,
  SESSION_MODE_LABELS,
  COMPOSE_MODE_LABELS,
  AI_PROVIDER_LABELS,
  SCOPE_ORDER_LABELS
} from './types';
