---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 确定范围：用户指定的代码/文件，或 `git diff`
2. 逐条回源文件验证真实代码与行号，禁止凭印象报告
3. 输出 Markdown 报告：问题 + 结论（Approve / Comment / Request Changes）
