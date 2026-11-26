---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 从用户指定中提取 base 与 target 候选 ref（各 1~3 个，逗号分隔，按置信度排序），调用脚本：
   `node <skill根>/scripts/repo_prep.js "<base候选>" [target候选]`
   - 单 ref（如「和 cr_base 的变更」）：只传 base，target 省略（默认 HEAD）
   - 双 ref（如「对比 2.3.7 和 2.3.6」）：按表述顺序传两个
   - 笔误或不确定（如 `cb_base`、`v2.3.7`）：多个候选逗号分隔、最可能的放第一个

   （脚本内部负责 ref 验证、版本号展开、方向规范化、落盘，输出清单 JSON：base / target / 变更文件 / 块映射 / commit log。直接按清单执行，不自行查 ref、拆 diff 或改写脚本）
2. 根据清单的块映射回源：单份 diff 时一轮并发 Read 整份 diff + 全部变更源文件；多块时同组文件与对应块同轮并发 Read，同一判定依据的文件不拆散。源文件远大于其 diff 时只读 hunk 相关片段。
3. 全部读完后，写出带行号的问题清单，输出 Markdown 报告（须正文呈现）。
   - 结构：一级标题分块；问题按 🔴🟡🟢💡 分级用二级标题聚合，每个问题用三级标题 + 连续编号；顺序为简介 → 问题 → 结论
   - 每个问题：先用 ```起始行:结束行:路径 代码块给出逐字源码（IDE 点击可跳转，例 ```76:80:src/a.vue），再说明影响，修复方案用代码块
   - 分级：🔴 合入即事故无兜底 / 🟡 生产行为异常 / 🟢 风格命名注释 / 💡 建议
   - 结论：任一 🔴 → Request Changes；仅 🟡🟢💡 → Comment；架构分歧 → Needs Discussion；无问题 → Approve

## 约束

- 纯静态审查：不编译、不运行、不跑测试、不执行 lint。验证一律基于文件内容。
