---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
---

## 流程

1. 从用户指定中提取 base 与 target 两组候选 ref，按置信度排序（各 1~3 个，逗号分隔），调用 `scripts/repo_prep.js`：
   `node <skill根>/scripts/repo_prep.js "<base候选>" [target候选]`（base 必填；target 省略时默认 HEAD；候选按置信度用逗号分隔；输出目录由脚本内部生成并在 JSON 的 outDir 字段返回）
   - 单个 ref（如「和 cr_base 的变更」）：只传 base，target 省略
   - 两个 ref（如「对比 2.3.7 和 2.3.6」）：按用户表述顺序提取即可，脚本会按 committer date 自动规范化方向（早的作 base、晚的作 target），避免顺手写的顺序导致空 diff 或结论反向
   - 疑似笔误或不确定（如 `cb_base`、`v2.3.7`）：把最可能的放第一个，备选随后；脚本会逐个验证取第一个有效，并自动做版本号展开（v2.3.7 → release/v2.3.7）
   - 脚本负责锁定 ref、统计变更、整份或分块落盘 diff，并输出清单 JSON（base / target / 变更文件 / 块映射 / commit log）。直接按清单执行，不自行查 ref、拆 diff 或改写脚本
2. 根据清单的块映射回源：单份 diff 时一轮并发 Read 整份 diff + 全部变更源文件；多块时同组文件与对应块同轮并发 Read，同一判定依据的文件不拆散。源文件远大于其 diff 时只读 hunk 相关片段。
3. 全部读完后，基于文件内容一次性写出带行号的问题清单，输出 Markdown 报告：问题 + 结论（Approve / Comment / Request Changes）。

## 约束

- 纯静态审查：不编译、不运行、不跑测试、不执行 lint。验证一律基于文件内容。
