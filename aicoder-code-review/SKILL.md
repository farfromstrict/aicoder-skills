---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 确定范围：一条 Bash 先输出 `pwd`，再做 ref 验证、diff stat/log、diff 落盘、路径解析，再 Read 落盘文件
   - 本文件即完整指令，禁止再 `ls` skill 目录或重读 SKILL.md
2. 预分组：基于 diff 列出需回读的文件，按语义分组（组件/API/工具/配置），一次性输出分组清单，不调 tool
   - 仅限第 1 步当前目录及其子目录（见边界）
3. 合并回源：按分组一次性并发 Read；组间不穿插单文件 Read
4. 统一核验：全部读完后，基于文件内容一次性写出带行号的问题清单，不逐文件跑验证循环
5. 输出 Markdown 报告：问题 + 结论（Approve / Comment / Request Changes）

## 边界

- 审查范围仅限第 1 步 `pwd` 输出的当前目录及其子目录；父目录、兄弟目录、其他盘符一律不读不搜
- 判断依赖范围外信息时，不推断，明确列出需用户确认的内容
