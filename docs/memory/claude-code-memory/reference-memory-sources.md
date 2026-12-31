---
name: reference-memory-sources
description: 公考小究全部记忆/要求来源的位置与目录结构（docs/memory 结构、.workbuddy/memory、Claude Code 会话 jsonl 与中途消息的 queue-operation 格式、GitHub 历史版本、提取脚本思路）
metadata:
  type: reference
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 记忆与要求来源清单（去哪找、怎么重抽）

## 1. 项目文件夹（真源，完整版）：`C:\Users\lmh12\Desktop\公考小究\docs\memory\`
```
docs/memory/
├── README.md                     索引与来源说明
├── USER-REQUIREMENTS.md          ★ 用户要求全集（§0 来源 / §1 总纲 / §2 铁律 B1–B34 / §3 功能口径 / §4 会话追加要求按时间 / §5 不处理 / §6 协作方式 / §7 检查清单）
├── MEMORY.md                     汇总长期记忆（一页速览）
├── claude-code-memory/           Claude Code 格式记忆文件（本目录的源；同步到 ~/.claude/projects/.../memory/）
├── github-workbuddy/             GitHub 仓库 .workbuddy/memory/ 原文（5 文件，与 HEAD blob 一致）
│   └── history/                  从 GitHub 历史 commit 拉取的旧版（MEMORY.md@f70462dd / @ae12cf43 / @99b43c7e、2026-11-26.md@f70462dd + README）
└── claude-code/
    ├── README.md / sessions-index.md / main-session-2026-11-27_to_2026-12-19.md
    └── sessions/<会话id>/user-messages.md + compaction-summaries/NN_日期_时间.md + _index.json
```
- Claude Code 项目记忆目录：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\memory\`（auto-memory：根目录 = 12 篇 claude-code-memory 的副本 + 纯索引 `MEMORY.md`，会话启动时自动注入该索引）；`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\docs-memory\` = 本目录全量镜像（与 `memory\` 同级，避免被 memory scan 递归扫到）；项目根 `C:\Users\lmh12\Desktop\公考小究\CLAUDE.md` = 子目录开会话也会加载的入口提示。见 [[feedback-memory-sync-two-places]]。

## 2. 要求文件（项目根与 gongkao-app）
- `公考应用.txt`（736 行）：第 1 行 `@定时任务`；【2026-12-02 追加需求 / 当前口径】；§A 快照；§B 铁律 B1–B34；§C 提示词 0–9；§D 提示词 10–14；§E 流程；§F 速查；§G 收工验收清单。
- `gongkao-app/docs/2026-12-02-变更与文档冲突.md`（冲突 1–10 与用户裁定；冲突 10 出题难度 ⏳）。
- `已完成问题.md` §四（用户明确不处理）、`问题追踪.md` §二（架构口径）、`PROGRESS.md`、`PITFALLS.md`、`IMPROVEMENTS.md`、`项目现状总览.md`、`问题清单.md`。
- `待完善.md`（项目根，本次核验产出；见 [[project-status-and-backlog]]）。

## 3. GitHub 上的记忆：`1qaz0okm2wsx/gongkao-xiaojiu` → `.workbuddy/memory/`
- HEAD 5 个：`MEMORY.md`（2,778 B / blob `0b3309e0…`）、`2026-11-26.md`（`c88d6555…`）、`2026-11-27.md`（`051fbdc2…`）、`2026-11-28.md`（`e3e5e164…`）、`2026-11-30.md`（`d3cd24ff…`）。本地 `.workbuddy/memory/` 与 GitHub HEAD blob sha 一致（`git hash-object` = API `sha`）。
- 历史：5 个 commit 碰过：`f70462dd`（11-26 15:28 首次）、`ae12cf43`、`99b43c7e`（11-28 加「更名/迁移」行）、`dcd4781b`、`c27391da`（2026-12-19 v0.7.3，新增 11-27/28/30 三篇）。差异均为新增行。旧版在 `github-workbuddy/history/`。
- 其它位置无：gists 0、issues 0、仅 `main` 分支、`docs/` 只有 `FENBI_UPDATE.md`、Release 只有安装包与题库 7z；`.zwork/background/*.log`（12 个，2026-11-25）是 npm 构建日志，不是记忆。

## 4. 本地 Claude Code 会话（原文 jsonl）
目录：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`
- `67c24734-624b-429b-823f-fb2a89edc2ad.jsonl`（主开发会话，288 MB，2026-11-27 → 12-20）：149,892 行；23 个去重压缩摘要（28 条 isCompactSummary）；**160 条人工消息 = 89 条主消息（`type:"user"` 人工输入）+ 71 条中途消息**（原始候选 type:user 103 条、queue-op enqueue 77 条，过滤命令/续接/通知后得到 160）；总 53,436 字符。
- `3574bdd1-5b6f-4196-859a-a8c6fb92e806.jsonl`（整理文档会话，11-29 → 11-30）：2 条人工消息。
- `7def2ebf-29fa-4350-8cc0-35306d57397f.jsonl`（本次会话，2026-12-28 起）：**19 条人工消息 = 11 条主消息 + 8 条中途消息**（44,193 字符）；1 个压缩摘要。
- ⚠️ **中途消息在 jsonl 里不是 `type:"user"`**，而是 `type:"queue-operation", operation:"enqueue"` 的 `content` 字段（人工在 Claude 干活途中补发的消息）。第一次只抽 type:user 会漏掉 77+8 条，里面有大量额外要求（不沙箱、≤3 并行、对齐粉笔 UI、每模块测试题量 15、导入进度右上角+响铃、打开试卷 JSON 写个人数据、专项题库应 0、组卷题量 20/15/30/10/35/20、申论 5 模块直接显示、不关界面、考点目录保持上次展开、先解释再改、后台按需加载数据库、JSON 分片别太大、打包应用要上传、怎么还是用 git 另一个账号、依赖不打包/公开+从 GitHub 拉取、上传成功后转不公开……）。抽的时候要合并 queue-op enqueue（按 isHuman 过滤）并按时间排序。
- 子目录：`subagents/`（主会话 43 文件/91 MB；本次 52 文件/48 MB，每文件是子代理记录）、`workflows/`、`tool-results/`（8.9 MB）。**未复制原文**（体量大）；需要时按会话 id 去原目录读。
- 提取脚本（临时）：`C:\Users\lmh12\AppData\Local\Temp\audit-verify\`：`extract_user_msgs.cjs`（→ `msgs-67c2.json` / `msgs-7def.json` / `msgs-3574.json`）、`extract_summaries.cjs`（→ `summ-67c2/` 28 个、去重 23）、`scan_types.cjs`、`build_doc.cjs`（生成 `待完善.md`）、`gh.mjs`（GitHub API）。重建思路：按行 JSON.parse，取 `type==='user'` 且 content 为字符串或含 text 块且非 `tool_result` 的 → 人工消息；取 `isCompactSummary` 的 → 摘要；取 `queue-operation/enqueue` → 中途消息；摘要文件名带时间戳 `NN_YYYY-MM-DD_HH-MM.md`。

## 5. 读取顺序建议（下次会话）
1. `~/.claude/projects/.../memory/MEMORY.md`（自动加载的索引）→ 本文件所链接的记忆文件。
2. 需要原文细节：`docs/memory/USER-REQUIREMENTS.md` → `公考应用.txt` → `待完善.md` → `.workbuddy/memory/*.md` → `docs/memory/claude-code/sessions/...`。

**Why:** 用户批评过「记忆文件和要求文件都很多，你结果全部没看了」「同项目文件夹的会话记忆你不会看」；本文件让任何模型能快速定位全部来源。
**How to apply:** 回答要求/历史类问题前先读 `USER-REQUIREMENTS.md`；新增来源时更新本文件与 `docs/memory/README.md`。参见 [[feedback-memory-sync-two-places]]、[[project-data-facts]]。
