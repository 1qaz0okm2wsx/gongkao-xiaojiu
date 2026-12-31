# 本地 Claude Code 会话历史 · 说明

检查位置：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`（Claude Code 按项目路径给项目文件夹起的名字）。

## 检查结论（2026-12-30）

1. **`memory\` 目录原本是空的** —— 这个项目从未保存过 Claude Code 的“记忆文件”；全局也没有 `~/.claude/CLAUDE.md`。**2026-12-30 起**按用户「两手准备」规则，本目录整理出的记忆已写入该 `memory\` 目录（12 篇 Claude Code 格式记忆 + 纯索引 `MEMORY.md`；全量镜像在同级 `docs-memory\`；项目根另有 `CLAUDE.md` 入口；见 `../claude-code-memory/` 与 `../sync-to-claude-code-memory.mjs`）。
2. 扫描 3 个会话历史（`.jsonl`）里的全部工具调用（Write / Edit / Bash 等）：**本次整理之前没有任何写入 memory 目录或 `CLAUDE.md` 的记录**。
   - 历史中与“记忆”有关的只是**读取**过 `.workbuddy/memory/*.md`（仓库自带的 WorkBuddy 记忆文件）。
   - 2026-11-29 的会话里也曾 `ls` 过 `memory/` 目录，当时它就是空的。
3. 会话历史里的文档类产物（均已存在于仓库中）：
   - `docs/FENBI_UPDATE.md`
   - `gongkao-app/docs/2026-12-02-变更与文档冲突.md`、`QUESTION_PAPER_STRUCTURE_PLAN.md`、`fenbi-benchmark.md`、`REMOTE_CONTENT_RECOVERY_PROMPT.md`
   - 根目录 `项目现状总览.md`、`公考应用.txt`（2026-11-29 会话整理生成）

## 所以这里的内容是「从会话历史整理出来的记忆」

- `sessions-index.md`：3 个会话的清单（时间、文件大小、消息量、主题）。
- `main-session-2026-11-27_to_2026-12-19.md`：主开发会话（288 MB）按日期整理的需求时间线与关键要点。
- `sessions/<会话id>/user-messages.md`：该会话的**全部人工消息原文**（含中途消息，带日期/类型标注）。
- `sessions/<会话id>/compaction-summaries/`：该会话的压缩摘要全文（去重；`_index.json` 记录每条的时间、来源、字数）。
- 汇总版见上一级 `../MEMORY.md` 与 `../USER-REQUIREMENTS.md`。

## 原始会话文件（未复制，体积很大，按需查阅）

```text
C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\
├── 67c24734-624b-429b-823f-fb2a89edc2ad.jsonl   288,505,919 B  （2026-11-27 ~ 2026-12-20，主开发会话）
├── 67c24734-624b-429b-823f-fb2a89edc2ad\        （子代理 43 个文件 91 MB + workflows 1 MB + tool-results 9 MB）
├── 3574bdd1-5b6f-4196-859a-a8c6fb92e806.jsonl     1,212,104 B  （2026-11-29 ~ 11-30）
├── 7def2ebf-29fa-4350-8cc0-35306d57397f.jsonl   ≈11.9 MB 且增长中（2026-12-28 起，本次会话）
│   └── 7def2ebf…\                               （子代理 52 个文件 48 MB）
└── memory\                                      本会话起写入（12 篇记忆 + MEMORY.md 索引；全量镜像在同级 docs-memory\）
```
