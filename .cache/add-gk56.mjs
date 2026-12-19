import { readFileSync, writeFileSync } from 'node:fs';

const file = '已完成问题.md';
const lines = readFileSync(file, 'utf8').split('\n');
const idx = lines.findIndex((line) => line.startsWith('| GK-55 |'));
if (idx < 0) throw new Error('GK-55 not found');

const row =
  '| GK-56 | 源码包不含题库，改为从 GitHub 公开 Release 拉取 | 仓库转为公开；新增独立脚本 `tools/fetch-question-bank.mjs` + `tools/question-bank-manifest.json` + 根目录 `拉取题库.cmd`（**不改应用代码**）；题库作为 Release 资产 `gongkao-xiaojiu-question-bank-v0.7.2.7z`（257,333,115 字节，SHA-256 `932f2232…4de8209`）分发。脚本：下载前查 Release → 流式下载并校验大小/SHA-256 → 临时目录解压 → 校验 catalog/JSON 数量 → 原子替换（旧目录先备份）→ 自动建立 `题库答案及解析` 硬链接镜像；支持 `--force`、`--dest`、`--archive`、`--dry-run`、3 次重试。在线下载与本地 `--archive` 两条路径均端到端通过。 |';

lines.splice(idx + 1, 0, row);
let text = lines.join('\n');
text = text.replace(
  '| 2026-12-05 | GK-55',
  '| 2026-12-05 | GK-56：仓库公开；源码包不含题库；新增独立拉取脚本与 Release 题库资产。 |\n| 2026-12-05 | GK-55'
);
writeFileSync(file, text);
console.log('GK-56 added');
