#!/usr/bin/env node
/** 打包后把安装器辅助文件写入 release/（release/ 被 gitignore，模板保存在 tools/installer/）。 */
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(APP, '..');
const outputArgIndex = process.argv.indexOf('--out');
const releaseDir = outputArgIndex >= 0
  ? resolve(process.argv[outputArgIndex + 1] ?? 'release')
  : join(APP, 'release');
const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8'));
const setupName = readdirSync(releaseDir).find(
  (name) => name.endsWith('-setup.exe') && name.includes(`-${pkg.version}-`)
);
if (setupName === undefined) throw new Error(`打包目录缺少 setup.exe：${releaseDir}`);
// 模板本身是 ASCII；不把中文安装包名写进 .cmd，避免 cmd.exe ANSI 代码页解析失败。
const cmdTemplate = readFileSync(join(REPO, 'tools', 'installer', 'install-from-ascii-path.cmd'), 'utf8')
  .replaceAll('__VERSION__', pkg.version);
writeFileSync(join(releaseDir, 'install-from-ascii-path.cmd'), cmdTemplate, 'ascii');
copyFileSync(join(REPO, 'tools', 'installer', '安装说明.txt'), join(releaseDir, '安装说明.txt'));
console.log(`[installer] wrote helpers for ${setupName} (v${pkg.version})`);
