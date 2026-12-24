# 对话 summary 输出规格（步骤 6）

完整报告（说明简介 / 四级问题详情 / 逐字源码 / 影响 / 修复方案 / 结论汇总）已由 `finalize.js` + `render_report.js` 渲染进 HTML，对话只输出以下三段，**不再生成报告正文**。

## 模板

````markdown
# 结论汇总
评审结论：<回执 conclusion>
<回执 ledgerSummary（status=committed 时一行；否则省略）>

问题汇总表：

| 编号 | 级别 | 文件 | 问题 |
| --- | --- | --- | --- |
| 1 | 🟢 | `UserConvertor.java` | 示例问题 |

HTML 报告（IDE）：[review.html](<回执 htmlUrl>)
HTML 报告（CLI）：`<回执 htmlUrl>`
````

步骤 5 回执有 `notice` 时，在两行 HTML 链接之后空一行原样输出 `notice`（行数以回执为准）；`pendingRetry` 或脚本错误时在同样位置输出 `台账未写入：<错误>`。

## 硬性规则

- 表格逐行取回执 `numbering`，编号与顺序不再重排、不重新生成；级别沿用回执
- 「文件」列取 `numbering[].file`（短文件名），用反引号包裹
- 「问题汇总表：」单独一行，空一行后再写表格（每行以 `|` 开头，否则渲染器不识别为表格）
- HTML 链接两行在表后，**不算正文**：IDE 用 Markdown 链接、CLI 用反引号 `file:///...`，都指向同一 `htmlPath`
- `htmlUrl` 为空（HTML 渲染失败）时不输出 HTML 链接行；`htmlUrl` 已是可直接点击的 `file:///...` 形式，不再拼接
