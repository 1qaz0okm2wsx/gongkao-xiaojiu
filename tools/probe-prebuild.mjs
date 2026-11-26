// 验证 prebuild-install 能否在独立临时目录工作（只下载到临时目录，不碰 node_modules 里的默认位置）
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(process.argv[2] ?? '.');
const pbi = join(root, 'node_modules', 'prebuild-install', 'bin.js');
const bsPkg = JSON.parse(readFileSync(join(root, 'node_modules', 'better-sqlite3', 'package.json'), 'utf8'));

async function download(runtime, target) {
  const dir = mkdtempSync(join(tmpdir(), 'prebuild-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: bsPkg.name, version: bsPkg.version }));
  const res = spawnSync(process.execPath, [pbi, '-r', runtime, '-t', target, '-a', 'x64'], { cwd: dir, encoding: 'utf8' });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.split('\n').filter((l) => /http|prebuild|warn|error|unpack/i.test(l)).slice(-6).join('\n');
  const file = join(dir, 'build', 'Release', 'better_sqlite3.node');
  console.log(`[${runtime}@${target}] exit=${res.status} file=${existsSync(file)} size=${existsSync(file) ? readFileSync(file).length : 0}\n${out}`);
  rmSync(dir, { recursive: true, force: true });
}

await download('electron', '33.4.11');
await download('node', process.versions.node);
