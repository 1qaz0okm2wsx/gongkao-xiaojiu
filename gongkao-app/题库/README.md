# 国考 / 省考 / 市考 / 选调 / 政法干警 真实卷源数据

本目录按「考试类型 / 地区（国考为卷别） / 年份」保存粉笔真实地区卷的原始结构化数据与原卷 PDF。
**不是模拟题**：不包含「国考模拟题」501 套、「省考模拟题」6,168 套。

## 规模

| 分类 | 套数 |
| --- | ---: |
| 国考 | 36（副省级 12【含 2015 省部级 1】/ 地市级 12 / 行政执法 5 / 未分卷 7） |
| 省考（31 省） | 672 |
| 市考（深圳/广州） | 26 |
| 选调 | 26 |
| 政法干警 | 5 |
| **合计** | **765 套 / 88,918 题** |

- `catalog.json`：每套卷的 paperId、年份、地区、考试类型、卷别、难度、卷面章节、questionIds。
- 结构化 JSON：**765/765 套已落盘（约 163MB）**（`info` + `solutions` + `keypoints`）。
- 原卷 PDF：**765/765 套已落盘（约 604MB）**。其中 42 份来自粉笔官方 PDF 接口；其余 723 份为用真实结构化题目在本地渲染的干净 PDF（图片已嵌入，不含答案/解析/粉笔标记）。
  粉笔官方 PDF 接口在批量下载 42 份后触发账号频率限制（403「您创建练习的频率过高，请稍候再试」），
  这是服务端限制，不能绕过；冷却后可用 `tools/fenbi-export-papers.ps1` 的思路低速补，或继续用本地渲染。

## 目录结构

位置：`C:\Users\lmh12\Desktop\公考小究\gongkao-app\题库\`

```
题库/
├─ catalog.json
├─ 国考/
│  ├─ 未分卷/2008 … 2014/            # 2015 年前国考行测不分卷
│  ├─ 副省级/2015 … 2026/            # 2015 年粉笔原名为「省部级」，属同一类卷
│  ├─ 地市级/2015 … 2026/
│  └─ 行政执法/2022 … 2026/
├─ 省考/<省份>/<年份>/
├─ 市考/<深圳|广州>/<年份>/
├─ 选调/<年份>/
└─ 政法干警/<年份>/
```

示例：

```
国考/副省级/2026/2026 国考 副省级-5823069.json / .pdf
国考/地市级/2026/2026 国考 地市级-5823068.json / .pdf
国考/行政执法/2026/2026 国考 行政执法-5823067.json / .pdf
省考/重庆/2019/2019 重庆 省考 420联考 重庆卷-…json / .pdf
省考/重庆/2019/2019 重庆 省考 法检-…json / .pdf
省考/重庆/2019/2019 重庆 省考 选调 基层-…json / .pdf
省考/广东/2019/2019 广东 省考 县级卷-…json / .pdf
选调/2018/2018 山东 选调 优选计划 综合测试-…json / .pdf
```

- 文件名 = `<试卷名>-<paperId>`，同目录下 `.json` 与 `.pdf` 成对。
- 试卷名 = 「年份 + 地区 + 考试类型 + 卷别」，卷别全部取自粉笔真实卷名 `info.name`：
  - 国考按真实卷别分目录（副省级 / 地市级 / 行政执法 / 未分卷）；
  - 省考/市考保留 A/B/C 类、甲/乙级、上/下半年、县级/乡镇、联考、选调、法检等；
  - 选调、政法干警补上真实省份（如「2015 重庆 选调」「2014 黑龙江 政法干警 专科」）；
  - 同一地区同一年不会再用「… 2」「… 3」这种看不出内容的编号。
- 不含「网友回忆版」「精选」「节选」等粉笔标记。
- 联考长串（如十多个省名）统一清洗为「联考」，并保留场次（421联考 / 420联考）。

## 国考卷别时间线（为什么行政执法从 2022 开始）

粉笔「国考」标签实时目录共 **36 套**（接口 `pageInfo.totalItem=36`，每次 100 条、只有 1 页；
网页上的 3 页只是前端每页 15 条的分页）。按真实卷名分组：

| 年份 | 套数 | 卷别 |
| --- | ---: | --- |
| 2008–2014 | 每年 1 套 | 国考行测不分卷 |
| 2015–2021 | 每年 2 套 | 副省级（2015 年粉笔称「省部级」）、地市级 |
| 2022–2026 | 每年 3 套 | 副省级、地市级、行政执法 |

- **行政执法类卷是 2022 年国考才首次单独命制的**；2022 年之前，行政执法类职位考的是地市级卷，
  所以不存在 2021 年及以前的「国考行政执法卷」。题库里 5 套行政执法卷（2022–2026）就是全部。
- 省考里的「行政执法」卷另有 7 套（上海 2016–2021、新疆 2021 兵团），已在 `省考/上海`、`省考/新疆` 下。

## 联考 / 选调共享卷（每个标签目录都是完整的）

粉笔会把同一套**联考卷 / 选调卷**同时挂在多个省份标签下（共 63 套被多个标签共享）。
题库对每套题只存一份实体，并用**硬链接**补进每个标签对应的年份目录：
删除/改名任意一个链接不影响其他目录，磁盘上仍只占一份数据。

因此：

- 36 个标签目录的 PDF 份数与粉笔该标签条目数**逐一相等**（见 `完整性核对.md`）；
- 63 套共享卷的 paperId、粉笔原名、共用标签、实体位置逐条列在 `共享试卷说明.md`；
- 全库去重后 765 套唯一试卷，目录条目 903 份（765 实体 + 138 个硬链接），缺失 0；
- 重新补链接：`node ../tools/fenbi-mirror-shared-papers.mjs`；
- 重新核对并生成上面两份文档：`node ../tools/fenbi-audit-library.mjs`。

目录修复工具：`tools/fenbi-split-national-variants.mjs`（国考分卷别）、
`tools/fenbi-clarify-paper-names.mjs`（其余考试类型补卷别），两者都可重复执行。

## 抓取与补全

```bash
# 1) 公开接口生成目录与卷面结构（无需登录）
node tools/fenbi-build-regional-catalog.mjs

# 2) 在现有 Edge 页面里用登录态 fetch 抓取（服务按 127.0.0.1:8788 接收）
node tools/fenbi-capture-server.mjs --port 8788
# 浏览器注入 tools/fenbi-regional-crawler.js（脚本会请求 /pending.json，断点续传）

# 3) 官方 PDF 受限时，用真实结构化题目本地渲染
electron tools/pdf-render-main.cjs --root <本目录> --concurrency 2

# 4) 用真实卷名补全卷别（国考分目录 + 其余类型补卷别），可重复执行
node tools/fenbi-split-national-variants.mjs
node tools/fenbi-clarify-paper-names.mjs
```

> 旧脚本 `tools/fenbi-normalize-regional-catalog.mjs` 会按白名单重新生成名字，
> 会把上面补全的卷别覆盖掉，已默认拒绝运行；仅在确认要回退旧命名时加 `--force`。

> 不复制 Edge Cookie，不新开浏览器访问粉笔；仅使用用户已打开的 Edge 页面与登录态。

## 答案与解析（源文件格式）

答案和解析单独放在 `gongkao-app/题库答案及解析/`，目录结构与题库一一对应：

```
题库答案及解析/国考/行政执法/2026/2026 国考 行政执法-5823067.json
```

- 文件就是题库里的原始 JSON（`paperId` + `info` + `solutions` + `keypoints`），**未做任何格式转换**；
- 正确答案：`solutions.solutions[].correctAnswer`（`choice` 为 0 基下标；判断题可能是 `answer` HTML，如 `<p>错误</p>`）；
- 解析：`solutions.solutions[].solution`；
- 同目录还有一份 `<试卷名>-<paperId>-答案与解析.pdf`：答案速查 + 逐题题干/选项/答案/解析，图片内嵌，方便直接翻看；
- 903 个目录位置（765 套唯一卷 + 138 个联考/选调共享位置），JSON 与 PDF 均为硬链接，不额外占磁盘；
- 校验：88,918 个卷面题位，缺答案 0、缺解析 0；
- 重新生成：`node ../tools/fenbi-answers-mirror.mjs`（JSON）、`node ../tools/fenbi-answers-pdf.mjs`（PDF）。

## 题库是唯一数据源

项目里所有粉笔题目/试卷只保存在本目录；`content-sources/` 已并入这里并删除，不再保留第二份。
安装包内的 `resources/content-packs/fenbi-real-papers` 由 `题库/.build/发布包/` 派生，是发布产物。

### 国考内容包（36 套）

- 来源：粉笔「历年试卷 → 国考」2008–2026（副省级 / 地市级 / 行政执法 / 未分卷），不是模拟题。
- 每套 JSON 含 `info`（试卷信息）、`solutions`（题干/选项/答案/解析）、`keypoints`（每题考点）。
- 题量：36 套共 4,790 个卷面题位；按题干 + 题目 id 去重后 3,280 道题；1,510 道跨卷复用通过
  `paper_questions` 多对多关联，不丢题。
- 图片：题干/选项/材料/解析共 4,987 处图片引用，去重 4,625 张，构建内容包时全部内嵌为 data URI；
  资料分析图表、图形推理、图片选项、公式图片均保留。
- 图片分类：1,140 道题含图（`hasImages=true`）；图片不是题型，任何模块/题型都可能出现。

### `.build/`（构建缓存，可删除后重跑）

```
题库/.build/
├─ assets/                     # 图片本地副本（按 sha256 去重）
├─ pdf/                        # 36 份国考原卷，供 build-content-pack --pdf-dir
├─ all-papers-with-images.json # 3,280 道去重题目 DTO（data URI 图片）
├─ papers-meta.json            # 内容包 manifest 的 papers[] 段
├─ national-catalog.json       # 国考 36 套的原始目录快照（审计用）
├─ raw/                        # 国考早期导出的 info/solutions/keypoints 原始文件（审计用）
├─ 发布包/                     # 内置内容包（fenbi-real-papers、starter），打包时复制进安装包
└─ legacy/                     # 最早的 100 题试作数据（不再使用）
```

这些只是由题库派生出的缓存；删掉后可用下面命令重建。

### 重新生成国考内容包

```bash
cd gongkao-app
node ../tools/fenbi-papers-import.mjs
node scripts/build-content-pack.mjs \
  --source 题库/.build/all-papers-with-images.json \
  --papers 题库/.build/papers-meta.json \
  --pdf-dir 题库/.build/pdf \
  --pack-id fenbi-real-papers \
  --name "国考行测历年真题 2008-2026（36 套，含图）" \
  --version 2026.11.27.6 \
  --out 题库/.build/发布包/fenbi-real-papers
node ../tools/verify-content-pack.mjs
node ../tools/verify-images.mjs
```