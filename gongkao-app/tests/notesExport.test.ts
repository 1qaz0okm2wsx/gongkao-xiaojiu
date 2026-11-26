/**
 * tests/notesExport.test.ts — 笔记 zip 批量导出纯函数单测：
 * 打包条目数、front-matter 元信息、同名标题防重、zip 可正常解包。
 */
import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { buildNotesZipBuffer } from '@main/services/notesService';
import type { Note } from '@shared/types';

function makeNote(id: string, title: string, content: string): Note {
  return {
    id,
    targetType: 'question',
    targetId: 'q-1',
    title,
    contentMarkdown: content,
    contentJson: null,
    createdAt: 1000,
    updatedAt: 2000
  };
}

describe('笔记 zip 批量导出（buildNotesZipBuffer）', () => {
  it('每篇笔记一个 md、front-matter 元信息完整、zip 可解包', async () => {
    const buffer = await buildNotesZipBuffer([
      makeNote('n1', '错题：资料分析增速', '# 错因\n计算失误'),
      makeNote('n2', '自由笔记', '正文内容')
    ]);
    expect(buffer.length).toBeGreaterThan(0);

    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).sort();
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(/01-错题_资料分析增速\.md$/);
    expect(names[1]).toMatch(/02-自由笔记\.md$/);

    const md1 = await zip.file(names[0] ?? '')?.async('string');
    expect(md1).toContain('title: 错题：资料分析增速');
    expect(md1).toContain('targetType: question');
    expect(md1).toContain('targetId: q-1');
    expect(md1).toContain('# 错因');
  });

  it('重名标题自动加序号防覆盖；非法文件名字符被替换', async () => {
    const buffer = await buildNotesZipBuffer([
      makeNote('n1', '同名/标题:测试', '内容甲'),
      makeNote('n2', '同名/标题:测试', '内容乙'),
      makeNote('n3', '', '内容丙') // 空标题回退"笔记"
    ]);
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).sort();
    expect(names).toHaveLength(3);
    // 同名两篇文件名不同（第二篇带序号）；全角/半角非法字符均被替换
    expect(new Set(names).size).toBe(3);
    expect(names[0]).toBe('01-同名_标题_测试.md');
    expect(names[1]).toBe('02-同名_标题_测试-2.md');
    // 空标题回退默认名；按文件名取内容互相对应
    expect(names[2]).toBe('03-笔记.md');
    expect(await zip.file(names[0] ?? '')?.async('string')).toContain('内容甲');
    expect(await zip.file(names[1] ?? '')?.async('string')).toContain('内容乙');
    expect(await zip.file(names[2] ?? '')?.async('string')).toContain('内容丙');
  });

  it('空列表返回合法空 zip', async () => {
    const buffer = await buildNotesZipBuffer([]);
    const zip = await JSZip.loadAsync(buffer);
    expect(Object.keys(zip.files)).toHaveLength(0);
  });
});
