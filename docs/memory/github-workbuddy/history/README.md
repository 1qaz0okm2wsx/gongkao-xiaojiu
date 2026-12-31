# GitHub 记忆文件 · 历史版本（全部从 GitHub 拉取）

来源：`https://github.com/1qaz0okm2wsx/gongkao-xiaojiu` 仓库 `.workbuddy/memory/`。
通过 GitHub API `GET /repos/1qaz0okm2wsx/gongkao-xiaojiu/contents/.workbuddy/memory/<file>?ref=<commit>` 拉取。
文件名后缀 `@<commit>` 为该版本所在的提交（短 sha）。

| 文件 | 所在提交 | 提交时间 (UTC) | 大小 | 说明 |
|---|---|---|---:|---|
| `MEMORY.md@f70462dd.md` | `f70462dd` | 2026-11-26 15:28 | 2,175 B | 初始版（项目名「公考刷题工作台」） |
| `MEMORY.md@ae12cf43.md` | `ae12cf43` | 2026-11-26 15:51 | 2,147 B | 按 .gitattributes 统一行尾为 LF（内容同上） |
| `MEMORY.md@99b43c7e.md` | `99b43c7e` | 2026-11-26 15:52 | 2,449 B | 更名「公考小究」：新增「项目正式名称 / 旧数据目录迁移」一条 |
| `2026-11-26.md@f70462dd.md` | `f70462dd` | 2026-11-26 15:28 | 3,315 B | 工作日志初版（与当前版仅差末尾空行/行尾） |

说明：

- 当前 HEAD 的 5 个文件（`../MEMORY.md`、`../2026-11-26.md`、`../2026-11-27.md`、`../2026-11-28.md`、`../2026-11-30.md`）与 GitHub `main` 的 blob 逐一比对一致（`git hash-object` = GitHub API `sha`）。
- `.workbuddy/memory/2026-11-27.md`、`2026-11-28.md`、`2026-11-30.md` 是 2026-12-19 发布 v0.7.3（`c27391da`）时补传的——更早的提交里只有 `MEMORY.md` 与 `2026-11-26.md`。
- 历史版本与 HEAD 的差异只有新增行（没有删改内容）：`99b43c7e` 增加「更名/迁移」一条；`dcd4781b`（v0.3.0）增加「GitHub 备份仓库」一条；`c27391da`（v0.7.3）增加「不要用 `cpSync(recursive)`」一条。
- 除本目录外，GitHub 上再无其它「记忆文件」：仓库只有 `main` 一个分支；`docs/` 只有 `FENBI_UPDATE.md`；gists 为 0；issues 为 0；Release 资产只有安装包与题库 7z。
- `.zwork/background/*.log`（12 个）是 2026-11-25 的构建日志（npm/node-gyp），不是记忆文件，随仓库已在本地。
