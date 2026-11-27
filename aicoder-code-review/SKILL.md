---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
allowed-tools: Read, Bash, Grep, Glob, Agent
---

## 流程

1. **准备**：`node <skill根>/scripts/repo_prep.js "<base候选>" [target] [--focus "特殊要求"]`
   - 功能：验证 ref → 方向规范化 → diff 落盘（≤1500 行整份，>按模块分块，超 1800 行按文件二次切）→ 完整清单落盘 manifest.json
   - 参数：base 传 `WORKTREE`（本次修改/未提交）或 ref/版本号/多候选逗号分隔；target 省略默认 HEAD；`--focus` 可独立出现（有 focus 无 target 时自动用 HEAD）
   - 输出（stdout 极简）：`divide`（true 多块 / false 单块）、`workDir`、`manifestPath`；单块另有 `agentPromptFiles`，多块另有 `chunkMap`（块名→源文件名）
   - 约束：**只读 stdout 极简字段，不读 manifest.json**（脚本用的），不 ls 确认、不自行查 ref 或拆 diff
2. **分支**：`divide:false` → 直接跳步骤 4（用步骤 1 的 `agentPromptFiles`）；`divide:true` → 基于 `chunkMap` 按契约链预分组（同一问题的文件归同组、同一判定依据不拆散）。
3. **生成 prompt**（仅 divide:true）：`node <skill根>/scripts/build_subagent_prompt.js <manifestPath> "<分组字符串>"`
   - 功能：按分组拼 prompt 落盘到 `workDir/prompts/fN.md`
   - 参数：分组字符串——逗号分隔组内 chunk、空格分隔不同组，如 `"fuxi-auth-core.diff,fuxi-auth-common.diff fuxi-auth-admin.diff fuxi-auth-sync__1.diff,fuxi-auth-sync__2.diff"`；chunk 名取自 `chunkMap`
   - 输出（stdout 极简）：`agentPromptFiles[]`（每组一份 prompt 文件路径）
   - 约束：prompt 正文只落盘不进 stdout，无需写 groups.json
4. **派发**：用 Agent 工具，**N 个子代理在同一条消息内并行派发**（禁止逐条或等返回再发），第 i 个 prompt 为"用 Read 读取 <agentPromptFiles[i]> 并严格遵守"。主会话不读 diff 和源码正文；超长块在同组内多轮读，不拆成多个 Agent。
5. **报告**：基于子代理返回的发现，按「报告格式」在主会话内生成并正文输出完整报告；多块时先按「多块合并协议」合并。不得只给结论或链接。

## 多块合并协议

仅 N>1 时适用。合并与输出在**同一次 LLM 调用内完成**（不发起额外 tool 调用，零新增轮次）：

- 收集各子代理的问题块，同文件同语义去重、同根因合并并保留全部位置
- 问题按级别聚合、全局连续重编号（跨块不重置）
- 结论取各块中最严重者（任一 🔴 → 必须修改）；变更范围从 manifest 取，简介与汇总表由主会话基于全部发现统一生成
- 按「报告格式」模板输出完整报告

## 报告格式（主会话专用：基于子代理发现生成最终报告）

````markdown
# 说明简介
<变更范围与整体评价>

# 问题列表
## 🔴 阻塞
### 1. 问题名称
```起始行:结束行:路径
<逐字源码>
```
<影响说明>
修复方案：
```语言
<修复代码>
```
### 2. 问题名称
## 🟡 严重
无
## 🟢 一般
### 3. 问题名称
## 💡 建议
无

# 结论汇总
评审结论：<必须修改 / 建议修改 / 需先讨论 / 通过>
问题汇总表：| 编号 | 级别 | 文件 | 问题 |
````

硬性规则：
- 标题层级必须是 `#` 分块 → `##` 分级 → `### N. 问题名称`；编号全局连续，跨级别不重置
- 源码必须用 `起始行:结束行:路径` 代码块（例 `76:80:src/a.vue`，单行时起始=结束），不得用行内反引号替代——这是 IDE 跳转所必需
- 问题汇总表必须含「文件」列，取该问题定位代码块路径的最后一段文件名（如 `UserTokenServiceImpl.java`），用反引号包裹
- 修复方案必须用代码块
- 四个级别分节固定出现：🔴 阻塞 / 🟡 严重 / 🟢 一般 / 💡 建议；某级别无问题就在该分节下写「无」，不得省略分节或改级别名称
- 禁止：把结论前置到问题之前、用 `---` 分隔问题、在标题里加级别 emoji 替代 `## 级别` 分节

判定：🔴 合入即事故无兜底 / 🟡 生产行为异常 / 🟢 风格命名注释类 / 💡 建议
结论：任一 🔴 → 必须修改；仅 🟡🟢💡 → 建议修改；架构分歧 → 需先讨论；无问题 → 通过

## 约束

- 纯静态审查：不编译、不运行、不跑测试、不执行 lint。验证一律基于文件内容。
