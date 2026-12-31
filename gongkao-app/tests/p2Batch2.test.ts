/**
 * tests/p2Batch2.test.ts — P2 批次 2 回归（真实 SQLite / 真实导出导入 / 纯函数）。
 *
 * 覆盖：P2-8/14/62（源题库纯函数）、P2-20（增量失败回退全量）、P2-21（敏感键唯一来源）、
 * P2-48（已存在会话更新 + 作答 id 冲突）、P2-49（goals/overrides 分片恢复）、P2-50（既有数据检测）、
 * P2-51（paper_questions 章节还原）、P2-57（笔记+FTS 事务/重建/启动自愈）、P2-58（Markdown YAML 安全）、
 * P2-65（按 source 聚合的合成试卷详情）、P2-66（跳过作答计数告警）、P2-67（safeName 消歧 + 陈旧 staging 清理）。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';
import type { Note } from '@shared/types';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '',
    getVersion: () => 'test'
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openPath: vi.fn() }
}));

vi.mock('@main/services/contentPackService', () => ({
  getBundledPackDirectory: (): string | null => null
}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { saveAnswer, startSession } from '@main/services/sessionService';
import {
  getNote,
  listNotes,
  noteToMarkdown,
  rebuildNoteFtsIndex,
  saveNote
} from '@main/services/notesService';
import {
  ensureUserDataReady,
  exportAllUserData,
  flushScheduledUserDataExport,
  importAllUserData,
  isSensitiveKvKey,
  isUserDataDirty,
  markUserDataDirty,
  verifyUserDataExport
} from '@main/services/userDataService';
import {
  htmlToMarkdown,
  normalizeDifficulty,
  resolveSubModuleName
} from '@main/services/sourceLibraryService';
import { paperSources } from '@main/services/analytics';
import { paperHandlers } from '@main/ipc/handlers/paperHandlers';

let tmpDir = '';
let dbPath = '';
let personalDir = '';

function freshEnv(): void {
  closeDb();
  if (tmpDir !== '') rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-p2b2-'));
  dbPath = path.join(tmpDir, 'cache.db');
  personalDir = path.join(tmpDir, 'personal');
  process.env['GONGKAO_DB_PATH'] = dbPath;
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
}

function cleanupEnv(): void {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  if (tmpDir !== '') rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = '';
}

const userDataDir = (): string => path.join(personalDir, 'user-data');

function choiceReq(stem: string, source = '批次二测试'): SaveQuestionReq {
  return {
    id: undefined,
    stem,
    type: 'single_choice',
    options: { A: '甲', B: '乙', C: '丙', D: '丁' },
    correctAnswer: ['A'],
    explanation: '解析',
    module: 'quantitative',
    subModule: '数量关系',
    difficulty: 3,
    source,
    year: 2026,
    cognitiveLevel: 'understand',
    material: null,
    groupId: null,
    tags: []
  };
}

function makeQuestion(ctx: DbContext, stem: string, source = '批次二测试'): string {
  const saved = saveQuestion(ctx, choiceReq(stem, source));
  if (saved === 'duplicate') throw new Error('测试题意外重复');
  return saved.id;
}

function refreshManifestEntry(root: string, rel: string): void {
  const file = path.join(root, rel);
  const bytes = readFileSync(file);
  const manifestPath = path.join(root, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    files: Record<string, { sha256: string; bytes: number; count: number }>;
  };
  const entry = manifest.files[rel];
  if (entry === undefined) throw new Error(`manifest 缺少 ${rel}`);
  entry.bytes = bytes.length;
  entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
}

/* ============================== 源题库纯函数 ============================== */

describe('P2-8/14/62 源题库纯函数', () => {
  const stubAssets = {
    dataUri: (url: string): string =>
      `data:image/png;base64,${Buffer.from(url, 'utf8').toString('base64')}`
  };

  it('P2-62 htmlToMarkdown 连内容移除 script/style 与注释', () => {
    const out = htmlToMarkdown(
      '<p>前<script>alert("x")</script>后</p><style>.x{color:red}</style><!-- 隐藏注释 --><p><b>加粗</b> 文本</p>',
      stubAssets
    );
    expect(out).toBe('前后\n\n加粗 文本');
    expect(out).not.toContain('alert');
    expect(out).not.toContain('color:red');
    expect(out).not.toContain('隐藏注释');
  });

  it('P2-62 htmlToMarkdown 图片 src 转为 data URI，缺 src 抛错', () => {
    const url = 'https://img.example.com/a.png';
    const out = htmlToMarkdown(`<p>看图<img src="${url}">结束</p>`, stubAssets);
    expect(out).toBe(`看图\n\n![图片](${stubAssets.dataUri(url)})\n\n结束`);
    expect(() => htmlToMarkdown('<p><img alt="无 src"></p>', stubAssets)).toThrow(/缺少 src/);
  });

  it('P2-8 normalizeDifficulty 线性映射 1-5 并处理非法值', () => {
    const cases: Array<[unknown, number]> = [
      [1, 1],
      [2, 2],
      [3, 2],
      [4, 3],
      [5, 3],
      [6, 3],
      [7, 4],
      [8, 4],
      [9, 5],
      [10, 5],
      ['6', 3],
      [0, 3],
      [-2, 3],
      [null, 3],
      [undefined, 3],
      ['abc', 3]
    ];
    for (const [input, expected] of cases) {
      expect(normalizeDifficulty(input), `input=${String(input)}`).toBe(expected);
    }
  });

  it('P2-14 resolveSubModuleName 对空白/空串/非字符串回退章节名，否则 trim', () => {
    expect(resolveSubModuleName(' 主旨概括 ', '言语理解与表达')).toBe('主旨概括');
    expect(resolveSubModuleName('   ', '言语理解与表达')).toBe('言语理解与表达');
    expect(resolveSubModuleName('', '言语理解与表达')).toBe('言语理解与表达');
    expect(resolveSubModuleName(undefined, '数量关系')).toBe('数量关系');
    expect(resolveSubModuleName(null, '数量关系')).toBe('数量关系');
    expect(resolveSubModuleName(123, '判断推理')).toBe('判断推理');
  });
});

/* ============================== 笔记事务 / 重建 / 导出 ============================== */

describe('P2-57/58 笔记事务、FTS 自愈与 Markdown 转义', () => {
  beforeEach(freshEnv);
  afterEach(cleanupEnv);

  it('P2-58 noteToMarkdown 对含换行/冒号/前导特殊字符的标题加 YAML 安全引号', () => {
    const note: Note = {
      id: 'n1',
      targetType: 'question',
      targetId: 'q:1',
      title: '错因：\n- 列表: 1',
      contentMarkdown: '# 正文\n第一行',
      contentJson: null,
      createdAt: 1000,
      updatedAt: 2000
    };
    const md = noteToMarkdown(note);
    const lines = md.split('\n');
    expect(lines[0]).toBe('---');
    // front-matter 必须是 6 行（标题内的换行被 JSON 转义，不能把 front-matter 撑断）
    expect(lines[5]).toBe('---');
    expect(lines[1]).toBe(`title: ${JSON.stringify(note.title)}`);
    expect(lines[3]).toBe(`targetId: ${JSON.stringify('q:1')}`);
    expect(md).toContain('# 正文\n第一行');

    const normal: Note = { ...note, title: '错题：资料分析增速', targetId: 'q-1' };
    const normalMd = noteToMarkdown(normal);
    expect(normalMd).toContain('title: 错题：资料分析增速');
    expect(normalMd).toContain('targetId: q-1');

    const leadingDash: Note = { ...note, title: '- 开头', targetId: '' };
    expect(noteToMarkdown(leadingDash)).toContain('title: "- 开头"');
    expect(noteToMarkdown(leadingDash)).toContain('targetId: ""');
  });

  it('P2-57 saveNote 中 FTS 写入失败会回滚笔记行（新增与更新都不会半写）', () => {
    const ctx = getDb();
    const id = saveNote(ctx, {
      targetType: 'free',
      targetId: '',
      title: '原子笔记',
      contentMarkdown: '第一版内容',
      contentJson: undefined
    });
    const countNotes = (): number =>
      (ctx.raw.prepare('SELECT COUNT(*) AS c FROM notes').get() as { c: number }).c;
    expect(countNotes()).toBe(1);

    // FTS5 虚表不能建触发器：包一层 raw.prepare，让 FTS INSERT 在笔记行写入之后抛错
    const raw = ctx.raw;
    const originalPrepare = raw.prepare.bind(raw);
    const originalOwnPrepare = Object.getOwnPropertyDescriptor(raw, 'prepare');
    Object.defineProperty(raw, 'prepare', {
      configurable: true,
      writable: true,
      value: (sql: string) => {
        if (typeof sql === 'string' && sql.includes('INSERT INTO notes_fts')) {
          throw new Error('fts blocked by test');
        }
        return originalPrepare(sql);
      }
    });
    try {
      expect(() =>
        saveNote(ctx, {
          targetType: 'free',
          targetId: '',
          title: '应被回滚的新笔记',
          contentMarkdown: '不应留下',
          contentJson: undefined
        })
      ).toThrow(/fts blocked/);
      expect(countNotes()).toBe(1);
      expect(getNote(ctx, id)?.title).toBe('原子笔记');

      expect(() =>
        saveNote(ctx, {
          id,
          targetType: 'free',
          targetId: '',
          title: '新标题',
          contentMarkdown: '第二版内容',
          contentJson: undefined
        })
      ).toThrow(/fts blocked/);
      const after = getNote(ctx, id);
      expect(after?.title).toBe('原子笔记');
      expect(after?.contentMarkdown).toBe('第一版内容');
      const fts = ctx.raw
        .prepare('SELECT title, content FROM notes_fts WHERE note_id = ?')
        .get(id) as { title: string; content: string } | undefined;
      expect(fts?.title).toBe('原子笔记');
      expect(fts?.content).toBe('第一版内容');
    } finally {
      if (originalOwnPrepare === undefined) delete (raw as { prepare?: unknown }).prepare;
      else Object.defineProperty(raw, 'prepare', originalOwnPrepare);
    }
  });

  it('P2-57 rebuildNoteFtsIndex 与启动 initFts 行数对账可自愈缺失索引', () => {
    const ctx = getDb();
    saveNote(ctx, {
      targetType: 'free',
      targetId: '',
      title: '增长率笔记',
      contentMarkdown: '资料分析增长率计算公式',
      contentJson: undefined
    });
    ctx.raw.exec('DELETE FROM notes_fts');
    expect(rebuildNoteFtsIndex(ctx)).toBe(1);
    const rows = ctx.raw.prepare('SELECT COUNT(*) AS c FROM notes_fts').get() as { c: number };
    expect(rows.c).toBe(1);

    // 直接删掉 FTS 行后模拟重启：getDb → initFts 发现行数不一致并重建
    ctx.raw.exec('DELETE FROM notes_fts');
    closeDb();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const reopened = getDb();
      const ftsCount = reopened.raw
        .prepare('SELECT COUNT(*) AS c FROM notes_fts')
        .get() as { c: number };
      expect(ftsCount.c).toBe(1);
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('notes_fts 行数不一致'))).toBe(
        true
      );
      const found = listNotes(reopened, {
        page: 1,
        pageSize: 10,
        filters: { keyword: '增长率' }
      });
      expect(found.total).toBe(1);
      expect(found.items[0]?.title).toBe('增长率笔记');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/* ============================== user-data 恢复链路 ============================== */

describe('P2-20/21/48/49/50/51/66/67 user-data 导出导入', () => {
  beforeEach(freshEnv);
  afterEach(cleanupEnv);

  it('P2-21 isSensitiveKvKey 统一覆盖 token/secret/apiKey/password/内部状态键', () => {
    for (const key of [
      'ai.apiKey',
      'ai_api_key',
      'githubToken',
      'my-secret',
      'userPassword',
      'source.index.updatedAt',
      'source.provenance.foo',
      'content.pack.dir'
    ]) {
      expect(isSensitiveKvKey(key), key).toBe(true);
    }
    for (const key of ['theme', 'ai.model', 'essay:scratch:1', 'source.root']) {
      expect(isSensitiveKvKey(key), key).toBe(false);
    }
  });

  it('P2-50 只有 goals.json 而无 manifest 时 ensureUserDataReady 返回 failed（不当作空目录覆盖）', () => {
    const root = userDataDir();
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'goals.json'), JSON.stringify({ items: [{ id: 'default' }] }), 'utf8');
    const ctx = getDb();
    const ready = ensureUserDataReady(ctx);
    expect(ready.action).toBe('failed');
  });

  it('P2-49 goals 与 wrong-book-overrides 超过 2000 条写成分片目录，恢复时完整读回', () => {
    const ctx = getDb();
    const insertQ = ctx.raw.prepare(
      `INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
       VALUES (?, 'single_choice', ?, ?, 'verbal', ?, ?, ?)`
    );
    const insertOverride = ctx.raw.prepare(
      `INSERT INTO wrong_book_overrides (question_id, state, updated_at) VALUES (?, ?, ?)`
    );
    const insertGoal = ctx.raw.prepare(
      `INSERT INTO study_goals (id, target_score, module_targets, exam_date, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)`
    );
    const TOTAL = 2001;
    ctx.raw.transaction(() => {
      for (let i = 0; i < TOTAL; i += 1) {
        const id = `q-${String(i).padStart(4, '0')}`;
        insertQ.run(id, `批量题干 ${i}`, JSON.stringify(['A']), `fp-${id}`, 1000 + i, 1000 + i);
        insertOverride.run(id, i % 2 === 0 ? 'kept' : 'removed', 2000 + i);
      }
      for (let i = 0; i < 2005; i += 1) {
        insertGoal.run(
          `goal-${i}`,
          60 + (i % 30),
          JSON.stringify({ verbal: (i % 10) / 10 }),
          1000 + i,
          1000 + i
        );
      }
    })();

    const report = exportAllUserData(ctx);
    expect(report.counts['goals']).toBe(2005);
    expect(report.counts['wrongOverrides']).toBe(TOTAL);
    const root = userDataDir();
    expect(existsSync(path.join(root, 'goals'))).toBe(true);
    expect(existsSync(path.join(root, 'goals.json'))).toBe(false);
    expect(existsSync(path.join(root, 'wrong-book-overrides'))).toBe(true);
    expect(existsSync(path.join(root, 'wrong-book-overrides.json'))).toBe(false);
    expect(verifyUserDataExport().ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    const imported = importAllUserData(fresh);
    expect(imported.sessions).toBe(0);

    const goalCount = (
      fresh.raw.prepare('SELECT COUNT(*) AS c FROM study_goals').get() as { c: number }
    ).c;
    expect(goalCount).toBe(2005);
    const g0 = fresh.raw
      .prepare('SELECT target_score AS targetScore, module_targets AS moduleTargets FROM study_goals WHERE id = ?')
      .get('goal-0') as { targetScore: number; moduleTargets: string };
    expect(g0.targetScore).toBe(60);
    expect(JSON.parse(g0.moduleTargets)).toEqual({ verbal: 0 });

    const overrideCount = (
      fresh.raw.prepare('SELECT COUNT(*) AS c FROM wrong_book_overrides').get() as { c: number }
    ).c;
    expect(overrideCount).toBe(TOTAL);
    const stateOf = (id: string): string | undefined =>
      (
        fresh.raw
          .prepare('SELECT state FROM wrong_book_overrides WHERE question_id = ?')
          .get(id) as { state: string } | undefined
      )?.state;
    expect(stateOf('q-0000')).toBe('kept');
    expect(stateOf('q-0001')).toBe('removed');
    expect(stateOf('q-2000')).toBe('kept');
  });

  it('P2-20/67 增量导出中途失败回退全量修复一致性；陈旧 staging 目录被清理', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '增量恢复题');
    const s1 = startSession(ctx, {
      mode: 'paper',
      title: '会话一',
      questionIds: [qid],
      gradingMode: 'immediate'
    });
    saveAnswer(ctx, {
      sessionId: s1.sessionId,
      questionId: qid,
      userAnswer: 'A',
      timeSpentSeconds: 3,
      markedUncertain: false,
      markedFavorite: false
    });
    exportAllUserData(ctx);
    const root = userDataDir();
    const stale = path.join(personalDir, 'user-data.staging-999-1');
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, 'leftover.txt'), 'x', 'utf8');

    const s2 = startSession(ctx, {
      mode: 'paper',
      title: '会话二',
      questionIds: [qid],
      gradingMode: 'immediate'
    });
    // 用同名文件占住会话目录位置，让增量导出在写 s2 时失败
    writeFileSync(path.join(root, 'sessions', s2.sessionId), 'blocker', 'utf8');
    markUserDataDirty({ sessions: [s2.sessionId] });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => flushScheduledUserDataExport(ctx)).not.toThrow();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('回退全量导出'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
    expect(isUserDataDirty()).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(verifyUserDataExport().ok).toBe(true);
    const sessionDirs = readdirSync(path.join(root, 'sessions'), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          existsSync(path.join(root, 'sessions', entry.name, 'session.json'))
      )
      .map((entry) => entry.name);
    expect(sessionDirs).toContain(s1.sessionId);
    expect(sessionDirs).toContain(s2.sessionId);
    const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')) as {
      counts: Record<string, number>;
    };
    expect(manifest.counts['sessions']).toBe(2);
  });

  it('P2-67 safeName 对非法字符/截断 id 追加短 hash 消歧，恢复时保留原会话 id', () => {
    const ctx = getDb();
    const insert = ctx.raw.prepare(
      `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at) VALUES (?, 'paper', ?, '[]', 1)`
    );
    insert.run('a/b', '斜杠');
    insert.run('a:b', '冒号');
    exportAllUserData(ctx);
    const root = userDataDir();
    const dirs = readdirSync(path.join(root, 'sessions'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs).toHaveLength(2);
    expect(new Set(dirs).size).toBe(2);
    for (const dir of dirs) expect(dir).toMatch(/^a-b-[0-9a-f]{8}$/);
    expect(verifyUserDataExport().ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    const imported = importAllUserData(fresh);
    expect(imported.sessions).toBe(2);
    const ids = (
      fresh.raw.prepare('SELECT id FROM practice_sessions ORDER BY id').all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(ids).toEqual(['a/b', 'a:b']);
  });

  it('P2-48 导入时已存在会话按导出数据更新；作答 recordId 被占用则换新 UUID 不冲突', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '冲突测试题');
    const s1 = startSession(ctx, {
      mode: 'paper',
      title: '原会话',
      questionIds: [qid],
      gradingMode: 'immediate'
    });
    saveAnswer(ctx, {
      sessionId: s1.sessionId,
      questionId: qid,
      userAnswer: 'B',
      timeSpentSeconds: 7,
      markedUncertain: false,
      markedFavorite: false
    });
    exportAllUserData(ctx);
    const answersFile = path.join(userDataDir(), 'sessions', s1.sessionId, 'answers.json');
    const answersData = JSON.parse(readFileSync(answersFile, 'utf8')) as {
      items: Array<{ recordId: string }>;
    };
    const exportedAnswerId = answersData.items[0]?.recordId;
    if (exportedAnswerId === undefined) throw new Error('导出缺少作答记录');
    const fingerprint = (
      ctx.raw.prepare('SELECT fingerprint FROM questions WHERE id = ?').get(qid) as {
        fingerprint: string;
      }
    ).fingerprint;

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    const now = Date.now();
    fresh.raw
      .prepare(
        `INSERT INTO questions (id, type, stem, correct_answer, module, fingerprint, created_at, updated_at)
         VALUES (?, 'single_choice', ?, ?, 'quantitative', ?, ?, ?)`
      )
      .run(qid, '冲突测试题', JSON.stringify(['A']), fingerprint, now, now);
    fresh.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at) VALUES (?, 'paper', ?, '[]', 1)`
      )
      .run('other-session', '其它会话');
    fresh.raw
      .prepare(
        `INSERT INTO answer_records
          (id, session_id, question_id, user_answer, is_correct, time_spent_seconds,
           marked_uncertain, marked_favorite, redo_count, answered_at)
         VALUES (?, 'other-session', ?, ?, 1, 1, 0, 0, 0, 1)`
      )
      .run(exportedAnswerId, qid, JSON.stringify('A'));
    fresh.raw
      .prepare(
        `INSERT INTO practice_sessions (id, mode, title, question_ids, started_at) VALUES (?, 'paper', ?, '[]', 1)`
      )
      .run(s1.sessionId, '陈旧标题');

    const imported = importAllUserData(fresh);
    expect(imported.answers).toBe(1);

    const sessionRow = fresh.raw
      .prepare(
        'SELECT title, question_ids AS questionIds, total_questions AS totalQuestions, answered_count AS answeredCount FROM practice_sessions WHERE id = ?'
      )
      .get(s1.sessionId) as {
      title: string;
      questionIds: string;
      totalQuestions: number;
      answeredCount: number;
    };
    expect(sessionRow.title).toBe('原会话');
    expect(JSON.parse(sessionRow.questionIds)).toContain(qid);
    expect(sessionRow.answeredCount).toBe(1);

    const importedAnswers = fresh.raw
      .prepare('SELECT id, user_answer AS userAnswer, is_correct AS isCorrect FROM answer_records WHERE session_id = ?')
      .all(s1.sessionId) as Array<{ id: string; userAnswer: string; isCorrect: number }>;
    expect(importedAnswers).toHaveLength(1);
    expect(importedAnswers[0]?.id).not.toBe(exportedAnswerId);
    expect(JSON.parse(importedAnswers[0]?.userAnswer ?? 'null')).toBe('B');
    expect(importedAnswers[0]?.isCorrect).toBe(0);

    const occupied = fresh.raw
      .prepare('SELECT session_id AS sessionId FROM answer_records WHERE id = ?')
      .get(exportedAnswerId) as { sessionId: string } | undefined;
    expect(occupied?.sessionId).toBe('other-session');
  });

  it('P2-51 恢复会话时按 chapters 题量还原 paper_questions 的 section_index / question_number', () => {
    const ctx = getDb();
    const q1 = makeQuestion(ctx, '章节题一');
    const q2 = makeQuestion(ctx, '章节题二');
    const q3 = makeQuestion(ctx, '章节题三');
    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO papers
          (id, source, year, region, exam_type, variant, difficulty, question_count,
           image_question_count, chapters, created_at, updated_at)
         VALUES (?, ?, 2026, '国考', '国考', '', 3, 3, 0, ?, ?, ?)`
      )
      .run(
        'paper-sec',
        '章节测试卷',
        JSON.stringify([
          { name: '常识判断', questionCount: 1 },
          { name: '言语理解与表达', questionCount: 2 }
        ]),
        now,
        now
      );
    startSession(ctx, {
      mode: 'paper',
      title: '章节会话',
      questionIds: [q1, q2, q3],
      paperConfig: { mode: 'real_paper', source: '章节测试卷' },
      gradingMode: 'deferred'
    });
    exportAllUserData(ctx);

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    importAllUserData(fresh);
    const paper = fresh.raw
      .prepare('SELECT id, chapters FROM papers WHERE source = ?')
      .get('章节测试卷') as { id: string; chapters: string } | undefined;
    expect(paper).toBeDefined();
    expect(JSON.parse(paper?.chapters ?? '[]')).toHaveLength(2);
    const rows = fresh.raw
      .prepare(
        'SELECT question_id AS questionId, section_index AS sectionIndex, question_number AS questionNumber FROM paper_questions WHERE paper_id = ?'
      )
      .all(paper?.id ?? '') as Array<{
      questionId: string;
      sectionIndex: number;
      questionNumber: number;
    }>;
    const byQ = new Map(rows.map((row) => [row.questionId, row] as const));
    expect(byQ.get(q1)).toEqual({ questionId: q1, sectionIndex: 0, questionNumber: 1 });
    expect(byQ.get(q2)).toEqual({ questionId: q2, sectionIndex: 1, questionNumber: 2 });
    expect(byQ.get(q3)).toEqual({ questionId: q3, sectionIndex: 1, questionNumber: 3 });
  });

  it('P2-66 无法映射题目的作答不再静默丢弃：跳过并输出计数告警', () => {
    const ctx = getDb();
    const qid = makeQuestion(ctx, '告警测试题');
    const s = startSession(ctx, {
      mode: 'paper',
      title: '告警会话',
      questionIds: [qid],
      gradingMode: 'immediate'
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qid,
      userAnswer: 'A',
      timeSpentSeconds: 2,
      markedUncertain: false,
      markedFavorite: false
    });
    exportAllUserData(ctx);
    const root = userDataDir();
    const rel = `sessions/${s.sessionId}/answers.json`;
    const file = path.join(root, rel);
    const data = JSON.parse(readFileSync(file, 'utf8')) as {
      items: Array<Record<string, unknown>>;
    };
    const item = data.items[0];
    if (item === undefined) throw new Error('导出缺少作答');
    item['questionKey'] = 'id:missing';
    delete item['questionId'];
    writeFileSync(file, JSON.stringify(data), 'utf8');
    refreshManifestEntry(root, rel);
    expect(verifyUserDataExport().ok).toBe(true);

    closeDb();
    rmSync(dbPath, { force: true });
    const fresh = getDb();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const imported = importAllUserData(fresh);
      expect(imported.sessions).toBe(1);
      expect(imported.answers).toBe(0);
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0]).includes('跳过 1 条无法映射题目的作答')
        )
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

/* ============================== P2-65 合成试卷详情 ============================== */

describe('P2-65 按 source 聚合的合成试卷', () => {
  beforeEach(freshEnv);
  afterEach(cleanupEnv);

  it('合成条目有稳定 id（source:<source>），paper:detail 返回该来源的真实题目', async () => {
    const ctx = getDb();
    const q1 = makeQuestion(ctx, '合成来源题一', '我的手工来源');
    const q2 = makeQuestion(ctx, '合成来源题二', '我的手工来源');
    const synthetic = paperSources(ctx).find((p) => p.source === '我的手工来源');
    expect(synthetic?.id).toBe('source:我的手工来源');
    expect(synthetic?.questionCount).toBe(2);
    // 两个不同来源的合成 id 不再共用空字符串
    makeQuestion(ctx, '另一来源题', '另一个手工来源');
    const ids = paperSources(ctx)
      .filter((p) => p.source === '我的手工来源' || p.source === '另一个手工来源')
      .map((p) => p.id);
    expect(new Set(ids).size).toBe(2);

    const handler = paperHandlers['paper:detail'];
    if (handler === undefined) throw new Error('paper:detail handler 未注册');
    const detail = await handler({ paperId: 'source:我的手工来源' }, {} as never);
    expect(detail.paper.id).toBe('source:我的手工来源');
    expect(detail.paper.pdfAvailable).toBe(false);
    expect(detail.questions.map((q) => q.questionId).sort()).toEqual([q1, q2].sort());
    expect(detail.questions.every((q) => q.sectionName.length > 0)).toBe(true);
    expect(detail.integrity).toMatchObject({ expected: 2, linked: 2, missing: 0 });
  });
});
