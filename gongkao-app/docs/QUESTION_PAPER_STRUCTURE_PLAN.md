# 题目 / 试卷结构划分与显示方案

> 目标：按粉笔网页真实结构组织题目和历年试卷；每道题都独立判断「有没有图」；
> 试卷只展示年份、地区（国考 / 省考）、卷别和难度，不保留粉笔标记、用户名或「网友回忆版」字样。

## 一、从粉笔网页学到的真实结构

### 1. 专项练习（题目视角）

`题库 → 行测 → 专项练习`：

```
行测
├─ 政治理论
│  ├─ 全部
│  ├─ 马克思主义
│  ├─ 新思想
│  ├─ 时事政治
│  └─ 毛中特
├─ 常识判断
├─ 言语理解与表达
├─ 数量关系
├─ 判断推理
└─ 资料分析
```

- 一级是模块，二级是知识点；每个知识点行展示「已做 / 题库题量」和「去练习」。
- 题目本身还有题型（单选、多选、判断、填空、主观等）。
- **图片不是题型**：任何一个模块、任何一个题型都可能有图（资料分析图表、图形推理、图片选项、公式图片等）。
  因此图片必须是独立维度：`模块 × 知识点 × 题型 × 有无图片`。

### 2. 历年试卷（试卷视角）

`题库 → 行测 → 历年试卷 → 国考`：

- 当前列表共 **36 套国考行测卷**（2026 → 2008）。
- 每套卷有真实卷面章节，例如 2026 行政执法卷：

| 章节 | 题量 |
| --- | ---: |
| 政治理论 | 20 |
| 常识判断 | 15 |
| 言语理解与表达 | 30 |
| 数量关系 | 10 |
| 判断推理 | 35 |
| 资料分析 | 20 |
| **合计** | **130** |

- 试卷标题里带「国家公务员录用考试《行测》题（…网友回忆版）」；界面显示时应清洗为：
  `2026 国考 · 行政执法卷`，下方只显示 `难度 4.5 · 130 题 · 图片题 52`。
- 不显示：粉笔、粉笔用户、网友回忆版、全站正确率、你的答案等标记。

### 3. 已确认的粉笔结构化接口

| 用途 | 接口 | 授权 |
| --- | --- | --- |
| 试卷列表 | `/api/xingce/comptroller/papers?toPage=0&pageSize=100&labelId=1` | 公开 |
| 卷面章节 | `/api/xingce/comptroller/papers/{paperId}/sheet` | 公开 |
| 试卷信息 | `/api/xingce/papers/{paperId}` | 登录态；返回 `encodeCheckInfo`（checkId） |
| 整套题目/答案/解析 | `/api/xingce/universal/auth/solutions?type=7&id={paperId}&checkId={checkId}` | 登录态 + checkId |
| 每题考点 | `/api/xingce/solution/keypoints?ids={questionId,...}` | 登录态 |
| 原卷 PDF | `https://urlimg.fenbi.com/api/pdf/tiku/xingce/paper/{paperId}` | 登录态，浏览器直接下载 |

**使用约束**：全部通过用户已经打开的 Edge 访问；不新开浏览器、不复制 Edge 配置或 Cookie；不改用户账号数据；
`type=7` 是只读试卷，不创建新的练习记录。所有内容只保存到项目内的 `content-sources/` 和 `content-packs/`。

## 二、数据模型

### 1. `questions` 增加两个独立字段

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `has_images` | boolean | 题干 / 选项 / 材料 / 解析 / 解析附图任一含图 |
| `image_count` | integer | 该题所有字段中图片引用数量（去重前计数，便于展示「3 图」） |

> 不把「有图」当成一种题型。原 `type` 继续表示单选/多选/判断/填空/主观/申论。
> 导入时由转换器计算，手工编辑保存时也重新计算，避免数据与内容不一致。

### 2. 新增 `papers` 表（试卷元数据）

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| `id` | `fenbi-xingce-5823067` | 稳定主键 |
| `source` | `2026 国考 行政执法卷` | 展示名，唯一 |
| `year` | `2026` | 年份 |
| `region` | `国考` | 地区；省考为省份名 |
| `exam_type` | `国考` | 考试类型 |
| `variant` | `行政执法卷` | 卷别；老卷可为空 |
| `difficulty` | `4.5` | 粉笔难度，保留一位小数 |
| `question_count` | `130` | 卷面题量 |
| `image_question_count` | `52` | 有图题数（导入后统计） |
| `chapters_json` | `[{name,questionCount,...}]` | 卷面章节结构 |
| `pdf_file` | `pdf/2026-guokao-xingzhengzhifa.pdf` | 项目内原卷 PDF（可为空） |
| `source_url` | 粉笔原页 | 审计用，不在 UI 展示 |

### 3. 新增 `paper_questions` 表（试卷—题目多对多）

| 字段 | 说明 |
| --- | --- |
| `paper_id` | 试卷 id |
| `question_id` | 题目 id |
| `section_index` | 卷面第几章（0 起） |
| `question_number` | 卷面题号（1 起） |

**为什么需要多对多**：粉笔不同年份/卷别会复用同一道题。题目按题干指纹只存一份；
但同一道题可以同时属于多套试卷。按 `source` 单字段归属会丢题、造成试卷题量不足。

### 4. 题目的专题归属

- `module`：由卷面章节确定（政治理论 / 常识判断 / 言语 / 数量 / 判断 / 资料分析）。
- `sub_module`：由粉笔 `keypoints` 接口返回的知识点名称写入；没有返回时留空，不猜。
- 题型：由 `solutions[].type` 与选项结构映射；不根据题干文字猜。
- 图片：由转换后的 Markdown / HTML 中实际 `<img>` 数量计算；不按题型推断。

## 三、下载与转换流水线

### 步骤 1：清单

36 套试卷先写入 `content-sources/fenbi/papers/catalog.json`：
`paperId / combineKey / 原始名称 / 年份 / 地区 / 卷别 / 难度 / 章节 / PDF 文件名`

### 步骤 2：逐卷导出（现有 Edge）

对每套：

1. 打开 `/api/xingce/papers/{paperId}`，读取 `encodeCheckInfo`，保存 `raw/{paperId}.info.json`；
2. 打开 `/api/xingce/universal/auth/solutions?type=7&id={paperId}&checkId=...`，保存 `raw/{paperId}.solutions.json`；
3. 打开 `/api/xingce/solution/keypoints?ids=...`，保存 `raw/{paperId}.keypoints.json`；
4. 打开 PDF 直链触发下载，复制到 `papers/pdf/{clean-name}.pdf`；
5. 不把任何「粉笔用户 xxx」「网友回忆版」写进题目字段。

### 步骤 3：转换

- 题干 / 选项 / 答案 / 解析全部来自结构化 solutions；不编造、不补写。
- 所有 `<img>` 下载到本地 `papers/assets/`，按 sha256 去重，再以 base64 data URI 内嵌到题目字段。
- 输出 DTO 增加：
  - `paperKey`（干净 source）
  - `paperSectionIndex` / `paperNumber`
  - `hasImages` / `imageCount`
- 多个试卷复用同一道题时，DTO 指纹相同；导入器只写一份题目，但为每套卷建立 `paper_questions` 关联。
- 生成 `content-packs/fenbi-real-papers`：
  - manifest 增加 `papers[]`（元数据 + 章节 + PDF 路径 + 题量）
  - 分片仍为 `QuestionImportDto[]`
  - 每卷的题量 / 图片题数在导入后校验，不一致则失败，不静默丢题。

### 步骤 4：导入

- 首次安装：导入 36 套卷的全部题目与关联；每道题只存一份，试卷关联完整。
- 已安装旧版：按 `skip` 补齐缺失题目，不覆盖用户改过的题干/答案/笔记；新增 `has_images` 等字段由迁移计算。
- 幂等：同一 packId + version 不重复导入；版本升级只补差异。

## 四、显示逻辑

### 1. 历年试卷页

每行：

```
[播放] 2026 国考 · 行政执法卷                 难度 4.5
       130 题 · 图片题 52 · 政治理论 20 / 常识 15 / …
       [开始练习]  [未完成]
```

- 标题只用 `年份 + 地区 + 卷别`；没有卷别时用 `年份 + 地区 + 行测`。
- 年份、地区、难度是筛选/展示的三要素。
- 分类胶囊：国考（36）/ 省考 / 事业单位 / 选调 / 市考 / 其他；当前数据全是国考。
- 不出现粉笔、网友回忆版、用户昵称。
- 可选「查看原卷 PDF」按钮（仅在 PDF 随包存在时显示）。

### 2. 题库页

筛选区新增：

- 题型：全部 / 单选 / 多选 / 判断 / 填空 / 主观 / 申论
- 图片：全部 / 有图 / 无图
- 模块：六大模块
- 知识点：来自 `sub_module`（粉笔 keypoints）
- 难度 / 年份 / 关键词

列表行显示 `[图片 N]` 徽标；详情页正常渲染内嵌图片。
统计卡片同时显示「图片题 X / 总题 Y」，方便确认分类完整。

### 3. 专项练习（考点目录）

- 一级模块 → 二级知识点（`sub_module`）→ 题量 / 已做 / 正确率。
- 每个知识点行增加「有图 X / 无图 Y」小字；开始练习时可只选有图/无图。
- 组卷顺序按 `module` 卷面顺序，再按知识点、题号，避免随机打散结构。

### 4. 数据口径

- 试卷难度 = 该卷所有题难度均值（保留一位小数）；没有难度时不显示，不编造。
- 图片题数 = `has_images = true` 的关联题目数。
- 题量 = `paper_questions` 关联数，不按 `source` 模糊匹配。
- 旧库没有 `papers` 关联时，试卷页回退到按 `source` 聚合，保证升级可用。

## 五、验收

1. 36 套试卷 PDF 全部存在，文件名清洗，大小 > 100KB，页数与题量匹配。
2. 每套卷的章节题量与 `/sheet` 一致；导入后 `paper_questions` 关联数一致。
3. 所有题目都有 `has_images` / `image_count`；图片全部为 data URI，无远程图片残留。
4. 任一模块、任一审题类型都能筛出「有图 / 无图」；图片题在题干、选项、材料、解析中正常显示。
5. 试卷页只显示年份/地区/卷别/难度，不出现粉笔标记。
6. 重复导入幂等；旧库升级不丢用户数据；恢复流程仍通过。
7. `typecheck / lint / test / verify:content / verify:images / verify:ui / verify:live / verify:package` 全部通过。