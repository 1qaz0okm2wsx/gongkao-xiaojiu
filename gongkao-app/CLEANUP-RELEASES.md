# 打包目录清理与交付说明（2026-12-02 更新）

> **当前唯一交付目录：`gongkao-app/release/`**
> 唯一安装包：`release/公考小究-0.7.0-x64-setup.exe`（约 572 MB）
> 交付目录里还有 `安装说明.txt` 与 `install-from-ascii-path.cmd`（中文路径安装器闪退的解决办法）。
> 安装包内 `resources/content-packs/fenbi-real-papers` 为内容包；**当前源码与安装包均为 39 套 / 3,491 题**。测试内容包不随安装包分发。

## 现状

- 历史上 `release` / `release-current` / `release-v2` … `release-v7` 等重复目录已经清理，
  现在只剩 `release`（`electron-builder.yml` 的 `directories.output` 已固定为 `release`）。
- `release/win-unpacked` 已用最终构建完整替换（Electron 运行时齐全，`verify:package` 第 12 项通过）；
  若之后再次遇到 asar 被 Defender / smartscreen 持有句柄导致覆盖失败，按下方「打包到临时目录再复制」处理。
- 需要回放「打包后的真实运行」时，**只用固定目录 `.cache/package-out`**，复制回 `release` 后立即执行
  `npm run cache:clean:apply` 清理；**不要**再建 `package-out-final2`、`package-out-fixes3` 之类的新目录。
  这类目录每个约 1.8GB，曾在 `.cache` 堆到 27GB（见 `PITFALLS.md` P9 / `已完成问题.md` GK-32、GK-35）。
- 清理规则集中在 `scripts/cache-rules.mjs`（有 `tests/cleanCache.test.ts` 49 例单测），
  `npm run cache:clean` 会报告所有可清理项；默认保留 `db-archive`、爬虫队列与 electron/npm 工具链缓存，
  只有 `--deep` 才删除 `db-archive`。

## 以后打包（固定单一目录）

```powershell
. .\env.ps1
npm run package        # → release/公考小究-<版本>-x64-setup.exe
```

若 `release/win-unpacked` 的 asar 被占用导致覆盖失败，**不要新建 v2/v3 目录**：

```powershell
# 1) 先结束可能占用 asar 的进程
Get-Process -Name smartscreen,公考小究 -ErrorAction SilentlyContinue | Stop-Process -Force

# 2) 仍失败 → 打包到固定临时目录，只把 setup.exe 复制进 release
npm run cache:clean:apply
npx electron-builder --win --config electron-builder.yml -c.directories.output=.cache/package-out
Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe' 'release\' -Force
Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe.blockmap' 'release\' -Force
# 3) 复制完立刻清掉临时目录，避免下次再堆一份 1.8GB
npm run cache:clean:apply
```

## 安装包使用注意

**NSIS 安装器从「父目录含中文」的路径启动会直接退出（exit 2，无提示）**。
请让用户使用 `release/install-from-ascii-path.cmd`（自动复制到 `C:\Users\<用户名>\` 再启动），
或手动把 setup.exe 复制到纯英文路径（桌面根目录即可，文件名可以是中文）。

## 残留 asar 的清理（需要重启后）

`release/win-unpacked/resources/app.asar` 的句柄通常重启后释放；如需彻底清掉旧解包目录：

```powershell
cd "C:\Users\lmh12\Desktop\公考小究\gongkao-app"
Get-Process -Name smartscreen,公考小究 -ErrorAction SilentlyContinue | Stop-Process -Force
Remove-Item 'release\win-unpacked' -Recurse -Force
```

保留 `release` 目录本身与安装包。
