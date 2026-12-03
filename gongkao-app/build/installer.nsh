; installer.nsh — NSIS 自定义安装脚本（electron-builder 会 include 本文件）
;
; 背景（本机实测）：Chromium 沙箱 / crashpad 在部分受控 Windows 环境会被拦截，
; 打包后的 exe 直接双击会在初始化阶段以 0x80000003 退出；带 `--no-sandbox` 时正常。
; 本项目是个人离线应用，用户明确要求不使用沙箱。electron-builder 默认创建的快捷方式
; 不带参数，因此在安装完成后用同样的路径重建快捷方式，附加兼容参数。
;
; 说明：Chromium 接受这些标准开关；`--remote-debugging-port` 之类会被 Electron 当坏选项拒绝，
; 所以这里只放经过实机验证的三个开关。

!macro customInstall
  StrCpy $0 "--no-sandbox --disable-gpu --disable-breakpad"

  ; 安装完成即创建桌面个人数据目录（不等到第一次做题）。
  ; 应用启动时还会再检查一次；目录已存在时只补缺失子目录，不覆盖用户文件。
  CreateDirectory "$DESKTOP\gongkao-xiaojiu"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\行测"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\申论"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\错题"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\收藏"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\笔记"
  CreateDirectory "$DESKTOP\gongkao-xiaojiu\练习历史"

  ; 桌面快捷方式（用户可能选择不创建）
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
  ${ifNot} ${isNoDesktopShortcut}
    CreateShortCut "$newDesktopLink" "$appExe" "$0" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${endIf}
  !endif

  ; 开始菜单快捷方式
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    CreateShortCut "$newStartMenuLink" "$appExe" "$0" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  !endif
!macroend
