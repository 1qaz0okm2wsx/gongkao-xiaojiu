# 粉笔题库一键更新（fenbi:update）

> 目的：以后不需要让模型重新研究粉笔接口。一条命令完成「枚举 → 差异 → 登录态抓取 → JSON 落盘 → 目录/答案/PDF → 内容包 → 校验」，失败时给出错误码、原因、修复建议和完整日志。

## 1. 一键命令

最省事：直接双击项目根目录的 **`一键更新粉笔题库.cmd`**（会打开终端、运行更新、结束后暂停显示日志位置）。

或在终端里：

```bat
cd C:\Users\lmh12\Desktop\公考小究\gongkao-app

npm run fenbi:update          :: 行测 + 申论，全量增量更新（推荐）
npm run fenbi:update:shenlun  :: 只更新申论
npm run fenbi:update:xingce   :: 只更新行测
npm run fenbi:diagnose        :: 只做环境/登录/接口/目录诊断
```

首次或长时间未更新时，建议先运行一次诊断：

```bat
npm run fenbi:diagnose
```

## 2. 前置条件（很重要）

1. **Windows**：更新器通过 Windows UI Automation 操作用户已打开的 Edge。
2. **Edge 已登录粉笔**：打开 `https://www.fenbi.com`，确认右上角是已登录头像。
3. **Edge 里保留一个粉笔标签页**（任意粉笔页面）**或一个空白标签页**。
   - 更新器只会在该窗口里“选中标签页 / 在地址栏输入 javascript / 回车”，**不会新开、关闭或重启 Edge**，**不会复制浏览器配置或 Cookie**。
   - 如果既没有粉笔标签页也没有空白标签页，会报 `E_NO_REUSABLE_TAB`，请手动打开一个粉笔页面后重试。
4. **端口 8788 可用**：本地回传服务固定使用 8788（换端口会重新触发浏览器的 Private Network Access 权限）。如果 8788 被本工具旧进程占用，更新器会自动停止旧进程；被其他程序占用会报 `E_PORT_IN_USE`。
5. **磁盘 ≥ 2GB**：申论全量 JSON+PDF+内容包约 2GB。
6. **Node.js 18+**（项目已要求）。

> 更新结束后，抓取用的 Edge 标签页会停留在粉笔题库页（标题显示 `FENBI_CRAWL_DONE ...`）。本工具不会自动关闭它，用户可自行关闭；这样也方便下次继续复用同一个标签页。

## 3. 它到底做了什么（原理）

### 3.1 公开接口枚举目录（不需要登录）

```
行测：https://tiku.fenbi.com/api/xingce/comptroller/subLabels
      https://tiku.fenbi.com/api/xingce/comptroller/papers?labelId=..&toPage=..&pageSize=100
申论：https://tiku.fenbi.com/api/shenlun/comptroller/subLabels
      https://tiku.fenbi.com/api/shenlun/comptroller/papers?labelId=..&toPage=..&pageSize=100
```

`tools/fenbi-enumerate.mjs` 逐标签、逐页取完，按 paperId 去重，输出：

```
.cache/fenbi-update/<时间戳>/enumerated-xingce.json
.cache/fenbi-update/<时间戳>/enumerated-shenlun.json
```

行测会排除两个模拟题标签（`2972` / `2906`）：国考模拟题、省考模拟题。申论包含小模考标签（3379）。

### 3.2 本地差异（不重复下载）

对每套卷计算本地路径：

```
行测：gongkao-app/历年试卷/题库/行测/<group>/<地区或卷别>/<year>/<source>-<paperId>.json
申论：gongkao-app/历年试卷/题库/申论/<考试类型>/<地区>/<year>/<source>-<paperId>.json
```

- 文件存在且大小正常 → 视为已下载，跳过。
- 不存在 / 小于 200 字节 → 加入待下载队列。
- `--force` → 全部重新下载（覆盖写）。
- `--limit N` → 只处理前 N 套（调试用）。

命名规则集中在：

- `tools/fenbi-paper-naming.mjs`（行测）
- `tools/fenbi-shenlun-naming.mjs`（申论）

已有 catalog 的卷优先沿用 catalog 的 source/folder，避免粉笔改名导致目录漂移。

### 3.3 登录态抓取（为什么必须借用浏览器）

粉笔的题目详情/答案接口需要登录 Cookie：

```
GET /api/{xingce|shenlun}/papers/{paperId}                  → info + encodeCheckInfo
GET /api/{xingce|shenlun}/universal/auth/solutions?type=7&id={paperId}&checkId=...
GET /api/xingce/solution/keypoints?ids=...                  → 行测考点
```

这些请求在 Node 里直接发会 401。更新器不读取/复制 Cookie，而是：

1. 启动仅监听 `127.0.0.1:8788` 的本地回传服务（`tools/shenlun-capture-server.mjs`）。
2. 用 PowerShell + UIA（`tools/uia-fenbi-inject.ps1`）找到用户 Edge 中的粉笔/空白标签页：
   - 选中标签页（`SelectionItemPattern`）；
   - 如果是空白页，只在该窗口地址栏导航到粉笔题库页；
   - 在地址栏输入 `javascript:void(fetch('http://127.0.0.1:8788/crawler.js').then(...eval))`。
3. 页面里的 `tools/fenbi-crawler.js` 用 `credentials:'include'` 调粉笔接口；结果 POST 回 8788。
4. 回传服务按队列的 `folder/source` 写 `<source>-<paperId>.json`。
5. 抓取脚本先做登录预检：第一套卷详情返回 401/403 时立即写 `loginRequired=true`，更新器报 `E_LOGIN_REQUIRED`，不会整批空跑。

这条链路只在**用户已打开的同一个 Edge 窗口**里操作；不新开/关闭标签，不碰浏览器配置。

### 3.4 落盘与后处理

抓取完成后按科目执行：

**行测**

1. `fenbi-catalog-add.mjs`：拉公开卷面 `/papers/{id}/sheet`，校验题量/章节/questionIds，把新卷追加进 `历年试卷/题库/行测/catalog.json`。
2. `fenbi-pdfkit-render.mjs --paper <id>`：已有官方 PDF 不覆盖；缺失的用源 JSON 本地渲染试卷 PDF。
3. `fenbi-answers-pdf.mjs --paper <id>`：生成 `历年试卷/题库答案及解析/行测/.../<source>-<paperId>-答案与解析.pdf`。
4. `fenbi-answers-mirror.mjs`：增量镜像答案 JSON（保留已生成 PDF）。
5. 若有新国考卷 → `fenbi-papers-import.mjs` + `build-content-pack.mjs` 重建 `fenbi-real-papers` 内容包。

**申论**

1. `fenbi-shenlun-catalog.mjs`：重算 `历年试卷/题库/申论/catalog.json`（真实题量/材料/图片/练习人数）。
2. `shenlun-pdf-render.mjs --paper <id>`：本地渲染试卷 PDF 与答案与解析 PDF（保留官方 PDF）。
3. `shenlun-answers-mirror.mjs`：源 JSON（info+solutions）镜像到 `历年试卷/题库答案及解析/申论/`，保留 PDF。
4. `shenlun-pdf-collect.mjs`：把试卷 PDF 收集为扁平目录。
5. `fenbi-shenlun-import.mjs`：JSON → 内容包 DTO（题干/材料/参考答案/解析/图片 data URI），图片索引会复用上次下载。
6. `build-content-pack.mjs`：重建 `fenbi-shenlun` 内容包（带 PDF）。

应用下次启动时 `content:ensureBundled` 会校验版本并幂等导入新内容包；也可在应用的「题库工作台」里手动点「校验并导入内置题库」。

### 3.5 校验

默认最后运行：

```bat
node tools/verify-content-pack.mjs
```

校验 manifest、分片 sha256、题量、题干指纹唯一、必填字段。图片校验（较慢，默认不跑）：

```bat
node tools/verify-images.mjs
```

## 4. 日志与报告（出错先看这里）

每次运行都有独立目录：

```
.cache/fenbi-update/<YYYYMMDD-HHmmss>/
  run.log                 全流程日志（含 SERVER / PROGRESS / RUN / OUT / ERROR）
  report.json             结构化结果：pending / crawl / postprocess / packs / errors
  enumerated-*.json       本次枚举的完整目录
  pending-*.json          实际抓取队列
  inject-*.json           UIA 注入结果（window/tab/navigated/ok/error）
  crawl-summary-*.json    crawler 回传的 success/failed 列表
  capture-*.log           本地回传服务日志
  edge-tabs.json          Edge 窗口/标签页快照
  *.log                   各子步骤完整输出（catalog / pack / pdf 等）
```

`.cache/fenbi-update/latest.json` 指向最近一次运行目录。

## 5. 常用参数

| 参数 | 说明 |
| --- | --- |
| `--subject all\|xingce\|shenlun` | 科目，默认 all |
| `--dry-run` | 只枚举 + 差异报告，不抓取、不写数据 |
| `--force` | 重新下载全部（覆盖已有 JSON） |
| `--limit N` | 只处理前 N 套，调试/试跑用 |
| `--no-pdf` | 不渲染 PDF（同时默认不重建内容包） |
| `--no-pack` | 不重建内容包 |
| `--no-verify` | 不跑内容包校验 |
| `--timeout-min N` | 抓取超时，默认 30 分钟 |
| `--port N` | 本地回传端口，默认 8788（不建议改） |
| `--out-dir <dir>` | 自定义本次运行日志目录 |
| `--keep-server` | 调试时保留本地回传服务 |
| `--verbose` | 异常时打印 stack |

示例：

```bat
:: 只试跑 3 套申论，看完日志再全量
npm run fenbi:update:shenlun -- --limit 3 --no-pack --no-verify

:: 强制重抓全部行测并重建包
npm run fenbi:update:xingce -- --force
```

## 6. 错误码与排查

| 错误码 | 含义 | 处理 |
| --- | --- | --- |
| `E_PLATFORM` | 非 Windows | 仅支持 Windows（UIA） |
| `E_ARGS` | 参数不合法 | 看命令帮助/文档 |
| `E_EDGE_NOT_RUNNING` | 没检测到用户 Edge | 打开 Edge，登录粉笔，保留一个标签页 |
| `E_NO_REUSABLE_TAB` | 没有粉笔/空白标签页 | 手动打开 `https://www.fenbi.com/spa/tiku/guide/catalog`，或保留一个空白标签页；工具不会自己开 Edge |
| `E_INJECT_FAILED` | 地址栏提交 javascript 失败 | 看 `inject-*.json` / `inject.log`；确认 Edge 没被其他窗口抢占焦点；重跑 |
| `E_LOGIN_REQUIRED` | 详情接口 401/403 | 在该 Edge 里重新登录粉笔，刷新题库页，重跑 |
| `E_PORT_IN_USE` | 8788 被其他程序占用 | 关闭占用进程；若是本工具旧服务会自动清理 |
| `E_ENUMERATE` | 公开列表接口失败 | 看 `run.log` 的 enumerate 输出；检查网络/代理/粉笔是否改接口 |
| `E_SERVER_NOT_READY` | 本地回传服务未启动 | 检查 8788 是否被占用；重跑 |
| `E_SERVER_EXIT` | 回传服务提前退出 | 看 `capture-*.log`；重跑（已下载的会跳过） |
| `E_CRAWL_NOT_STARTED` | 脚本已提交但页面没执行 | 确认 Edge 前台、粉笔页已加载；看 `inject-*.json`；重跑 |
| `E_CRAWL_TIMEOUT` | 抓取超时 | 看 `capture-*.log`；已下载的会跳过；可加大 `--timeout-min` |
| `E_CRAWL_ALL_FAILED` | 整批全部失败 | 看 `crawl-summary-*.json`；多为登录失效/限流，重新登录或稍后重跑 |
| `E_CHILD_FAILED` | 子步骤脚本失败 | 看 `run.log` 对该子步骤的 `RUN` 行和对应 `*.log`；修复后重跑 |
| `E_PS_FAILED` | PowerShell/UIA 步骤失败 | 看 `inject.log`/`edge-tabs.log`；确认 PowerShell 与 Edge UIA 可用 |
| 部分 `failed` | 个别卷 401/404/无 solutions | 见 `crawl-summary-*.json`；可 `--force --limit` 重试，或等粉笔补数据 |
| `E_UNEXPECTED` | 其他异常 | 看 `run.log` 末尾与对应子步骤 `*.log`；带 `--verbose` 重跑 |

**恢复策略**

- 直接重跑即可：已存在且正常的 JSON 会被跳过，只补缺失。
- 想重抓某几套：改 `--limit` 不方便时，可临时用 `--force` 全量（较慢），或在 `pending-*.json` 里保留目标后手动启动回传服务（高级）。
- 内容包重建失败：先确认 `历年试卷/题库/行测/catalog.json`、源 JSON、PDF 三者齐全，再单独跑对应 `fenbi-papers-import` / `fenbi-shenlun-import` 与 `build-content-pack`；`run.log` 会列出具体子命令。

## 7. 安全边界

- 只监听 `127.0.0.1:8788`，不向任何外部服务器上传数据。
- 不读取、不复制、不导出 Edge Cookie/配置。
- 不启动、不关闭、不重启用户 Edge；不新开标签页（只复用粉笔/空白标签页）。
- 不绕过粉笔权限；只请求当前登录账号本就可读的试卷与解析。
- PDF 默认不批量拉官方接口（有账号频率限制），而是从真实 JSON 本地渲染；需要官方原卷时可在单套冷却后手动补。

## 8. 已知限制

1. **2027 申论**：截至 2026-11-30，粉笔申论 37 个标签（含国考 101、小模考 3379）均无 2027 卷；官网发布后重跑即可增量补。
2. **旧卷缺答案/解析**：极少数 2009–2012 旧卷粉笔只提供参考答案或什么都不提供；内容包用明确占位说明，不伪造。
3. **登录过期**：Cookie 失效会报 `E_LOGIN_REQUIRED`，重新登录即可。
4. **多 Edge 窗口**：更新器选第一个含粉笔/空白标签的窗口；如选错，把目标粉笔标签页放到最前或关闭其他窗口的空白页（不要关闭用户 Edge）。
5. **端口固定**：8788 是浏览器 Private Network Access 已授权的端口；改端口可能需要重新授权，不建议。

## 9. 维护入口

| 文件 | 职责 |
| --- | --- |
| `tools/fenbi-update.mjs` | 一键编排、日志、错误码、诊断、打包 |
| `tools/fenbi-enumerate.mjs` | 行测/申论公开目录枚举 |
| `tools/fenbi-paper-naming.mjs` | 行测卷名/目录规则 |
| `tools/fenbi-shenlun-naming.mjs` | 申论卷名/目录规则 |
| `tools/fenbi-crawler.js` | 页面内登录态抓取脚本 |
| `tools/shenlun-capture-server.mjs` | 127.0.0.1 回传与落盘 |
| `tools/uia-fenbi-inject.ps1` | 复用 Edge 标签页 + 地址栏注入 |
| `tools/uia-tabs-json.ps1` | 只读 Edge 窗口/标签快照（诊断） |
| `tools/fenbi-catalog-add.mjs` | 行测新卷登记 catalog |
| `tools/fenbi-shenlun-catalog.mjs` | 申论 catalog 重算 |
| `tools/fenbi-shenlun-import.mjs` | 申论 JSON → 内容包 DTO |
| `tools/fenbi-papers-import.mjs` | 行测国考 JSON → 内容包 DTO |
| `gongkao-app/scripts/build-content-pack.mjs` | 内容包 manifest/分片/PDF |

粉笔若新增标签或改接口，优先改 `fenbi-enumerate.mjs` 的接口 URL 和 `fenbi-crawler.js` 的 subject 分支；卷名规则改两个 naming 文件；其余流程不变。
