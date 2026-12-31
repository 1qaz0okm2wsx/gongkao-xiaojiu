# 公考小究 · 记忆与要求整理

> 整理时间：2026-12-30（2026-12-30 补全：拉取 GitHub 历史记忆 → 补写用户要求全集 → 抽出 3 个 Claude Code 会话的人工消息与压缩摘要 → 写入 Claude Code 格式记忆文件并同步到 Claude Code 项目 `memory/` 目录 → 改为纯索引 MEMORY.md、镜像移出 memory 目录、增加项目根 `CLAUDE.md` 入口）。本目录把三处来源的「记忆 / 要求」集中整理到项目文件夹：
> ① **GitHub 仓库（1qaz0okm2wsx/gongkao-xiaojiu）**的 `.workbuddy/memory/`（WorkBuddy 留下的项目记忆，5 个文件，当前版 + 历史版）；
> ② **项目文件夹的要求文件**（`公考应用.txt`、`gongkao-app/docs/2026-12-02-变更与文档冲突.md`、`已完成问题.md` §四 等）；
> ③ **本地 Claude Code 会话历史**（`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\`，本项目的 3 个会话 jsonl）。

## 目录结构

```text
docs/memory/
├── README.md                                 ← 本文件（索引与说明）
├── USER-REQUIREMENTS.md                      ← ★ 用户要求全集（要求文件 + 3 个会话 + GitHub 记忆 的汇总，后面执行先读这个）
├── MEMORY.md                                 ← 汇总后的长期记忆（一页速览）
├── sync-to-claude-code-memory.mjs            ← 「两手准备」同步脚本：node docs/memory/sync-to-claude-code-memory.mjs
├── claude-code-memory/                       ← Claude Code 格式记忆文件（frontmatter name/description/metadata.type + [[链接]]；同步到 Claude Code memory 根目录）
│   ├── MEMORY.md                             ← 记忆索引（每行一条）
│   ├── user-profile-and-preferences.md       ← 用户画像与偏好
│   ├── user-requirements-hard-rules.md       ← 铁律 B1–B34 + 2026-12-02 口径
│   ├── user-excluded-items.md                ← 用户明确不处理的事项
│   ├── feedback-working-style.md             ← 协作方式
│   ├── feedback-github-credentials-and-pull.md ← 读本机凭据/镜像拉取的正确做法
│   ├── feedback-memory-sync-two-places.md    ← 记忆两手准备规则
│   ├── project-status-and-backlog.md         ← 项目状态 + 待完善.md 核验结论
│   ├── project-data-facts.md                 ← 数据与仓库实测数字
│   ├── project-environment-and-build.md      ← 本机构建/打包/验证
│   └── reference-memory-sources.md           ← 全部记忆来源位置与重抽方法
├── github-workbuddy/                         ← GitHub 仓库 .workbuddy/memory/ 的原始文件（逐字节副本，5 个，与 GitHub HEAD blob 一致）
│   ├── MEMORY.md                             ← 项目长期备忘（WorkBuddy 原版）
│   ├── 2026-11-26.md / 27 / 28 / 30.md       ← 工作日志
│   └── history/                              ← 从 GitHub 拉取的历史版本（旧 commit 下的 MEMORY.md / 2026-11-26.md）
│       ├── README.md                         ← 各版本所在 commit、时间、差异说明
│       ├── MEMORY.md@f70462dd.md
│       ├── MEMORY.md@ae12cf43.md
│       ├── MEMORY.md@99b43c7e.md
│       └── 2026-11-26.md@f70462dd.md
└── claude-code/                              ← 本地 Claude Code 会话历史的整理
    ├── README.md                             ← 检查说明（memory 目录原本为空；本会话起写入）
    ├── sessions-index.md                     ← 3 个会话的清单（时间、大小、人工消息数、主题）
    ├── main-session-2026-11-27_to_2026-12-19.md  ← 主开发会话（275 MiB）的需求时间线与要点
    └── sessions/                             ← 每个会话的整理稿
        ├── 67c24734-…/user-messages.md        ← 160 条人工消息全文（89 主 + 71 中途）
        ├── 67c24734-…/compaction-summaries/   ← 23 篇去重压缩摘要 + _index.json
        ├── 3574bdd1-…/user-messages.md        ← 2 条人工消息
        ├── 7def2ebf-…/user-messages.md        ← 19 条人工消息（11 主 + 8 中途）
        └── 7def2ebf-…/compaction-summaries/   ← 1 篇压缩摘要 + _index.json
```

## 两手准备（用户 2026-12-30 定的规则，长期有效）

- 项目内 `docs/memory/` 是**真源、完整版**；Claude Code 项目记忆目录 `C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\memory\` 是**第二份**（即 Claude Code 的 auto-memory 目录，`~/.claude/settings.json` 里 `autoMemoryEnabled: true`）：
  - `memory\` 根目录：只放 `claude-code-memory/*.md` 的副本（12 篇记忆 + 纯索引 `MEMORY.md`）。**Claude Code 会话启动时会把 `MEMORY.md` 全文注入上下文**（system-reminder「Contents of …\memory\MEMORY.md (user's auto-memory, persists across conversations)」），其余记忆文件按 frontmatter `description` 被 recall 或按需读取；
  - `C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\docs-memory\`：本目录的全量镜像（放在 `memory\` 的**同级**而不是里面 —— Claude Code 的 memory scan 会递归子目录，不能把几十个非记忆 md 塞进 `memory\`）。
- **项目根 `CLAUDE.md`**（第三重保险）：在项目文件夹或其任意子目录打开的会话都会加载它，里面写着「先读 docs/memory 的哪些文件 + 长期硬规则摘要 + 同步命令 + 当前待办」。原因：auto-memory 目录按 cwd 的 sanitized 名定位，在 `gongkao-app` 等子目录开会话会换成另一个 key，而 `CLAUDE.md` 始终被加载。
- **每次准备上传 GitHub / 每次上传完 / 每次改了记忆**，都重新跑一遍同步脚本：
  `node docs/memory/sync-to-claude-code-memory.mjs`（幂等：覆盖 `memory\` 根目录 13 个 md + 重写 `…\docs-memory\` 镜像 60 个文件 + 清理旧位置 `memory\docs-memory\`）。
- 反向：若未来会话在 Claude Code 记忆目录新增/改了记忆文件，先同步回 `docs/memory/claude-code-memory/` 再跑脚本。
- 去重但写详细：同一事实只在一处权威表述、别处 `[[链接]]`；保留背景、路径、数字、原话，确保任何模型都能看懂。

## 来源说明

| 来源 | 位置 | 状态 |
|---|---|---|
| GitHub 仓库记忆 | `.workbuddy/memory/`（在项目根，随克隆已下载） | **5 个文件全部与 GitHub HEAD 的 blob sha 一致**（`git hash-object` = API `sha`）：`MEMORY.md 0b3309e0…`、`2026-11-26.md c88d6555…`、`2026-11-27.md 051fbdc2…`、`2026-11-28.md e3e5e164…`、`2026-11-30.md d3cd24ff…`。**本目录 `github-workbuddy/` 是其副本** |
| GitHub 记忆历史版本 | 5 次提交（`f70462dd`、`ae12cf43`、`99b43c7e`、`dcd4781b`、`c27391da`） | 通过 GitHub API 拉取；只有 3 个旧版 `MEMORY.md` 与 1 个旧版 `2026-11-26.md` 与 HEAD 不同（差异均为后来新增的行，无删除），放在 `github-workbuddy/history/`（详见其中 README）。`2026-11-27/28/30.md` 是 2026-12-19 v0.7.3 时补传的 |
| GitHub 其它位置 | 仓库 `docs/`、gists、issues、releases、其它分支 | 无记忆文件：`docs/` 只有 `FENBI_UPDATE.md`；gists 0；issues 0；只有 `main` 一个分支；Release 资产只有安装包与题库 7z。`.zwork/background/*.log`（12 个）是 2026-11-25 的构建日志，不是记忆文件 |
| 本地 Claude Code `memory/` | `~/.claude/projects/C--Users-lmh12-Desktop-----/memory/` | **原本为空**（无任何记忆文件，会话历史中也从未写入过）；**2026-12-30 本会话起写入**：12 个记忆 md + 纯索引 `MEMORY.md`（共 13 个）；全量镜像在同级 `…\C--Users-lmh12-Desktop-----\docs-memory\`（见上「两手准备」）。项目根另有 `CLAUDE.md` 入口 |
| 本地 Claude Code 会话历史 | 同目录 3 个 `.jsonl` | ① 主开发会话 `67c24734…`（2026-11-27 → 12-20，288 MB，**160 条人工消息 = 89 主 + 71 中途**）；② 整理文档会话 `3574bdd1…`（11-29 → 11-30，2 条）；③ 本次会话 `7def2ebf…`（12-28 起，**19 条 = 11 主 + 8 中途**）。中途消息是 `queue-operation/enqueue` 而非 `type:user`。整理稿在 `claude-code/sessions/` |
| 项目要求文件 | `公考应用.txt`（需求任务书：§B 工程铁律 B1–B34 + 提示词 0–14 + 2026-12-02 追加需求）；`gongkao-app/docs/2026-12-02-变更与文档冲突.md`（冲突 1–10 与用户裁定）；`已完成问题.md` §四（用户明确不处理）；`问题追踪.md` §二 | 已全部读过，要点汇总在 `USER-REQUIREMENTS.md` |

## 与原始文件的关系

- `github-workbuddy/` 里的文件是 `.workbuddy/memory/` 的**逐字节副本**，原始文件未改动；`history/` 是按 GitHub 历史提交拉取的旧版。
- `MEMORY.md`、`USER-REQUIREMENTS.md` 与 `claude-code/` 下的文件是**整理稿**：把 GitHub 记忆、项目要求文件、Claude Code 会话历史合并/提炼，便于速览；细节回查原文。
- `USER-REQUIREMENTS.md` 是「用户要求」的唯一入口：总纲/铁律 → 功能口径 → 按时间线的会话追加要求 → 不处理事项 → 协作方式 → 执行检查清单。
- `claude-code-memory/` 是 Claude Code 记忆格式的提炼版（12 篇 + 索引），与上面的长文内容一致但更适合模型按需加载。
- 本目录全部文件（60 个）已随 **v0.7.4**（2026-12-31）提交并上传到 GitHub `docs/memory/`；`.workbuddy/memory/` 5 个原始记忆文件也同步上传。`待完善.md`、`CLAUDE.md`、根 `PROGRESS.md`/`PITFALLS.md`/`IMPROVEMENTS.md`/`问题追踪.md`/`项目现状总览.md` 已一并入库。
