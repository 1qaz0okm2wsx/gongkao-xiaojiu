---
name: feedback-github-credentials-and-pull
description: 如何在不弹出登录框、不打印、不询问用户的前提下读本机 GitHub 凭据、调 API、用 gh-proxy 镜像拉取/上传；含踩坑记录
metadata:
  type: feedback
  originSessionId: 7def2ebf-29fa-4350-8cc0-35306d57397f
  modified: 2026-12-30T11:54:01Z
---

# GitHub 凭据读取 + 镜像拉取（用户明确要求这样做）

用户原话要点：「本地有（凭据）不要每次都让我用 git，里面储存的有，自己读取调用」「这东西也不要让我来操作，需要的东西你都能够打开」。

## 读令牌（不会弹窗的唯一写法）

```bash
printf 'protocol=https\nhost=github.com\nusername=1qaz0okm2wsx\npath=1qaz0okm2wsx/gongkao-xiaojiu\n\n' \
  | GIT_TERMINAL_PROMPT=0 git credential fill
```
输出是 `username=1qaz0okm2wsx` + `password=<40 位 PAT>`。拿到后只放在内存/HTTP 头里，**绝不打印、不写进命令行参数、不用 curl -H（会出现在 `ps` 里泄露）**。

- 本机 Windows 凭据管理器条目：`LegacyGeneric:target=git:https://github.com/1qaz0okm2wsx/gongkao-xiaojiu`，账号 `1qaz0okm2wsx`；另有一个账号 `dfghjgf-cloud` 的 `git:https://github.com` 条目 —— **多账号按仓库 owner 隔离**，本仓库只用 `1qaz0okm2wsx`，不要删另一个。
- ❌ 会弹出 GCM「Connect to GitHub」登录框（用户非常反感）的写法：`path=...gongkao-xiaojiu.git`（带 `.git`）、不带 `username=`、只给 `host`（返回空 token）。曾因此弹窗，用户原话「这东西也不要让我来操作」。
- 调用 GitHub API：用 Node `https`（`api.github.com`，头 `Authorization: Bearer <token>`、`User-Agent`）。之前放在 `C:\Users\lmh12\AppData\Local\Temp\audit-verify\gh.mjs` 的辅助脚本（`getToken()` + `api(pathOrUrl,{raw,outFile})`），临时目录可能被清理，需要时按上面方法重写。
- 令牌 scopes：`gist, repo, workflow`；`GET /user` → `1qaz0okm2wsx`。

## 拉取 / 下载

- 一律走镜像 `https://gh-proxy.com/` + 并发 + 可见进度；下载物全部放**项目文件夹**内。
- 2026-12-30 实测：空目录用 `https://gh-proxy.com/https://github.com/1qaz0okm2wsx/gongkao-xiaojiu.git` 做 `--depth 1` 稀疏克隆（29 个分区、10 路并发），拉下 `main` 全部 29,007 个文件，与 HEAD 一致；随后 `git remote set-url origin https://github.com/1qaz0okm2wsx/gongkao-xiaojiu.git`。
- 大响应（全量递归 tree）用 curl schannel 会 `exit 56` 断开 —— 改用本地克隆核对内容、contents 端点按路径取。
- 只下载**题库包** `gongkao-xiaojiu-question-bank-v0.7.3.7z`（257,333,197 字节，已校验）到项目根；**不要下载安装包 .exe**。
- GitHub 上记忆文件：`.workbuddy/memory/` 现有 5 个文件（HEAD blob 与本地一致），历史上 5 个提交碰过它（`f70462dd`→`ae12cf43`→`99b43c7e`→`dcd4781b`→`c27391da`）；旧版已拉到 `docs/memory/github-workbuddy/history/`。gists/issues 为 0，只有 `main` 分支，`docs/` 下无记忆，`.zwork/background/*.log` 是构建日志不是记忆。
- 仓库可见性：2026-12-19 按要求转 private；2026-12-30 本次会话按用户要求改回 public；**v0.7.4（2026-12-31）发布时保持 public**。
- **v0.7.4 发布（2026-12-31）**：`main` + tag `v0.7.4` 已推送；Release `https://github.com/1qaz0okm2wsx/gongkao-xiaojiu/releases/tag/v0.7.4`；资产 `gongkao-xiaojiu-0.7.4-x64-setup.exe`（本地 `release/公考小究-0.7.4-x64-setup.exe`，590,920,664 字节，SHA-256 `5558c8a5…a5772dcd`）与 `gongkao-xiaojiu-question-bank-v0.7.4.7z`（257,333,197 字节，SHA-256 `5f83d4ab…e0345ec7`，源文件 `gongkao-xiaojiu-question-bank-v0.7.3.7z` 字节未变上传改名，`tools/question-bank-manifest.json` 更新为 0.7.4/v0.7.4）。**完整记忆文件** `docs/memory/`（60 文件）+ `.workbuddy/memory/`（5 文件）+ `CLAUDE.md`/根文档随 main 提交上传；上传脚本 `.cache/gh-074.mjs`（读 token 不带 `.git`，不打印；上传走 `uploads.github.com`）。**联网注意**：本机 `git push` 直连反复 `Connection was reset`、`git ls-remote` 同样失败，改用 GitHub Git Data API（`.cache/api-push-074.mjs <commit> main -`：逐文件上传 blob 缓存 + 500 条分块增量建 tree + 建 commit + PATCH ref；单次 21k 条 tree 会 422 过大，并发 6 会触发二级限流需降到 2 并退避）。**上传后实测核对**：发布提交 `1a7f9b49`（`main` 与 tag `v0.7.4`），远端递归 tree 当前 8,400 blob（发布提交 8,399，其后追加核对记录与最终打开截图 2 个文档提交）与本地 0 差异，`docs/memory/` 60 + `.workbuddy/memory/` 5 + `tools/shots/` 287；Release id `505390895`，资产 id `978191902`（安装包 590,920,664 字节）与 `978210342`（题库 257,333,197 字节）state `uploaded`，GitHub API 返回的 `digest` 分别为 `sha256:5558c8a5…a5772dcd`、`sha256:5f83d4ab…e0345ec7`，与本地 SHA-256 完全一致；核对脚本 `.cache/verify-remote-074.mjs`、`.cache/verify-asset-digest-074.mjs`。

## 上传（以后提交记忆文件时）
- 提交/推送只用 `1qaz0okm2wsx` 账号凭据；推送不稳定的历史做法：固定 GitHub IP + 重试（见 `.cache/push-073.log` 经验）。
- 上传到 GitHub 的所有记忆文件必须同步写入两个地方，见 [[feedback-memory-sync-two-places]]。

**Why:** 用户明确要求全自动，任何登录框/手动操作都是违规；令牌泄露是安全事故。
**How to apply:** 需要 GitHub 时先按上面读令牌 → 用 node https 调 API 或 `git -c credential.helper=...` 非交互方式；不要运行会触发 GCM UI 的 git 命令。参见 [[user-profile-and-preferences]]、[[reference-memory-sources]]。
