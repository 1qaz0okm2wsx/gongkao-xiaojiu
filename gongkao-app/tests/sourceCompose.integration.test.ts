/**
 * tests/sourceCompose.integration.test.ts — 真实源题库智能组卷集成（可选）。
 *
 * 本机存在 历年试卷/题库/行测/catalog.json 时才运行；CI/没有题库的环境自动跳过。
 * 只做预览（importSelected=false），不写数据库、不下载图片，验证：
 * - 题量强制精确；
 * - 六个模块的数量符合配置；
 * - 子模块目标（言语/判断）不会导致题量不足；
 * - 同一场没有重复 externalId。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '',
    getVersion: () => 'test'
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}));

import { closeDb, getDb } from '@main/db/client';
import { composeSourceQuestions } from '@main/services/sourceLibraryService';

const sourceRoot = path.resolve(process.cwd(), '历年试卷', '题库');
const hasSource = existsSync(path.join(sourceRoot, '行测', 'catalog.json'));
const describeIfSource = hasSource ? describe : describe.skip;

let tmpDir = '';

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'gongkao-compose-'));
  process.env['GONGKAO_DB_PATH'] = path.join(tmpDir, 'compose.db');
  process.env['GONGKAO_SOURCE_LIBRARY_ROOT'] = sourceRoot;
});

afterAll(() => {
  closeDb();
  delete process.env['GONGKAO_DB_PATH'];
  delete process.env['GONGKAO_SOURCE_LIBRARY_ROOT'];
  if (tmpDir !== '') rmSync(tmpDir, { recursive: true, force: true });
});

describeIfSource('真实源题库智能组卷（预览）', () => {
  it('130 题精确、六模块符合配置、无重复', async () => {
    const result = await composeSourceQuestions(
      getDb(),
      {
        mode: 'module_balance',
        moduleCounts: {
          political_theory: 20,
          common_knowledge: 15,
          verbal: 30,
          quantitative: 10,
          judgment: 35,
          data_analysis: 20
        },
        avoidDone: true,
        strictCount: true,
        subModuleCounts: {
          verbal: { 选词填空: 15, 片段阅读: 10, 语句表达: 5 },
          judgment: { 图形推理: 10, 定义判断: 10, 逻辑判断: 10, 类比推理: 5 }
        },
        excludeRecentDays: 0,
        seed: 20261202
      },
      false
    );
    expect(result.questionIds).toHaveLength(130);
    expect(new Set(result.questionIds).size).toBe(130);
    expect(result.meta.moduleDistribution).toMatchObject({
      political_theory: 20,
      common_knowledge: 15,
      verbal: 30,
      quantitative: 10,
      judgment: 35,
      data_analysis: 20
    });
    expect(result.meta.subModuleDistribution).toMatchObject({
      选词填空: 15,
      片段阅读: 10,
      语句表达: 5,
      图形推理: 10,
      定义判断: 10,
      逻辑判断: 10,
      类比推理: 5
    });
  }, 120_000);
});