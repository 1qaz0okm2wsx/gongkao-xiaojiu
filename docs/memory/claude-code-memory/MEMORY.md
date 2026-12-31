# 公考小究 · Claude Code 记忆索引（MEMORY.md）

> 本目录 = Claude Code 格式的记忆文件（frontmatter `name` / `description` / `metadata.type`，正文用 `[[name]]` 互链）。
> 项目文件夹完整版在 `C:\Users\lmh12\Desktop\公考小究\docs\memory\`；本目录与同级的 `docs-memory/`（`C:\Users\lmh12\.claude\projects\C--Users-lmh12-Desktop-----\docs-memory\`）是同步镜像（两手准备，见 feedback-memory-sync-two-places）。
> 整理时间：2026-12-30。项目：公考小究（gongkao-xiaojiu，v0.7.3，commit ed8ac14a）。

- [用户画像与偏好](user-profile-and-preferences.md) — 用户是谁、说话与交付偏好（中文/表格/全自动/不让人操作/不动 Edge）
- [用户硬性要求（铁律 B1–B34 + 口径）](user-requirements-hard-rules.md) — 公考应用.txt §B 铁律、2026-12-02 口径；改代码前必读
- [用户明确不处理的事项](user-excluded-items.md) — 明文存储不处理、PDF 不需要、沙箱不需要、待裁决的冲突 10 等
- [协作方式](feedback-working-style.md) — 先核实再改、不缩小范围、不中途停、进度可见、并行代理≤3 不用 Workflow
- [GitHub 凭据与镜像拉取](feedback-github-credentials-and-pull.md) — git credential fill 正确写法（不弹窗）、gh-proxy、不下载安装包
- [真实测试=打包+在项目文件夹运行应用测试](feedback-real-testing-packaged-app.md) — 2026-12-31 用户要求：必须打包并运行打包后的应用测试，不能只跑单个测试文件
- [可见界面+模拟真人真实点击做题+每步截屏](feedback-visible-real-person-testing.md) — 2026-12-31 追加：显示应用界面、真实点击按钮（不用测试文件/代码点击）、模拟真人做题、每步后台截屏检查、不置顶
- [记忆两手准备规则](feedback-memory-sync-two-places.md) — 每次上传 GitHub 必须同时写入 docs/memory 与 Claude Code memory 目录
- [项目状态与待办](project-status-and-backlog.md) — v0.7.3 基线、待完善.md 182 条核验结论（136/37/7/2）、P0 清单、修复顺序
- [数据与仓库实测数字](project-data-facts.md) — 7,474 行测卷/887,538 题位、1,652 申论卷、0 PDF、13,155 被跟踪忽略文件、102+5 IPC
- [本机环境与构建打包](project-environment-and-build.md) — 四关命令、TEMP 指向项目内、electron-builder 用法、踩坑
- [记忆与要求来源](reference-memory-sources.md) — docs/memory 结构、GitHub 历史版本、Claude Code 会话 jsonl 与中途消息格式
