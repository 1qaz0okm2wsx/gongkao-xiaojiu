// Minimal read-only asar extractor (no dependencies).
// Usage: node asar-extract.mjs <app.asar> <outDir>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [, , asarPath, outDir] = process.argv;
if (!asarPath || !outDir) {
  console.error('usage: node asar-extract.mjs <app.asar> <outDir>');
  process.exit(1);
}
const buf = readFileSync(asarPath);
const headerSize = buf.readUInt32LE(4);
const jsonLen = buf.readUInt32LE(12);
const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
const base = 8 + headerSize;

let count = 0;
let skipped = 0;
function walk(node, rel) {
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) walk(child, rel ? `${rel}/${name}` : name);
    return;
  }
  if (node.unpacked) {
    skipped += 1;
    return;
  }
  if (node.link !== undefined) return;
  const start = base + Number(node.offset);
  const outPath = join(outDir, rel);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, buf.subarray(start, start + node.size));
  count += 1;
}
walk(header, '');
console.log(`extracted ${count} files, skipped ${skipped} unpacked entries -> ${outDir}`);
