# 会话记忆整理稿（`claude-code/sessions/`）

来源：`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\<会话id>.jsonl`（本项目 3 个会话，原文未复制，体积 288 MB / 1.2 MB / ≈12 MB）。
整理时间：2026-12-30。不修改原文。

## 每个会话目录里有什么

```text
sessions/<会话id>/
├── user-messages.md            该会话全部人工消息原文，按时间编号
└── compaction-summaries/       该会话的上下文压缩摘要（去重后）
    ├── NN_YYYY-MM-DD_HH-MM.md  第 NN 篇摘要（UTC 时间戳）
    └── _index.json             编号、文件名、时间戳、字符数、去重前的原始重复文件名
```

## 三个会话

| 会话 id | 时间 | 人工消息 | 压缩摘要 | 主题 |
|---|---|---:|---:|---|
| `67c24734-624b-429b-823f-fb2a89edc2ad` | 2026-11-27 → 12-20 | **160 条 = 89 主 + 71 中途**（53,436 字符） | 23 篇（去重前 28 条记录） | 主开发会话：题库抓取、功能开发与修复、v0.4.0 → v0.7.3 |
| `3574bdd1-5b6f-4196-859a-a8c6fb92e806` | 2026-11-29 → 11-30 | 2 条（0 中途） | 0 篇 | 生成 `项目现状总览.md`、改写 `公考应用.txt` |
| `7def2ebf-29fa-4350-8cc0-35306d57397f` | 2026-12-28 起（进行中） | **19 条 = 11 主 + 8 中途**（44,193 字符） | 1 篇（2026-12-30 10:54） | 本次会话：仓库转 public、镜像克隆、下载题库 7z、整理记忆、核验审计报告写 `待完善.md` |

## 提取规则（重抽时照此）

- 逐行 `JSON.parse` 读 `.jsonl`。
- **主消息**：`type:"user"` 且内容为人工输入的字符串/文本块；剔除 `tool_result`、`isCompactSummary`（续接摘要）、`task-notification`、`/command`、`local-command`、`[Request interrupted]`、`system-reminder`、`/compact`、Hookify 报错回显。
- **中途消息（很容易漏）**：`type:"queue-operation", operation:"enqueue"` 的记录，其 `content` 是用户在 Claude 干活途中补发的消息（人工在输入框排队发送）。过滤非人类内容后与主消息按时间合并，在 `user-messages.md` 里标〔中途〕。
- **压缩摘要**：`isCompactSummary:true` 的 `type:"user"` 记录（content 是摘要文本）；同一摘要在 jsonl 里可能重复出现多次，按内容去重，文件名用时间戳 `NN_YYYY-MM-DD_HH-MM.md`（UTC）。
- 未复制：`subagents/`（主会话 43 文件 91 MB；本次 52 文件 48 MB）、`workflows/`、`tool-results/`（8.9 MB）—— 需要时直接去原目录读。

## 相关
- 逐条要求汇总：`../../USER-REQUIREMENTS.md` §4（按时间线，含中途消息补录）。
- 会话清单与要点：`../sessions-index.md`、`../main-session-2026-11-27_to_2026-12-19.md`。
- 来源位置与重抽方法：`../../claude-code-memory/reference-memory-sources.md`。
