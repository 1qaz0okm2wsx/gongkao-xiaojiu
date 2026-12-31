/**
 * ipc/handlers/contentHandlers.ts — AI / 笔记 / 申论 handler（提示词 7/8）+
 * 题库内容包校验/导入与数据库恢复 handler。
 * AI 请求都是 async：失败时优雅降级为 ok=false + 原因，绝不抛出未处理异常。
 * 内容包导入通过 event.sender.send('content:progress', ...) 推送进度。
 */
import type { IpcMainInvokeEvent } from 'electron';
import { app, dialog } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ContentImportResult, ContentPackState, ContentProgress } from '@shared/types';
import { CONTENT_REPO_CONFIG_FILE } from '@shared/constants';
import { hasAnswerValue } from '@shared/text';
import type { IpcContract } from '../contract';
import { getDb, resolveDatabasePath } from '@main/db/client';
import type { DbContext } from '@main/db/client';
import { restoreDatabaseFromFile } from '@main/services/dbRestore';
import {
  beginContentOperation,
  ensureBundledContentPacks,
  ensureProvenanceBackfill,
  getBundledPackView,
  getBundledPackViews,
  bundledPacksNeedImport,
  getImportedPackStates,
  isBundledImportRunning,
  isContentLockHeld,
  getLastPackState,
  importOrRecoverFromAllBundledPacks,
  importOrRecoverFromPackDirectory,
  requestContentCancel
} from '@main/services/contentPackService';
import { importShenlunSourcePaper, listShenlunSourcePapers } from '@main/services/sourceLibraryService';
import { probeDatabaseHealth } from '@main/services/recoveryService';
import {
  cancelActiveAiRequests,
  diagnose,
  explainQuestion,
  getAiConfigView,
  saveAiConfig
} from '@main/services/aiService';
import { errorDistribution, moduleSummary } from '@main/services/analytics';
import { listSessions } from '@main/services/sessionService';
import { deleteNotes, getNote, listNotes, noteToMarkdown, saveNote, buildNotesZipBuffer, listAllNotes } from '@main/services/notesService';
import {
  evaluateDraft,
  getDraft,
  getHighlights,
  listDraftMetas,
  saveDraft,
  saveHighlights
} from '@main/services/essayService';
import { getQuestionDetail } from '@main/services/questionService';
import {
  schedulePersonalSync,
  syncPersonalPaper
} from '@main/services/personalDataService';
import { resetUserDataRuntimeState, scheduleUserDataExport } from '@main/services/userDataService';

type Handler<K extends keyof IpcContract> = (
  payload: IpcContract[K]['req'],
  event: IpcMainInvokeEvent
) => Promise<IpcContract[K]['res']> | IpcContract[K]['res'];

/**
 * 溯源回填可能在首次导入后逐题 UPDATE 近万行，同步跑会卡住状态查询。
 * 放到下一轮事件循环执行；包级 app_kv 标记保证完成一次后不再重跑。
 */
let provenanceBackfillScheduled = false;
function scheduleProvenanceBackfill(ctx: DbContext): void {
  if (provenanceBackfillScheduled) return;
  provenanceBackfillScheduled = true;
  const timer = setTimeout(() => {
    provenanceBackfillScheduled = false;
    try {
      ensureProvenanceBackfill(ctx);
    } catch (error) {
      console.warn('[content] provenance backfill 失败（下次状态查询会重试）:', error);
    }
  }, 50);
  timer.unref?.();
}

/** content:progress 发送器：渲染进程已销毁时静默忽略，不中断主进程导入 */
function contentProgressSender(event: IpcMainInvokeEvent): (progress: ContentProgress) => void {
  return (progress) => {
    try {
      if (event.sender.isDestroyed()) return;
      event.sender.send('content:progress', progress);
    } catch {
      // 窗口关闭 / 无 renderer 时不影响导入
    }
  };
}

/**
 * 题目笔记变化后立即镜像到桌面个人数据：
 * - 所属历年试卷 JSON 内的 note 字段同步更新；
 * - 错题/收藏/笔记三个集合 JSON 一起重建。
 * 个人数据写入失败只记日志，绝不影响笔记本身保存。
 */
function syncPersonalAfterNote(targetId: string | undefined): void {
  if (targetId === undefined || targetId === '') return;
  const ctx = getDb();
  try {
    const paper = ctx.raw
      .prepare('SELECT paper_id FROM paper_questions WHERE question_id = ? LIMIT 1')
      .get(targetId) as { paper_id: string } | undefined;
    if (paper !== undefined) syncPersonalPaper(ctx, paper.paper_id);
  } catch (error) {
    console.warn('[personal] note paper sync failed:', error);
  }
  schedulePersonalSync(ctx);
}

/**
 * 聚合多包导入结果：渲染层/APP 只能看到一个 result 时，任何后续包的失败或取消
 * 都不能被第一个包的成功掩盖（旧实现 find(imported>0) 会把失败包隐藏）。
 *
 * 失败条目的包归属：`ContentImportResult.failures` 的既有契约是 `string[]`，
 * 内容包里每条失败形如「shard-0001.json 第 3 题：题干为空」，只带分片、不带包，
 * 而多包聚合时 packId/version 被逗号拼成一串，用户看到「已取消 / 有 N 道题失败」
 * 时无法判断是**哪一包**出的问题。此处把 `[packId@version]` 前缀补进每条失败文本：
 * - 纯展示用途，不改变失败条目的类型与既有字段语义（仍是 string[]，仍可 join 展示）；
 * - 渲染层四个消费点（ContentPackPanel / ContentRepoPanel / RecoveryPage / App.tsx）
 *   都是 `failures.slice(...).join('；')`，无需改动即可显示包名；
 * - 不参与任何导入判定逻辑（写库、重试、失败计数都只看数组长度）。
 * 注：若要改成结构化对象（{packId, version, shard, reason}），需要同时改
 * shared/types.ts 的 ContentImportResult 与四个渲染层消费点，超出本任务范围。
 */
function aggregateContentResults(
  results: readonly ContentImportResult[]
): ContentImportResult | null {
  if (results.length === 0) return null;
  const failures = results.flatMap((result) => {
    const own = result.failures ?? [];
    if (own.length === 0) return [];
    // version 为空（旧包/手工构造）时只显示 packId，不留一个空荡荡的 '@'
    const packLabel =
      result.version.trim() === ''
        ? result.packId
        : `${result.packId}@${result.version}`;
    return own.map((failure) => `[${packLabel}] ${failure}`);
  });
  return {
    packId: results.map((result) => result.packId).join(','),
    version: results.map((result) => result.version).join(','),
    imported: results.reduce((sum, result) => sum + result.imported, 0),
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    total: results.reduce((sum, result) => sum + result.total, 0),
    cancelled: results.some((result) => result.cancelled),
    ...(failures.length > 0 ? { failures } : {})
  };
}

/**
 * 私有仓库是否已配置：读取 userData/content-repo.json 并检查 token 字段非空。
 * 这里不 import contentRepoService（该文件可能尚未创建），且数据库损坏时仍可安全判断。
 */
function isContentRepoConfigured(): boolean {
  try {
    const configPath = path.join(app.getPath('userData'), CONTENT_REPO_CONFIG_FILE);
    if (!existsSync(configPath)) return false;
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    // 真实配置把密文存在 tokenEnc 字符串里；任意非空对象不算已配置，
    // 避免坏配置让设置页误显示「已配置」。
    for (const key of ['tokenEnc', 'tokenCipher', 'accessToken', 'token']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export const contentHandlers: Partial<{
  [K in keyof IpcContract]: Handler<K>;
}> = {
  /* ============================== AI ============================== */

  'ai:getConfig': () => {
    return { config: getAiConfigView(getDb()) };
  },

  'ai:setConfig': (payload) => {
    const ctx = getDb();
    saveAiConfig(ctx, payload);
    scheduleUserDataExport(ctx, 1500, { collections: ['settings'] });
    return { ok: true };
  },

  'ai:diagnose': async (payload) => {
    const ctx = getDb();
    const summaries = moduleSummary(ctx, payload.days);
    const errors = errorDistribution(ctx, payload.days);
    const sessions = listSessions(ctx, 1, 10).items;
    const result = await diagnose(ctx, summaries, errors, sessions);
    scheduleUserDataExport(ctx, 1500, { collections: ['ai-analyses'] });
    return result;
  },

  'ai:cancel': () => {
    cancelActiveAiRequests();
    return { ok: true };
  },

  'ai:explainQuestion': async (payload) => {
    const ctx = getDb();
    const detail = getQuestionDetail(ctx, payload.questionId);
    if (detail === null) throw new Error(`题目不存在: ${payload.questionId}`);
    // P0-4 输入校验：渲染层传入的 userAnswer/isCorrect 不可信（可伪造从未发生的作答）。
    // 若数据库中存在该题的作答记录，一律以服务端数据为准；仅当从未作答时才采用渲染层传入值
    // （覆盖「正在做题页面、尚未落库就点 AI 讲解」的场景）。
    // records 含仅浏览记录；AI 讲解必须取最近一条「真实作答」，否则会被空浏览记录遮蔽。
    // 指定 sessionId 时只看当前会话：二刷未提交的新答案不能被历史会话的旧答案覆盖。
    const isRealAttempt = (record: (typeof detail.records)[number]): boolean =>
      record.isCorrect !== null || hasAnswerValue(record.userAnswer);
    const latest =
      payload.sessionId !== undefined
        ? detail.records.find(
            (record) => record.sessionId === payload.sessionId && isRealAttempt(record)
          )
        : detail.records.find(isRealAttempt);
    const userAnswer = latest !== undefined ? latest.userAnswer : payload.userAnswer;
    const isCorrect = latest !== undefined ? latest.isCorrect : payload.isCorrect;
    const result = await explainQuestion(ctx, detail.question, userAnswer, isCorrect);
    scheduleUserDataExport(ctx, 1500, { collections: ['ai-analyses'] });
    return result;
  },

  'ai:analysisHistory': (payload) => {
    const ctx = getDb();
    const start = (payload.page - 1) * payload.pageSize;
    const total = (
      ctx.raw.prepare('SELECT COUNT(*) AS c FROM ai_analyses').get() as { c: number } | undefined
    )?.c ?? 0;
    // 只取当前页：此前把全部分析记录读进内存再排序，历史多了会明显卡顿。
    const rows = ctx.raw
      .prepare(
        `SELECT id, scope, output_markdown AS outputMarkdown, model_used AS modelUsed,
                created_at AS createdAt
         FROM ai_analyses ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(payload.pageSize, start) as Array<{
      id: string;
      scope: string;
      outputMarkdown: string;
      modelUsed: string;
      createdAt: number;
    }>;
    const items = rows.map((row) => ({
      ...row,
      scope: row.scope as 'session' | 'module' | 'global'
    }));
    return { items, total, page: payload.page, pageSize: payload.pageSize };
  },

  /* ============================== 笔记 ============================== */

  'notes:list': (payload) => {
    return listNotes(getDb(), payload);
  },

  'notes:get': (payload) => {
    const note = getNote(getDb(), payload.id);
    if (note === null) throw new Error(`笔记不存在: ${payload.id}`);
    return { note };
  },

  'notes:save': (payload) => {
    const ctx = getDb();
    const result = { id: saveNote(ctx, payload) };
    if (payload.targetType === 'question') syncPersonalAfterNote(payload.targetId);
    scheduleUserDataExport(ctx, 1500, { collections: ['notes'] });
    return result;
  },

  'notes:delete': (payload) => {
    const ctx = getDb();
    const targetIds = ctx.raw
      .prepare(
        `SELECT DISTINCT target_id AS targetId FROM notes
         WHERE target_type = 'question' AND id IN (${payload.ids.map(() => '?').join(',')})`
      )
      .all(...payload.ids) as Array<{ targetId: string | null }>;
    const result = { deleted: deleteNotes(ctx, payload.ids) };
    for (const row of targetIds) {
      if (row.targetId !== null) syncPersonalAfterNote(row.targetId);
    }
    scheduleUserDataExport(ctx, 1500, { collections: ['notes'] });
    return result;
  },

  'notes:export': async (payload) => {
    const note = getNote(getDb(), payload.id);
    if (note === null) throw new Error(`笔记不存在: ${payload.id}`);
    const result = await dialog.showSaveDialog({
      title: '导出笔记为 Markdown',
      defaultPath: `${note.title.length > 0 ? note.title : '笔记'}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    });
    const filePath = result.filePath;
    if (result.canceled || filePath === undefined) {
      return { savedPath: null };
    }
    // P2-58：单篇导出与批量 zip 共用同一套 front-matter 格式
    writeFileSync(filePath, noteToMarkdown(note), 'utf-8');
    return { savedPath: filePath };
  },

  'notes:exportAll': async () => {
    const all = listAllNotes(getDb());
    if (all.length === 0) throw new Error('还没有笔记可导出');
    const buffer = await buildNotesZipBuffer(all);
    const result = await dialog.showSaveDialog({
      title: '批量导出笔记为 Zip',
      defaultPath: `笔记导出-${new Date().toISOString().slice(0, 10)}.zip`,
      filters: [{ name: 'Zip', extensions: ['zip'] }]
    });
    if (result.canceled || result.filePath === undefined) {
      return { count: all.length, savedPath: null };
    }
    writeFileSync(result.filePath, buffer);
    return { count: all.length, savedPath: result.filePath };
  },

  /* ============================== 申论 ============================== */

  'essay:saveDraft': (payload) => {
    const ctx = getDb();
    const draftId = saveDraft(
      ctx,
      payload.questionId,
      payload.draftContent,
      payload.selfAssessmentScore
    );
    scheduleUserDataExport(ctx, 1500, { collections: ['essay-drafts'] });
    return { draftId };
  },

  'essay:listDrafts': (payload) => {
    return { drafts: listDraftMetas(getDb(), payload.questionId) };
  },

  'essay:getDraft': (payload) => {
    const draft = getDraft(getDb(), payload.id);
    if (draft === null) throw new Error(`草稿不存在: ${payload.id}`);
    return { draft };
  },

  'essay:evaluate': async (payload) => {
    const ctx = getDb();
    const result = await evaluateDraft(ctx, payload.id);
    // evaluateDraft 在 ok 时会把 AI 反馈写回 essay_drafts.ai_feedback（essayService.ts:122），
    // 属于用户数据变更，必须与 essay:saveDraft 一样调度导出，否则在 1.5s 防抖窗口内
    // 退出且 flush 失败时，AI 反馈会随缓存重建而丢失。
    if (result.ok) scheduleUserDataExport(ctx, 1500, { collections: ['essay-drafts'] });
    return result;
  },

  'essay:getHighlights': (payload) => {
    return { highlights: getHighlights(getDb(), payload.questionId) };
  },

  'essay:saveHighlights': (payload) => {
    const ctx = getDb();
    saveHighlights(ctx, payload.questionId, payload.highlights);
    scheduleUserDataExport(ctx, 1500, { collections: ['settings'] });
    return { ok: true };
  },

  /* ============================== 内容包 / 数据库恢复 ============================== */

  'content:status': () => {
    const dbPath = resolveDatabasePath();
    const health = probeDatabaseHealth();
    let healthy = health.healthy;
    let error = health.error;
    let lastPack: ContentPackState | null = null;

    let ctxForStatus = null;
    if (healthy) {
      try {
        // 文件不存在时 getDb() 会完成首次建库（幂等）
        const ctx = getDb();
        ctxForStatus = ctx;
        // 内置包正在后台导入时不要做全量溯源回填：它会同步读完全部分片，
        // 把本来应该可点击的界面再次卡住。导入结束后异步补做，不阻塞本次 status 响应。
        if (!isBundledImportRunning()) scheduleProvenanceBackfill(ctx);
        lastPack = getLastPackState(ctx);
      } catch (initError) {
        healthy = false;
        error = `数据库初始化失败：${
          initError instanceof Error ? initError.message : String(initError)
        }`;
        lastPack = null;
      }
    }

    return {
      status: {
        healthy,
        error,
        dbPath,
        bundledPack: getBundledPackView(),
        bundledPacks: getBundledPackViews(),
        importedPacks: ctxForStatus !== null ? getImportedPackStates(ctxForStatus) : [],
        bundledImportRunning: isBundledImportRunning(),
        bundledPacksNeedImport:
          ctxForStatus !== null ? bundledPacksNeedImport(ctxForStatus) : true,
        repoConfigured: isContentRepoConfigured(),
        lastPack
      }
    };
  },

  'content:ensureBundled': async (_payload, event) => {
    if (!probeDatabaseHealth().healthy) {
      throw new Error('数据库损坏，请使用恢复功能');
    }
    const results = await ensureBundledContentPacks(getDb(), contentProgressSender(event));
    return { result: aggregateContentResults(results), results };
  },

  'content:pickPack': async (_payload, event) => {
    if (isContentLockHeld()) {
      throw new Error('内置题库正在后台导入，请等待完成后再选择内容包');
    }
    const picked = await dialog.showOpenDialog({
      title: '选择题库内容包目录',
      properties: ['openDirectory']
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { result: null };
    }
    const dir = picked.filePaths[0];
    if (dir === undefined) return { result: null };

    const result = await importOrRecoverFromPackDirectory(dir, {
      source: 'directory',
      onProgress: contentProgressSender(event)
    });
    return { result };
  },

  'content:restoreFromBundle': async (_payload, event) => {
    // 新顶层操作：清除上一次「取消」遗留的标志，保证可以重试
    beginContentOperation();
    const results = await importOrRecoverFromAllBundledPacks({
      source: 'bundled',
      onProgress: contentProgressSender(event)
    });
    const result = aggregateContentResults(results);
    if (result === null) {
      throw new Error('安装包内未找到题库内容包');
    }
    return { result, results };
  },

  'shenlun:listPapers': () => ({ papers: listShenlunSourcePapers(getDb()) }),

  'shenlun:importPaper': (payload) => importShenlunSourcePaper(getDb(), payload.paperId),

  'content:cancel': () => {
    requestContentCancel();
    return { ok: true };
  },

  'recovery:restoreBackup': async () => {
    const picked = await dialog.showOpenDialog({
      title: '从本地备份恢复数据库',
      properties: ['openFile'],
      filters: [{ name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3'] }]
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { restored: false, dbPath: null };
    }
    const backupPath = picked.filePaths[0];
    if (backupPath === undefined) {
      return { restored: false, dbPath: null };
    }

    // 备份校验 / 安全副本 / 原子替换 / 重开与回滚都在 service 内完成，无需先 getDb。
    // S-6：恢复后进入「冲突待确认」状态（阻止自动导出覆盖桌面 user-data 真源）。
    resetUserDataRuntimeState();
    const restored = restoreDatabaseFromFile(
      { dbPath: resolveDatabasePath() },
      backupPath,
      { conflictReason: 'recovery-restore' }
    );
    return { restored: true, dbPath: restored.dbPath };
  }
};
