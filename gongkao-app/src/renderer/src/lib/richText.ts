/**
 * lib/richText.ts — F-3：Markdown ↔ TipTap JSON 的轻量转换（纯函数，可单测）。
 *
 * 笔记两种编辑模式共用同一份内容：
 * - contentMarkdown：用于搜索(FTS)、列表摘要、Markdown 导出、纯文本模式；
 * - contentJson：TipTap 文档 JSON（仅富文本模式写入，用于保留加粗/标题/列表等结构）。
 * 本文件只做「行内加粗/斜体/行内代码 + 标题/无序列表/有序列表/引用/代码块/分隔线」等 StarterKit 常用节点的互转，
 * 未知节点降级为纯文本，不抛错。
 */

export interface TipTapMark {
  type: string;
  attrs?: Record<string, unknown> | undefined;
}

export interface TipTapNode {
  type?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
  content?: TipTapNode[] | undefined;
  text?: string | undefined;
  marks?: TipTapMark[] | undefined;
}

export type TipTapDoc = TipTapNode & { type: 'doc'; content: TipTapNode[] };

export function isTipTapDoc(value: unknown): value is TipTapDoc {
  if (typeof value !== 'object' || value === null) return false;
  const node = value as { type?: unknown; content?: unknown };
  return node.type === 'doc' && Array.isArray(node.content);
}

/** 解析 contentJson（非法/空/非 doc 返回 null） */
export function parseTipTapDoc(json: string | null | undefined): TipTapDoc | null {
  if (json === null || json === undefined || json.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return isTipTapDoc(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function inlineNodes(text: string): TipTapNode[] {
  const nodes: TipTapNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let cursor = 0;
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match !== null) {
    if (match.index > cursor) {
      nodes.push({ type: 'text', text: text.slice(cursor, match.index) });
    }
    const token = match[0];
    if (token.startsWith('**') && token.length > 4) {
      nodes.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'bold' }] });
    } else if (token.startsWith('`') && token.length > 2) {
      nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'code' }] });
    } else if (token.length > 2) {
      nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'italic' }] });
    } else {
      nodes.push({ type: 'text', text: token });
    }
    cursor = match.index + token.length;
    match = pattern.exec(text);
  }
  if (cursor < text.length) nodes.push({ type: 'text', text: text.slice(cursor) });
  return nodes;
}

function paragraph(text: string): TipTapNode {
  const nodes = inlineNodes(text);
  return nodes.length > 0 ? { type: 'paragraph', content: nodes } : { type: 'paragraph' };
}

/** Markdown → TipTap doc（尽量保留常见块级结构；纯文本逐行成段） */
export function markdownToTipTapDoc(markdown: string): TipTapDoc {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const content: TipTapNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    if (/^```/.test(line)) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i] ?? '')) {
        code.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const text = code.join('\n');
      content.push({
        type: 'codeBlock',
        ...(text === '' ? {} : { content: [{ type: 'text', text }] })
      });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      content.push({
        type: 'heading',
        attrs: { level: heading[1]?.length ?? 1 },
        content: inlineNodes(heading[2] ?? '')
      });
      i += 1;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: TipTapNode[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
        const text = (lines[i] ?? '').replace(/^\s*[-*+]\s+/, '');
        items.push({ type: 'listItem', content: [paragraph(text)] });
        i += 1;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: TipTapNode[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? '')) {
        const text = (lines[i] ?? '').replace(/^\s*\d+[.)]\s+/, '');
        items.push({ type: 'listItem', content: [paragraph(text)] });
        i += 1;
      }
      content.push({ type: 'orderedList', content: items });
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
        i += 1;
      }
      content.push({ type: 'blockquote', content: [paragraph(quoteLines.join(' '))] });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      content.push({ type: 'horizontalRule' });
      i += 1;
      continue;
    }
    content.push(paragraph(line));
    i += 1;
  }
  return { type: 'doc', content };
}

function inlineToMarkdown(nodes: readonly TipTapNode[] | undefined): string {
  if (nodes === undefined) return '';
  let out = '';
  for (const node of nodes) {
    if (node.type === 'hardBreak') {
      out += '\n';
      continue;
    }
    if (node.type !== 'text' || node.text === undefined) continue;
    let text = node.text;
    const marks = node.marks ?? [];
    if (marks.some((m) => m.type === 'code')) text = `\`${text}\``;
    if (marks.some((m) => m.type === 'italic')) text = `*${text}*`;
    if (marks.some((m) => m.type === 'bold')) text = `**${text}**`;
    out += text;
  }
  return out;
}

function blockToMarkdown(node: TipTapNode, depth = 0): string {
  switch (node.type) {
    case 'paragraph':
      return inlineToMarkdown(node.content);
    case 'heading': {
      const levelRaw = node.attrs?.['level'];
      const level = typeof levelRaw === 'number' ? Math.max(1, Math.min(6, levelRaw)) : 1;
      return `${'#'.repeat(level)} ${inlineToMarkdown(node.content)}`;
    }
    case 'blockquote': {
      const inner = (node.content ?? []).map((child) => blockToMarkdown(child, depth)).join('\n\n');
      return inner
        .split('\n')
        .map((line) => (line === '' ? '>' : `> ${line}`))
        .join('\n');
    }
    case 'codeBlock': {
      const raw = (node.content ?? []).map((child) => child.text ?? '').join('');
      return `\`\`\`\n${raw}\n\`\`\``;
    }
    case 'horizontalRule':
      return '---';
    case 'bulletList':
    case 'orderedList': {
      const ordered = node.type === 'orderedList';
      const startRaw = node.attrs?.['start'];
      let index = typeof startRaw === 'number' && Number.isFinite(startRaw) ? startRaw : 1;
      const pad = '  '.repeat(depth);
      const lines: string[] = [];
      for (const item of node.content ?? []) {
        const children = item.content ?? [];
        const firstParagraph = children.find((child) => child.type === 'paragraph');
        const rest = children.filter((child) => child !== firstParagraph);
        const bullet = ordered ? `${index}.` : '-';
        lines.push(`${pad}${bullet} ${inlineToMarkdown(firstParagraph?.content ?? [])}`);
        for (const child of rest) {
          const rendered = blockToMarkdown(child, depth + 1);
          if (rendered !== '') lines.push(rendered);
        }
        index += 1;
      }
      return lines.join('\n');
    }
    case 'listItem':
      return (node.content ?? []).map((child) => blockToMarkdown(child, depth)).join('\n');
    default:
      if (node.content !== undefined) {
        return node.content.map((child) => blockToMarkdown(child, depth)).join('\n\n');
      }
      return node.text ?? '';
  }
}

/** TipTap doc → Markdown（用于 contentMarkdown 同步搜索/导出/纯文本切换） */
export function tiptapDocToMarkdown(doc: TipTapDoc): string {
  const blocks = doc.content
    .map((node) => blockToMarkdown(node))
    .filter((block) => block.trim() !== '');
  return blocks.join('\n\n');
}
