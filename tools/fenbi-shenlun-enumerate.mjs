#!/usr/bin/env node
/**
 * tools/fenbi-shenlun-enumerate.mjs — 枚举粉笔申论题库全部标签与全部试卷（公开元数据）。
 * 输出 .cache/shenlun-papers-all.json（含 labelId/labelName/examType）与统计。
 */
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((s) => setTimeout(s, 800 * (i + 1)));
    }
  }
}

const labelsUrl = 'https://tiku.fenbi.com/api/shenlun/comptroller/subLabels?t=' + Date.now();
const labels = await getJson(labelsUrl);
console.log('labels', labels.length);
const all = [];
for (const label of labels) {
  const labelId = label.id;
  const labelName = label.name;
  let page = 0;
  let total = Infinity;
  let got = 0;
  const guard = new Set();
  while (got < total && page < 50) {
    const url = `https://tiku.fenbi.com/api/shenlun/comptroller/papers?toPage=${page}&pageSize=100&labelId=${labelId}&t=${Date.now()}`;
    const res = await getJson(url);
    const list = Array.isArray(res.list) ? res.list : [];
    total = res.pageInfo?.totalItem ?? list.length;
    for (const p of list) {
      const key = labelId + ':' + p.id;
      if (guard.has(key)) continue;
      guard.add(key);
      all.push({
        paperId: p.id,
        combineKey: p.combineKey,
        name: p.name,
        date: p.date,
        status: p.status,
        newPaper: p.newPaper,
        topic: p.topic,
        lockStatus: p.lockStatus,
        difficulty: p.paperMeta?.difficulty ?? null,
        exerciseCount: p.paperMeta?.exerciseCount ?? null,
        averageScore: p.paperMeta?.averageScore ?? null,
        labelId,
        labelName,
        examType: label.examType ?? null
      });
    }
    got += list.length;
    if (list.length === 0) break;
    page += 1;
  }
  console.log(`${labelName}(${labelId}) ${got}/${total}`);
}

writeFileSync(resolve(REPO, '.cache', 'shenlun-papers-all.json'), JSON.stringify(all, null, 1), 'utf8');
console.log('TOTAL', all.length, 'uniqueIds', new Set(all.map((p) => p.paperId)).size);
const years = {};
for (const p of all) {
  const m = /(\d{4})年/.exec(p.name ?? '');
  const y = m ? m[1] : 'unknown';
  years[y] = (years[y] ?? 0) + 1;
}
console.log('years', JSON.stringify(years));
console.log('2027 hits', all.filter((p) => /2027/.test(p.name)).length);
for (const p of all.filter((p) => /2027/.test(p.name)).slice(0, 10)) console.log(' 2027:', p.paperId, p.name, p.labelName);
