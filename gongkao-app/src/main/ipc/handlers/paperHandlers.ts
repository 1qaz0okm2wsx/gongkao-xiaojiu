/**
 * ipc/handlers/paperHandlers.ts — 试卷详情 / 原卷 PDF。
 *
 * 试卷与题目在数据库中是「多对多 + 卷面顺序」：这里只读 paper_questions，
 * 不在渲染层按 source 猜题序；详情打开时若发现缺题，先从项目内源 JSON 补回。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { shell } from 'electron';
import type { IpcContract } from '../contract';
import type { PaperDetail, PaperDetailQuestion, PaperChapter, PaperSourceSummary } from '@shared/types';
import { EXAM_MODULE_LABELS, PAPER_MODULE_ORDER } from '@shared/types';
import { getDb } from '@main/db/client';
import { paperSources } from '@main/services/analytics';
import { inspectPaperQuestionFields, resolvePaperPdf } from '@main/services/sourceLibraryService';
import { syncPersonalPaper } from '@main/services/personalDataService';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

interface LinkedRow {
  question_id: string;
  section_index: number;
  question_number: number;
  type: string;
  stem: string;
  difficulty: number;
  has_images: number;
  answered: number;
  last_correct: number | null;
}

function parseChapters(raw: string | null): PaperChapter[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PaperChapter[]) : [];
  } catch {
    return [];
  }
}

interface SyntheticPaperRow {
  id: string;
  type: string;
  stem: string;
  module: string;
  difficulty: number;
  has_images: number;
  created_at: number;
  answered: number;
  last_correct: number | null;
}

/**
 * P2-65：按 source 聚合的合成试卷（id = `source:<source>`）没有 papers/paper_questions 行。
 * 详情直接按来源列题，顺序与 paper:startSource 的 source 回退分支保持一致。
 */
function syntheticPaperDetail(
  ctx: ReturnType<typeof getDb>,
  summary: PaperSourceSummary
): PaperDetail {
  const order = new Map<string, number>(PAPER_MODULE_ORDER.map((m, i) => [m, i]));
  const rows = ctx.raw
    .prepare(
      `SELECT q.id AS id, q.type AS type, q.stem AS stem, q.module AS module,
              q.difficulty AS difficulty, q.has_images AS has_images, q.created_at AS created_at,
              CASE WHEN qlo.question_id IS NULL THEN 0 ELSE 1 END AS answered,
              qlo.is_correct AS last_correct
       FROM questions q
       LEFT JOIN question_latest_outcome qlo ON qlo.question_id = q.id
       WHERE q.source = ?`
    )
    .all(summary.source) as SyntheticPaperRow[];
  rows.sort(
    (a, b) =>
      (order.get(a.module) ?? 99) - (order.get(b.module) ?? 99) ||
      a.created_at - b.created_at ||
      a.id.localeCompare(b.id)
  );
  const questions: PaperDetailQuestion[] = rows.map((row, index) => ({
    questionId: row.id,
    questionNumber: index + 1,
    sectionIndex: 0,
    sectionName:
      EXAM_MODULE_LABELS[row.module as keyof typeof EXAM_MODULE_LABELS] ?? '未分类',
    type: row.type as PaperDetailQuestion['type'],
    stem: row.stem.length > 160 ? `${row.stem.slice(0, 160)}…` : row.stem,
    difficulty: row.difficulty,
    hasImages: row.has_images === 1,
    answered: row.answered === 1,
    lastCorrect: row.last_correct === null ? null : row.last_correct === 1
  }));
  const linked = questions.length;
  const missing = Math.max(0, summary.questionCount - linked);
  return {
    paper: { ...summary, chapters: [], pdfAvailable: false },
    questions,
    integrity: {
      expected: summary.questionCount,
      linked,
      missing,
      repaired: 0,
      message: missing > 0 ? `按来源统计 ${summary.questionCount} 题，当前只找到 ${linked} 题` : null
    }
  };
}

export const paperHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  'paper:detail': (payload) => {
    const ctx = getDb();
    // 详情是只读接口：只统计卷面题位，不补题、不回源下载图片、不写修复日志。
    // 修复只在「开始整卷练习」时发生；缺题会在详情里明确提示。
    const summary = paperSources(ctx).find((p) => p.id === payload.paperId);
    if (summary === undefined) throw new Error(`试卷不存在：${payload.paperId}`);
    if (summary.id.startsWith('source:')) {
      // P2-65：按 source 聚合的合成条目没有 papers/paper_questions 行，直接按来源取题
      //（顺序与 paper:startSource 的 source 回退分支一致：模块顺序 → 创建时间）。
      return syntheticPaperDetail(ctx, summary);
    }

    const rows = ctx.raw
      .prepare(
        `SELECT pq.question_id AS question_id,
                pq.section_index AS section_index,
                pq.question_number AS question_number,
                q.type AS type,
                q.stem AS stem,
                q.difficulty AS difficulty,
                q.has_images AS has_images,
                CASE WHEN qlo.question_id IS NULL THEN 0 ELSE 1 END AS answered,
                qlo.is_correct AS last_correct
         FROM paper_questions pq
         JOIN questions q ON q.id = pq.question_id
         LEFT JOIN question_latest_outcome qlo ON qlo.question_id = q.id
         WHERE pq.paper_id = ?
         ORDER BY pq.section_index, pq.question_number`
      )
      .all(payload.paperId) as LinkedRow[];

    const paperRow = ctx.raw
      .prepare('SELECT chapters FROM papers WHERE id = ?')
      .get(payload.paperId) as { chapters: string | null } | undefined;
    const chapters = paperRow === undefined ? [] : parseChapters(paperRow.chapters);

    const questions: PaperDetailQuestion[] = rows.map((row) => {
      const chapter = chapters[row.section_index];
      return {
        questionId: row.question_id,
        questionNumber: row.question_number,
        sectionIndex: row.section_index,
        sectionName: chapter?.name ?? '未分类',
        type: row.type as PaperDetailQuestion['type'],
        stem: row.stem.length > 160 ? `${row.stem.slice(0, 160)}…` : row.stem,
        difficulty: row.difficulty,
        hasImages: row.has_images === 1,
        answered: row.answered === 1,
        lastCorrect: row.last_correct === null ? null : row.last_correct === 1
      };
    });

    const linked = questions.length;
    const missing = Math.max(0, summary.questionCount - linked);
    const fieldCheck = inspectPaperQuestionFields(ctx, payload.paperId);
    const detail: PaperDetail = {
      // 只在 PDF 真实存在时保留入口；源题库已不保留原卷 PDF，不能让界面显示一个必然失败的按钮。
      paper: { ...summary, pdfAvailable: resolvePaperPdf(ctx, payload.paperId) !== null },
      questions,
      integrity: {
        expected: summary.questionCount,
        linked,
        missing,
        repaired: 0,
        message:
          missing > 0
            ? `卷面还缺 ${missing} 题，开始练习时会尝试从源数据补回`
            : fieldCheck.message
      }
    };
    // 点击打开试卷时就把个人数据 JSON 落到桌面 gongkao-xiaojiu（按题库目录镜像）。
    // 写盘失败不影响只读详情，错误只写主进程日志。
    try {
      syncPersonalPaper(ctx, payload.paperId);
    } catch (error) {
      console.warn('[personal] sync on detail failed:', error);
    }
    return detail;
  },

  'paper:openPdf': async (payload) => {
    const ctx = getDb();
    const file = resolvePaperPdf(ctx, payload.paperId);
    if (file === null) {
      return {
        opened: false,
        path: null,
        error: '这套卷没有可用的原卷 PDF（源题库目录未配置或 PDF 文件不存在）'
      };
    }
    const error = await shell.openPath(file);
    return { opened: error === '', path: file, error: error === '' ? null : error };
  }
};
