#!/usr/bin/env node
/**
 * tools/reorganize-exam-library.mjs — 一次性迁移脚本：regions/ → gongkao-app/历年试卷/题库/<考试类型>/<地区>/<年份>/。
 *
 * 已于 2026-11-27 执行完毕。现在再运行只会提示「已迁移」并退出；
 * 保留此文件仅作为目录约定的可执行记录，不参与日常构建。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const APP = resolve('gongkao-app');
// 旧结构 regions/ 已不存在；保留常量用于识别「已完成迁移」。
const OLD = join(APP, '.migrated-regions');
const NEW = join(APP, '历年试卷', '题库');
if (!existsSync(OLD)) {
  if (existsSync(NEW)) {
    console.log(`[reorganize] 已完成迁移：${NEW}`);
    process.exit(0);
  }
  throw new Error(`不存在旧目录: ${OLD}`);
}
if (existsSync(NEW)) throw new Error(`目标目录已存在，拒绝覆盖: ${NEW}`);
mkdirSync(NEW, { recursive: true });

const catalog = JSON.parse(readFileSync(join(OLD, 'catalog.json'), 'utf8'));
const moved = [];
const conflicts = [];

function targetFolder(paper) {
  if (paper.group === '国考') return join('国考', String(paper.year));
  if (paper.group === '省考') return join('省考', paper.region, String(paper.year));
  if (paper.group === '市考') return join('市考', paper.region, String(paper.year));
  if (paper.group === '选调') return join('选调', String(paper.year));
  return join(paper.group, String(paper.year));
}

for (const paper of catalog.papers) {
  const oldDir = join(OLD, paper.folder);
  const newRel = targetFolder(paper);
  const newDir = join(NEW, newRel);
  mkdirSync(newDir, { recursive: true });
  const base = paper.pdfFile.replace(/\.pdf$/, '');
  for (const ext of ['json', 'pdf']) {
    const from = join(oldDir, `${base}.${ext}`);
    const to = join(newDir, `${base}.${ext}`);
    if (!existsSync(from)) {
      conflicts.push(`${paper.paperId}: missing ${from}`);
      continue;
    }
    if (existsSync(to)) {
      if (statSync(from).size === statSync(to).size) { rmSync(from); continue; }
      conflicts.push(`${paper.paperId}: target exists ${to}`);
      continue;
    }
    renameSync(from, to);
    moved.push(relative(NEW, to).split(sep).join('/'));
  }
  paper.folder = newRel.split(sep).join('/');
  if (paper.group === '市考') paper.folderRegion = paper.region;
}

if (conflicts.length > 0) throw new Error(`移动冲突：\n${conflicts.slice(0, 20).join('\n')}`);

catalog.generatedAt = new Date().toISOString();
catalog.structure = '历年试卷/题库/国考/<年份>; 历年试卷/题库/省考/<省份>/<年份>; 历年试卷/题库/市考/<深圳|广州>/<年份>; 历年试卷/题库/选调/<年份>; 历年试卷/题库/政法干警/<年份>';
writeFileSync(join(NEW, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n', 'utf8');
// 把说明文件也移到新根
for (const name of ['README.md']) {
  const from = join(OLD, name);
  if (existsSync(from)) renameSync(from, join(NEW, name));
}
for (const name of ['pdf-render-report.json', 'pdf-render-report-shard-0.json']) {
  const p = join(OLD, name);
  if (existsSync(p)) rmSync(p, { force: true });
}
// 只删除空目录（保留磁盘上任何未移动文件，避免误删）
function pruneEmpty(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmpty(join(dir, entry.name));
  }
  if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
}
pruneEmpty(OLD);
console.log(JSON.stringify({ moved: moved.length, papers: catalog.papers.length, newRoot: NEW }, null, 2));
