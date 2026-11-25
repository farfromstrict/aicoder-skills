---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 确定范围：把 ref 验证、diff stat/log、diff 落盘、路径解析合成一条 Bash，再 Read 落盘文件
   - 本文件即完整指令，禁止再 `ls` skill 目录或重读 SKILL.md
2. 回源文件验证：按语义分组，同组文件一次性并发 Read；读完基于文件内容统一写出带行号的问题清单，不再逐文件跑验证循环
3. 输出 Markdown 报告：问题 + 结论（Approve / Comment / Request Changes）

## 边界

- 审查仅限当前项目，不读后端等外部项目代码
- 判断依赖范围外信息时，不推断，明确列出需用户确认的内容
