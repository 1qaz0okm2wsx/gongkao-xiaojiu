/**
 * tests/renderer/richText.test.ts — F-3：Markdown ↔ TipTap JSON 纯函数转换。
 */
import { describe, expect, it } from 'vitest';
import {
  isTipTapDoc,
  markdownToTipTapDoc,
  parseTipTapDoc,
  tiptapDocToMarkdown
} from '@renderer/lib/richText';

describe('F-3 TipTap 文档与 Markdown 互转', () => {
  it('parseTipTapDoc 只接受合法 doc，空串 / 非法 JSON / 缺 content 返回 null', () => {
    expect(parseTipTapDoc(null)).toBeNull();
    expect(parseTipTapDoc('')).toBeNull();
    expect(parseTipTapDoc('not json')).toBeNull();
    expect(parseTipTapDoc('{"type":"doc"}')).toBeNull();
    const doc = markdownToTipTapDoc('你好');
    expect(parseTipTapDoc(JSON.stringify(doc))?.type).toBe('doc');
    expect(isTipTapDoc({ type: 'doc', content: [] })).toBe(true);
    expect(isTipTapDoc({ type: 'paragraph' })).toBe(false);
  });

  it('标题 / 列表 / 引用 / 代码块 / 分隔线转换为 TipTap 节点并可还原 Markdown', () => {
    const markdown = [
      '## 标题一',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '1. 有序一',
      '2. 有序二',
      '',
      '> 引用内容',
      '',
      '```',
      'const a = 1;',
      '```',
      '',
      '---'
    ].join('\n');
    const doc = markdownToTipTapDoc(markdown);
    const types = doc.content.map((n) => n.type);
    expect(types).toEqual([
      'heading',
      'bulletList',
      'orderedList',
      'blockquote',
      'codeBlock',
      'horizontalRule'
    ]);
    const roundtrip = tiptapDocToMarkdown(doc);
    expect(roundtrip).toContain('## 标题一');
    expect(roundtrip).toContain('- 第一项\n- 第二项');
    expect(roundtrip).toContain('1. 有序一\n2. 有序二');
    expect(roundtrip).toContain('> 引用内容');
    expect(roundtrip).toContain('```\nconst a = 1;\n```');
    expect(roundtrip).toContain('---');
  });

  it('行内加粗 / 斜体 / 行内代码在 JSON 中以 marks 表达并还原', () => {
    const doc = markdownToTipTapDoc('这是 **重点** 和 *斜体* 以及 `code`。');
    const paragraph = doc.content[0];
    expect(paragraph?.type).toBe('paragraph');
    const marks = (paragraph?.content ?? []).flatMap((n) => (n.marks ?? []).map((m) => m.type));
    expect(marks).toEqual(expect.arrayContaining(['bold', 'italic', 'code']));
    const back = tiptapDocToMarkdown(doc);
    expect(back).toBe('这是 **重点** 和 *斜体* 以及 `code`。');
  });

  it('富文本 JSON（用户手动加粗/标题）转 Markdown 保留格式，用于搜索与导出', () => {
    const doc = {
      type: 'doc' as const,
      content: [
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: '错因' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '中心理解' },
            { type: 'text', text: '找主旨', marks: [{ type: 'bold' }] }
          ]
        }
      ]
    };
    expect(tiptapDocToMarkdown(doc)).toBe('### 错因\n\n中心理解**找主旨**');
  });

  it('空 Markdown 得到空 doc，空 doc 还原为空字符串', () => {
    const doc = markdownToTipTapDoc('');
    expect(doc).toEqual({ type: 'doc', content: [] });
    expect(tiptapDocToMarkdown(doc)).toBe('');
  });
});
