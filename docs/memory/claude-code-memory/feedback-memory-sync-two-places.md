---
name: feedback-memory-sync-two-places
description: 记忆「两手准备」规则——每次上传 GitHub 的记忆文件必须同时写到项目 docs/memory/ 和 Claude Code 项目记忆目录，两处保持同步、去重但写详细
metadata:
  type: feedback
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# 记忆两手准备（用户 2026-12-30 定的长期规则）

用户原话：「不仅要拉取 github 上的每次的记忆文件到本地，并且还要将本项目文件夹里面有好几个会话中与项目相关的会话记忆内容以及文件，复制到文件中，并且时刻更改方便上传 github……还有所有的记忆文件每次上传到 github 时都要写入 claude code 里面的本项目文件夹的记忆里面去，做好两手准备，你将所有记忆整理好后先全部放到项目文件夹里面（一样的要去重，但是为确保每次每个模型都认识知道在说什么是什么内容，所以记忆文件里面以后包括整理的都要写详细）」。

## 两个位置（内容保持同步）

1. **项目文件夹（真源、完整版）**：`C:\Users\lmh12\Desktop\公考小究\docs\memory\`
   - `USER-REQUIREMENTS.md`（用户要求全集）、`MEMORY.md`（汇总长期记忆）、`README.md`（索引）
   - `github-workbuddy/` + `github-workbuddy/history/`（GitHub `.workbuddy/memory/` 当前版与历史版原文）
   - `claude-code/`（3 个会话的 `user-messages.md`、`compaction-summaries/`、`sessions-index.md`）
   - `claude-code-memory/`（Claude Code 格式的记忆文件：frontmatter `name/description/metadata.type` + `[[链接]]`）
2. **Claude Code 项目记忆目录**（`~/.claude/projects/C--Users-lmh12-Desktop-----\memory\`，即本项目文件夹的 auto-memory）
   - 根目录只放 Claude Code 格式记忆文件（12 篇）+ 纯索引 `MEMORY.md`（每行一条 `- [标题](file.md) — hook`，无标题/无引用块）
   - `docs/memory/` 的全量镜像放在**同级**的 `C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\docs-memory\`（**不要**放进 `memory\` 里：Claude Code 的 memory scan 会递归子目录，镜像里几十个非记忆 md 会被当成候选记忆污染 recall）
3. **项目根 `CLAUDE.md`**（`C:\Users\lmh12\Desktop\公考小究\CLAUDE.md`）：Claude Code 在任何子目录开会话都会加载它；里面写明「先读 docs/memory 的哪些文件、长期硬规则摘要、记忆同步命令、待完善.md 的用法」。这是第三重保险（auto-memory 索引 + 记忆文件 + CLAUDE.md 入口）。

## Claude Code 怎么读这些记忆（2026-12-30 实测，Claude Code 2.1.356）
- `~/.claude/settings.json` 有 `"autoMemoryEnabled": true`；auto-memory 默认目录 = `~/.claude/projects/<sanitized-cwd>/memory/`（本项目 cwd `C:\Users\lmh12\Desktop\公考小究` → `C--Users-lmh12-Desktop-----`；在 `gongkao-app` 等子目录开会话会换成另一个 key，所以还要靠根目录 `CLAUDE.md`）。
- 会话启动时，`memory\MEMORY.md` 的全文作为 `<system-reminder>`（"Contents of …\memory\MEMORY.md (user's auto-memory, persists across conversations):"）注入上下文；各记忆文件由 memory recall（按 frontmatter `description` 选，最多 5 条）或模型按需读取。
- `MEMORY.md` 有**索引读取上限**，超出部分静默丢弃 → 只写一行一条的索引，正文放记忆文件里；索引太长会被截断。
- 记忆 frontmatter 用 `name` / `description` / `metadata.type`（+ `originSessionId`、`modified` 与其它项目的真实记忆文件一致）。
- 另一项目（张弓）的会话 jsonl 实证：注入的正是 `MEMORY.md` 的原始行。

## 规则

- **每次准备上传 GitHub / 每次上传完**（以及每次新增/修改记忆），都把这批记忆文件同步写入上面两个位置；不能只写一处。
- Claude Code 记忆文件格式：frontmatter `name`（kebab-case）、`description`（一行，用于回忆时判断相关性）、`metadata.type`（user | feedback | project | reference）；正文里用 `[[name]]` 链接相关记忆；`MEMORY.md` 只放索引行（`- [标题](file.md) — 一句话`），不放正文。
- 去重：同一事实只保留一处权威表述，别处用链接；但**写详细**——「确保每次每个模型都认识知道在说什么是什么内容」，不要为了短而省略背景、路径、数字、原话。
- 新拉下来的 GitHub 记忆历史版本放 `github-workbuddy/history/`；会话记忆整理稿放 `claude-code/sessions/<会话id>/`。
- 同步脚本（可重跑）：`node docs/memory/sync-to-claude-code-memory.mjs` —— 把 `docs/memory/claude-code-memory/*.md` 复制到 `…\memory\` 根目录，把 `docs/memory/` 全量镜像到 `…\C--Users-lmh12-Desktop-----\docs-memory\`，并清理旧位置 `…\memory\docs-memory\`。
- 反向同步：若未来会话直接在 Claude Code 记忆目录新增/修改了记忆文件，要把它同步回 `docs/memory/claude-code-memory/`（真源）再跑一遍脚本。
- 每次改完 `docs/memory/` 都要重新跑脚本（幂等、可重跑），保证两处逐字节一致。

**Why:** 用户不确定下次哪个模型/哪个入口会读记忆（项目内 vs Claude Code 自动加载），所以两手都要有、都要详细。
**How to apply:** 每次任务收尾、上传前检查两处是否都有最新内容；改了一处必须同步另一处。参见 [[reference-memory-sources]]、[[user-profile-and-preferences]]。
