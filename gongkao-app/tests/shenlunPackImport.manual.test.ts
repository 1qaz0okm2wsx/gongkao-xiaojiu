/**
 * tests/shenlunPackImport.manual.test.ts — 真实导入「粉笔申论题库（全部年份）」内容包。
 *
 * 该包 684MB / 5943 题，只在显式设置 SHENLUN_PACK_TEST=1 时运行，避免普通测试套件
 * 每次加载超大内容包。验证项全部为真实 SQLite 查询。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { appPathRef } = vi.hoisted(() => ({ appPathRef: { value: process.cwd() } }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => appPathRef.value,
    getPath: () => ''
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb } from '@main/db/client';
import { importContentPackFromDirectory } from '@main/services/contentPackService';

const RUN = process.env['SHENLUN_PACK_TEST'] === '1';
const PACK_DIR = path.join(process.cwd(), '历年试卷', '题库', '.build', '发布包', 'fenbi-shenlun');

let tmpDir = '';

beforeAll(() => {
  if (!RUN) return;
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-shenlun-pack-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
});

afterAll(() => {
  if (!RUN) return;
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe.skipIf(!RUN)('申论内容包真实导入', () => {
  it(
    '导入 5943 题 / 1652 套卷，参考答案、解析、材料与图片真实入库',
    async () => {
      const ctx = getDb();
      const result = await importContentPackFromDirectory(ctx, PACK_DIR, { source: 'directory' });
      expect(result.packId).toBe('fenbi-shenlun');
      expect(result.imported).toBe(5943);
      expect(result.total).toBe(5943);
      expect(result.cancelled).toBe(false);

      const questions = ctx.raw.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number };
      expect(questions.c).toBe(5943);

      const papers = ctx.raw.prepare("SELECT COUNT(*) AS c FROM papers WHERE id LIKE 'fenbi-shenlun-%'").get() as {
        c: number;
      };
      expect(papers.c).toBe(1652);

      const papersWithPdf = ctx.raw
        .prepare(
          "SELECT COUNT(*) AS c FROM papers WHERE id LIKE 'fenbi-shenlun-%' AND pdf_file IS NOT NULL AND pdf_file != ''"
        )
        .get() as { c: number };
      // 新内容包不再写悬空 pdfFile，导入后不应有任何 PDF 路径
      expect(papersWithPdf.c).toBe(0);

      const links = ctx.raw
        .prepare(
          `SELECT COUNT(*) AS c FROM paper_questions pq
           JOIN papers p ON p.id = pq.paper_id
           WHERE p.id LIKE 'fenbi-shenlun-%'`
        )
        .get() as { c: number };
      expect(links.c).toBe(5962);

      const missingAnswer = ctx.raw
        .prepare("SELECT COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%' AND (correct_answer IS NULL OR json_extract(correct_answer, '$') = '')")
        .get() as { c: number };
      expect(missingAnswer.c).toBe(0);
      // 粉笔源数据确实缺参考答案的题用明确占位符，不伪造答案
      const placeholders = ctx.raw
        .prepare(
          "SELECT COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%' AND correct_answer LIKE '%（粉笔源数据未提供参考答案）%'"
        )
        .get() as { c: number };
      expect(placeholders.c).toBe(0);

      const sample = ctx.raw
        .prepare(
          `SELECT stem, correct_answer, explanation, material, has_images, image_count
           FROM questions WHERE external_id = 'shenlun-12366514'`
        )
        .get() as
        | {
            stem: string;
            correct_answer: string;
            explanation: string;
            material: string | null;
            has_images: number;
            image_count: number;
          }
        | undefined;
      expect(sample).toBeDefined();
      expect(sample?.stem).toContain('城市用光');
      expect(sample?.correct_answer).toContain('城市用光要围绕');
      expect(sample?.explanation).toContain('题干深度解析');
      expect(sample?.material).toContain('城市与灯光密不可分');

      const withImages = ctx.raw
        .prepare("SELECT COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%' AND has_images = 1")
        .get() as { c: number };
      expect(withImages.c).toBeGreaterThan(1000);

      // 小模考 [materialid] 标记必须被去掉，并按材料 id 关联到材料正文
      const markerQ = ctx.raw
        .prepare("SELECT stem, material FROM questions WHERE external_id = 'shenlun-4757131'")
        .get() as { stem: string; material: string | null } | undefined;
      expect(markerQ).toBeDefined();
      expect(markerQ?.stem).not.toContain('[materialid]');
      expect(markerQ?.material ?? '').toContain('土法官');

      // 导语母题不再单独成题；子题仍应挂完整材料
      const parentQ = ctx.raw
        .prepare("SELECT id FROM questions WHERE external_id = 'shenlun-2252895'")
        .get() as { id: string } | undefined;
      expect(parentQ).toBeUndefined();
      const leadQ = ctx.raw
        .prepare("SELECT material FROM questions WHERE external_id = 'shenlun-2252898'")
        .get() as { material: string | null } | undefined;
      expect((leadQ?.material ?? '').length).toBeGreaterThan(100);
      expect(leadQ?.material ?? '').toContain('地下黑加工点');

      const kinds = ctx.raw
        .prepare(
          `SELECT type, COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%' GROUP BY type`
        )
        .all() as Array<{ type: string; c: number }>;
      expect(kinds).toEqual([{ type: 'essay', c: 5943 }]);

      // 申论专题必须覆盖全部 5 个模块；截图里只有归纳概括说明导入不完整或旧库。
      const moduleRows = ctx.raw
        .prepare(
          `SELECT module, COUNT(*) AS c FROM questions WHERE module LIKE 'shenlun_%' GROUP BY module`
        )
        .all() as Array<{ module: string; c: number }>;
      const moduleMap = new Map(moduleRows.map((row) => [row.module, Number(row.c)]));
      expect(moduleMap.size).toBe(5);
      expect(moduleMap.get('shenlun_summary')).toBe(3784);
      expect(moduleMap.get('shenlun_analysis')).toBe(942);
      expect(moduleMap.get('shenlun_countermeasure')).toBe(7);
      expect(moduleMap.get('shenlun_practical_writing')).toBe(608);
      expect(moduleMap.get('shenlun_essay')).toBe(627);
    },
    600_000
  );
});
