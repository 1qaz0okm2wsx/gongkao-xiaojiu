# 真实题库内容包

`fenbi-real-2026-national` 是从用户已登录粉笔网页的**真实报告页**导出的题目生成的离线内容包，**含图表/图片**。

- 来源：粉笔网页版练习/试卷报告页（用户本人账号可见的 2026 年国家公务员录用考试行测题目）。
- 导出方式：Windows UI Automation 读取报告页文本（`tools/uia-window.ps1`），不抓包、不读取 Cookie、不修改账号数据。
- 转换：`tools/fenbi-report-to-json.mjs` 只解析页面已有字段，不生成、不猜测题干/选项/答案/解析。
- 图片：题干/选项/材料/解析中的 229 处图片引用全部下载并内嵌为 base64 data URI（174 张去重素材），离线可用；不再跳过资料分析、图形推理或图片选项。
- 入库字段：题干、选项、正确答案、解析、模块、考点、来源、年份、文字材料。
- **不包含**任何用户个人数据：不导出“你的答案”“得分”“全站正确率”“错题/收藏”等字段。
- 当前 **130 题**（政治理论 20 / 常识判断 15 / 言语理解与表达 30 / 数量关系 10 / 判断推理 35 / 资料分析 20），`verify-content-pack` 与 `verify-images` 均通过；源 JSON 见 `content-sources/fenbi/2026-national-xingce-with-images.json`。

`starter` 仅用于开发/自动化测试（18 道示例题，`seedOnly: true`），**不随安装包分发**；安装包只包含真实内容包（见 `electron-builder.yml` 的 `extraResources`）。

重新生成（需要先有源 JSON）：

```bash
node scripts/build-content-pack.mjs \
  --source content-sources/fenbi/2026-national-xingce-with-images.json \
  --pack-id fenbi-real-2026-national \
  --name "2026 国考行测真题（含图表，粉笔报告导出）" \
  --version 2026.11.27.3 \
  --out content-packs/fenbi-real-2026-national
node ../tools/verify-images.mjs
```
