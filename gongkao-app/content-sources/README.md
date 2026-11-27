# 题库来源与导出说明

本目录保留**可审计的真实题库源数据**（JSON），供内容包构建与复核。数据只来自用户本人已登录的粉笔网页报告页。

## 2026 国考行测（真实题目）

- 文件：
  - `fenbi/2026-national-xingce-solution.json`：粉笔报告页 `getSolution` 对应的结构化 JSON（130 题 + 5 份材料 + 正确答案/解析 HTML）；
  - `fenbi/assets/index.json` + 174 张去重图片（PNG/JPEG，约 1.2MB）：题干、选项、材料、公式、解析图片的本地副本；
  - `fenbi/2026-national-xingce-with-images.json`：由 `tools/fenbi-solution-import.mjs` 生成、图片已内嵌为 data URI 的 130 题 DTO。
- 来源：粉笔网页版「2026年国家公务员录用考试《行测》题（网友回忆版）」报告页（用户账号可见）。
- 导出方式：UIA 读取用户已登录的现有 Edge 报告页，访问该报告自身的 `getSolution` / `static/solution` 数据；不抓 Cookie、不另开浏览器、不修改账号数据。
- 解析规则：
  - 题干、A-D 选项、正确答案、解析、考点、来源均直接取自页面结构化数据；
  - 正确答案由 `correctAnswer.choice` 的 0–3 下标映射为 A–D，并与原始报告核对；
  - 所有 `<img>` 都从 `assets/` 读取并内嵌为 data URI，不保留远程 URL；
  - 不导出「你的答案」「得分」「正确率」「错题/收藏」等用户数据。
- 当前：**130 题**（政治理论 20、常识判断 15、言语理解与表达 30、数量关系 10、判断推理 35、资料分析 20）。
- 图片：题干/选项/材料/解析中共 229 处图片引用，去重 174 张，全部以 base64 data URI 内嵌，无远程图片；资料分析图表、图形推理、图片选项、公式图片均已保留。
- 特殊说明：第 76–80、82 题粉笔原始数据本身就是“题干配图 + A/B/C/D 字母选项”，选项图已包含在题干大图中，未编造或改写选项。
- 说明：这不是粉笔全量题库，只是用户账号当前可访问报告中能够完整还原的真实题目；不包含会员专属内容，也不绕过任何访问限制。

## 重新生成内容包

```bash
cd gongkao-app
node scripts/build-content-pack.mjs \
  --source content-sources/fenbi/2026-national-xingce-with-images.json \
  --pack-id fenbi-real-2026-national \
  --name "2026 国考行测真题（含图表，粉笔报告导出）" \
  --version 2026.11.27.3 \
  --out content-packs/fenbi-real-2026-national
node ../tools/verify-content-pack.mjs
node ../tools/verify-images.mjs
```
