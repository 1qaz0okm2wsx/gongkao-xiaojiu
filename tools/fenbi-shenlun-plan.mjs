#!/usr/bin/env node
/**
 * tools/fenbi-shenlun-plan.mjs — 生成申论抓取队列与目录映射（兼容旧命令）。
 *
 * 输入：.cache/shenlun-papers-all.json
 * 输出：.cache/shenlun-queue.json
 * 规则集中在 fenbi-shenlun-naming.mjs，更新器复用同一份逻辑。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planShenlunPapers } from './fenbi-shenlun-naming.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const input = JSON.parse(readFileSync(resolve(REPO, '.cache', 'shenlun-papers-all.json'), 'utf8'));
const papers = planShenlunPapers(input);

writeFileSync(resolve(REPO, '.cache', 'shenlun-queue.json'), JSON.stringify(papers, null, 1), 'utf8');

const byGroup = {};
for (const p of papers) byGroup[p.group] = (byGroup[p.group] ?? 0) + 1;
console.log('papers', papers.length);
console.log('groups', JSON.stringify(byGroup, null, 0));
const dupSources = papers.map((p) => p.source).filter((s, i, arr) => arr.indexOf(s) !== i);
console.log('duplicate sources', dupSources.length);
console.log('sample', JSON.stringify(papers.slice(0, 6), null, 1));
