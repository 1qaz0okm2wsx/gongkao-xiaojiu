/**
 * services/contentPackLimits.ts — 内容包输入规模上限（S-10）。
 *
 * 内容包来自用户选择的目录 / GitHub 仓库，属于不可信输入：manifest 与分片在
 * readFileSync + JSON.parse 之前必须按字节数、数量上限做前置校验，避免一个超大或
 * 结构畸形的内容包把主进程堆打满（OOM 无法被 uncaughtException 捕获）。
 *
 * 数值远高于真实包（实测两个内置包合计 64 分片 / 9,434 题，单片 100–1000 题，manifest 约 1MB），
 * 同时可通过参数注入更小的上限做边界测试。
 */
export interface ContentPackLimits {
  /** manifest.json 字节上限 */
  maxManifestBytes: number;
  /** 单个分片文件字节上限 */
  maxShardBytes: number;
  /** 单份原卷 PDF 字节上限 */
  maxPdfBytes: number;
  /** 分片数量上限 */
  maxShards: number;
  /** 题量总上限（questionCount 与分片合计） */
  maxQuestions: number;
  /** 单分片 count 上限 */
  maxShardQuestions: number;
  /** 试卷数量上限（也是仓库下载 PDF 数量上限） */
  maxPapers: number;
  /** 单卷 questionIds 上限 */
  maxPaperQuestions: number;
  /** 单卷章节数上限 */
  maxPaperChapters: number;
}

export const DEFAULT_CONTENT_PACK_LIMITS: ContentPackLimits = {
  maxManifestBytes: 16 * 1024 * 1024,
  maxShardBytes: 64 * 1024 * 1024,
  maxPdfBytes: 64 * 1024 * 1024,
  maxShards: 1000,
  maxQuestions: 1_000_000,
  maxShardQuestions: 20_000,
  maxPapers: 10_000,
  maxPaperQuestions: 2_000,
  maxPaperChapters: 200
};

/** 把字节数格式化给人看（MB，一位小数） */
export function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
