/**
 * tests/personalDataImageStrip.test.ts — F-10：桌面派生视图 JSON 剥离内嵌 base64 图片（真实 SQLite）。
 *
 * 范围（经核验后的口径）：
 * - 只在 personalDataService 写「给人看的派生视图」（行测/申论/错题/收藏/笔记/练习历史）时剥离；
 * - 数据库与 user-data 真源保持原样 —— 真源逐题快照是删库后离线无损重建（含图，B20）的唯一依据。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SaveQuestionReq } from '@main/ipc/contract';

vi.mock('electron', () => ({}));

import { closeDb, getDb, type DbContext } from '@main/db/client';
import { saveQuestion } from '@main/services/questionService';
import { finishSession, saveAnswer, startSession } from '@main/services/sessionService';
import { saveNote } from '@main/services/notesService';
import {
  syncPersonalPaper,
  syncPracticeHistory,
  syncQuestionCollections
} from '@main/services/personalDataService';
import { exportAllUserData } from '@main/services/userDataService';
import { stripDataImages } from '@shared/text';

let tmpDir = '';
let personalDir = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-f10-strip-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'cache.db');
  personalDir = path.join(tmpDir, 'personal');
  process.env['GONGKAO_PERSONAL_DATA_DIR'] = personalDir;
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_PERSONAL_DATA_DIR'];
  rmSync(tmpDir, { recursive: true, force: true });
});

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

describe('stripDataImages 纯函数', () => {
  it('Markdown / <img> / 裸 data URI 三种形态都替换为 [图片]，普通文本原样', () => {
    expect(stripDataImages('看图 ![图](data:image/png;base64,AAAA) 作答')).toBe('看图 [图片] 作答');
    expect(stripDataImages('<img src="data:image/jpeg;base64,BBBB">')).toBe('[图片]');
    expect(stripDataImages('前 data:image/webp;base64,CCCC 后')).toBe('前 [图片] 后');
    expect(stripDataImages('纯文本没有图片')).toBe('纯文本没有图片');
    expect(stripDataImages('')).toBe('');
    expect(stripDataImages('大写 ![图](DATA:IMAGE/PNG;BASE64,DDDD)')).not.toMatch(/data:image/i);
  });
});

describe('F-10 派生视图剥离 base64，数据库与 user-data 真源保留原图', () => {
  it('行测/错题/收藏/笔记/练习历史 JSON 不含 data:image；DB 与 user-data 仍含原图', () => {
    const ctx: DbContext = getDb();
    const req: SaveQuestionReq = {
      id: undefined,
      stem: '看图作答 ![图](data:image/png;base64,AAAA) 下列说法正确的是？',
      type: 'single_choice',
      options: {
        A: '甲 ![o](data:image/png;base64,CCCC)',
        B: '乙',
        C: '丙',
        D: '丁'
      },
      correctAnswer: ['A'],
      explanation: '解析 <img src="data:image/jpeg;base64,BBBB"> 故正确答案为 A。',
      module: 'verbal',
      subModule: '主旨概括',
      difficulty: 3,
      source: 'F10 图片派生视图测试',
      year: 2026,
      cognitiveLevel: 'understand',
      material: null,
      groupId: null,
      tags: []
    };
    const saved = saveQuestion(ctx, req);
    if (saved === 'duplicate') throw new Error('F10 测试题意外重复');
    const qid = saved.id;

    const now = Date.now();
    ctx.raw
      .prepare(
        `INSERT INTO papers (id, source, year, region, exam_type, variant, difficulty,
           question_count, image_question_count, chapters, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'f10-paper',
        'F10 图片卷',
        2026,
        '国考',
        '省考',
        '',
        3,
        1,
        1,
        JSON.stringify([{ name: '言语理解与表达', questionCount: 1 }]),
        now,
        now
      );
    ctx.raw
      .prepare(
        'INSERT INTO paper_questions (paper_id, question_id, section_index, question_number) VALUES (?, ?, ?, ?)'
      )
      .run('f10-paper', qid, 0, 1);

    // 答错（进错题）+ 收藏 + 笔记 + 交卷（进练习历史）
    const s = startSession(ctx, {
      mode: 'sequential',
      title: 'F10 图片卷练习',
      questionIds: [qid]
    });
    saveAnswer(ctx, {
      sessionId: s.sessionId,
      questionId: qid,
      userAnswer: 'B',
      timeSpentSeconds: 10,
      markedUncertain: false,
      markedFavorite: true
    });
    finishSession(ctx, s.sessionId);
    saveNote(ctx, {
      targetType: 'question',
      targetId: qid,
      title: 'F10 笔记',
      contentMarkdown: '这题选错了',
      contentJson: undefined
    });

    expect(syncPersonalPaper(ctx, 'f10-paper')).not.toBeNull();
    syncQuestionCollections(ctx);
    syncPracticeHistory(ctx);

    // 派生视图：行测/申论/错题/收藏/笔记/练习历史 全部不含 data:image，且含 [图片] 占位
    let placeholderHits = 0;
    for (const dir of ['行测', '申论', '错题', '收藏', '笔记', '练习历史']) {
      const root = path.join(personalDir, dir);
      if (!existsSync(root)) continue;
      for (const file of listFiles(root)) {
        if (!file.endsWith('.json')) continue;
        const text = readFileSync(file, 'utf8');
        expect(text, file).not.toContain('data:image');
        if (text.includes('[图片]')) placeholderHits += 1;
      }
    }
    expect(placeholderHits).toBeGreaterThan(0);

    // 数据库原样不变（B20：有图必须带图）
    const dbStem = ctx.raw.prepare('SELECT stem FROM questions WHERE id = ?').get(qid) as {
      stem: string;
    };
    expect(dbStem.stem).toContain('data:image/png;base64,AAAA');

    // user-data 真源保留原图（删库后可无损重建）
    exportAllUserData(ctx);
    const userDataDir = path.join(personalDir, 'user-data');
    const userDataText = listFiles(userDataDir)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(userDataText).toContain('data:image/png;base64,AAAA');
    expect(statSync(userDataDir).isDirectory()).toBe(true);
  });
});
