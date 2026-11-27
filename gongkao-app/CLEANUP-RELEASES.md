# 打包目录清理与交付说明（2026-11-27 更新）

> **当前唯一交付目录：`gongkao-app/release/`**
> 唯一安装包：`release/公考小究-0.2.0-x64-setup.exe`（约 90.4 MB）
> 交付目录里还有 `安装说明.txt` 与 `install-from-ascii-path.cmd`（中文路径安装器闪退的解决办法）。
> 安装包内 `resources/content-packs/fenbi-real-2026-national` 为 100 道真实题库内容包；`content-packs/starter` 不随包。

## 现状

- 历史上 `release` / `release-current` / `release-v2` … `release-v7` 等重复目录已经清理，
  现在只剩 `release`（`electron-builder.yml` 的 `directories.output` 已固定为 `release`）。
- `release/win-unpacked/resources/app.asar` **仍被系统进程持有句柄**（Defender / smartscreen 等），
  普通权限无法删除或改名，因此该子目录暂时保留一个旧 asar。它**不是本次交付物**，不影响安装包。
- 需要回放「打包后的真实运行」时，用 `.cache/package-out*` 临时目录即可（`.cache` 已被 gitignore）。

## 以后打包（固定单一目录）

```powershell
. .\env.ps1
npm run package        # → release/公考小究-<版本>-x64-setup.exe
```

若 `release/win-unpacked` 的 asar 被占用导致覆盖失败，**不要新建 v2/v3 目录**：

```powershell
# 1) 先结束可能占用 asar 的进程
Get-Process -Name smartscreen,公考小究 -ErrorAction SilentlyContinue | Stop-Process -Force

# 2) 仍失败 → 打包到项目内临时目录，只把 setup.exe 复制进 release
npx electron-builder --win --config electron-builder.yml -c.directories.output=.cache/package-out
Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe' 'release\' -Force
Copy-Item '.cache\package-out\公考小究-*-x64-setup.exe.blockmap' 'release\' -Force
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
