/**
 * tests/xingce2027PackImport.manual.test.ts — 真实导入含 2027 国考行测的 fenbi-real-papers 包。
 * 仅在 XINGCE_PACK_TEST=1 时运行。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { appPathRef } = vi.hoisted(() => ({ appPathRef: { value: process.cwd() } }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => appPathRef.value, getPath: () => '' },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb } from '@main/db/client';
import { importContentPackFromDirectory } from '@main/services/contentPackService';

const RUN = process.env['XINGCE_PACK_TEST'] === '1';
const PACK_DIR = path.join(process.cwd(), '历年试卷', '题库', '.build', '发布包', 'fenbi-real-papers');
let tmpDir = '';

beforeAll(() => {
  if (!RUN) return;
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-xingce2027-pack-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'gongkao.db');
});
afterAll(() => {
  if (!RUN) return;
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  rmSync(tmpDir, { recursive: true, force: true });
});

describe.skipIf(!RUN)('2027 国考行测内容包真实导入', () => {
  it(
    '39 套卷 / 3491 题；2027 三套卷答案与 PDF 入库',
    async () => {
      const ctx = getDb();
      const result = await importContentPackFromDirectory(ctx, PACK_DIR, { source: 'directory' });
      expect(result.packId).toBe('fenbi-real-papers');
      expect(result.imported).toBe(3491);
      expect(result.cancelled).toBe(false);

      const papers = ctx.raw
        .prepare("SELECT COUNT(*) AS c FROM papers WHERE id LIKE 'fenbi-xingce-%'")
        .get() as { c: number };
      expect(papers.c).toBe(39);

      const y2027 = ctx.raw
        .prepare("SELECT COUNT(*) AS c FROM papers WHERE id LIKE 'fenbi-xingce-%' AND year = 2027")
        .get() as { c: number };
      expect(y2027.c).toBe(3);

      for (const [externalId, answer] of [
        ['19249178', 'C'],
        ['19249260', 'B']
      ] as const) {
        const row = ctx.raw
          .prepare('SELECT correct_answer FROM questions WHERE external_id = ?')
          .get(externalId) as { correct_answer: string } | undefined;
        if (row !== undefined) expect(row.correct_answer).toContain(answer);
      }

      const missingPdf = ctx.raw
        .prepare(
          "SELECT COUNT(*) AS c FROM papers WHERE id LIKE 'fenbi-xingce-%' AND year = 2027 AND (pdf_file IS NULL OR pdf_file = '')"
        )
        .get() as { c: number };
      expect(missingPdf.c).toBe(0);
    },
    600_000
  );
});
