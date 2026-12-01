/**
 * tests/fenbiNaming.test.ts — 粉笔更新器的卷名/目录规则（纯函数，无网络）。
 * 防止改命名规则时把新卷写到错误目录或产生重名 source。
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error 工具脚本是项目根目录下的纯 ESM，不在 TS 源码树内
import { planShenlunPapers } from '../../tools/fenbi-shenlun-naming.mjs';
// @ts-expect-error 同上：工具脚本是纯 ESM，不在 TS 源码树内
import { composeName, folderOf } from '../../tools/fenbi-paper-naming.mjs';

describe('粉笔更新器命名规则', () => {
  it('行测国考按卷别分目录，2027 行政执法卷名不带“卷”字', () => {
    const rawName = '2027年国家公务员录用考试《行测》题（行政执法卷网友回忆版）';
    const composed = composeName({ group: '国考', year: 2027, region: '国考', rawName });
    expect(composed.source).toBe('2027 国考 行政执法');
    expect(composed.variant).toBe('行政执法');
    expect(
      folderOf({ group: '国考', year: 2027, region: composed.region, rawName })
    ).toBe('国考/行政执法/2027');
  });

  it('申论国考/小模考/省考目录与 source 唯一后缀', () => {
    const papers = planShenlunPapers([
      {
        paperId: 1,
        name: '2026年国家公考《申论》题（副省级）',
        date: '2025-11-30',
        labelName: '国考',
        difficulty: 4.6
      },
      {
        paperId: 2,
        name: '申论小模考2026.09.10',
        date: '2026-09-10',
        labelName: '小模考',
        difficulty: 3
      },
      {
        paperId: 3,
        name: '2026年公务员多省联考《申论》题（安徽B卷）',
        date: '2026-03-14',
        labelName: '安徽',
        difficulty: 4
      },
      {
        paperId: 4,
        name: '2026年公务员多省联考《申论》题（安徽B卷）',
        date: '2026-03-14',
        labelName: '安徽',
        difficulty: 4
      }
    ]);
    expect(papers).toHaveLength(4);
    expect(papers[0]).toMatchObject({
      source: '2026 国考 副省级 申论',
      folder: '国考/副省级/2026',
      group: '国考'
    });
    expect(papers[1]).toMatchObject({
      source: '2026 申论小模考 09-10',
      folder: '小模考/2026',
      group: '小模考'
    });
    expect(papers[2]).toMatchObject({
      source: '2026 安徽 公考 B卷 申论',
      folder: '省考/安徽/2026',
      group: '省考'
    });
    expect(papers[3]?.source).toBe('2026 安徽 公考 B卷 申论（2）');
  });
});
