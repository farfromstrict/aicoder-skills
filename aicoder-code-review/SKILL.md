---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 确定范围：用户指定的代码/文件，或 `git diff <ref>..HEAD`
   - 本文件即完整指令，禁止再 `ls` skill 目录或重读 SKILL.md
   - 大 diff 落盘再 Read；范围统计与落盘合成一条命令
2. 回源文件验证：按文件分组，每组一次性并发 Read；读完基于文件内容统一写出带行号的问题清单，不再逐文件跑验证循环
3. 输出 Markdown 报告：问题 + 结论（Approve / Comment / Request Changes）
