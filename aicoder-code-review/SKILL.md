---
name: aicoder-code-review
description: 对指定代码或代码变更进行 code review
allowed-tools: Bash, Agent
---

## 流程

整体架构（主会话只做协调、不读 diff / 源码正文；脚本负责落盘产物；子代理并行审查）：

```mermaid
flowchart TB
    subgraph ORCH["主会话 · 只协调"]
        direction TB
        A["1 准备<br/>repo_prep.js"] -->|"极简 stdout<br/>divide / workDir / summary<br/>单块 agentPromptFiles · 多块 chunkMap"| B{"2 divide?"}
        B -->|"false 单块"| E
        B -->|"true 多块"| C["预分组<br/>chunkMap → 分组字符串"]
        C --> D["3 生成 prompt<br/>build_subagent_prompt.js"]
        D -->|"agentPromptFiles[]"| E["4 派发<br/>同一消息 N 个 Agent"]
        E --> F["5 报告<br/>合并发现 → 正文输出"]
    end

    A -.->|"落盘 manifest + diffs"| FS[("workDir 临时目录")]
    D -.->|"落盘 prompts/fN.md"| FS
    FS -.->|"脚本读 manifest"| D
    FS -.->|"子代理 Read fN.md"| SUB

    SUB["子代理 general-purpose × N<br/>并行 · 独立上下文<br/>Read / Grep / Glob / Bash"] -->|"逐条发现"| F
```

分步骤说明：

1. **准备**：`node <skill根>/scripts/repo_prep.js "<base候选>" [target] [--focus "特殊要求"]`
   - 参数：base 传 `WORKTREE`（本次修改/未提交）或 ref/版本号/多候选逗号分隔；target 省略默认 HEAD；`--focus` 可独立出现（有 focus 无 target 时自动用 HEAD）
   - 输出（stdout 极简）：`divide`（true 多块 / false 单块）、`workDir`、`summary`（变更范围摘要）；单块另有 `agentPromptFiles`，多块另有 `chunkMap`（块名→源文件名）
   - 约束：**只读 stdout 极简字段，不读 manifest 内容**（manifest 路径由脚本间约定，不传给 LLM），不 ls 确认、不自行查 ref 或拆 diff
2. **分支**：`divide:false` → 直接跳步骤 4（用步骤 1 的 `agentPromptFiles`）；`divide:true` → 基于 `chunkMap` 按契约链预分组（同一问题的文件归同组、同一判定依据不拆散）。
3. **生成 prompt**（仅 divide:true）：`node <skill根>/scripts/build_subagent_prompt.js <workDir> "<分组字符串>"`
   - 参数：第一参数为步骤 1 的 `workDir`（脚本内部约定读该目录下的 manifest.json）；第二参数为分组字符串——逗号分隔组内 chunk、空格分隔不同组，如 `"fuxi-auth-core.diff,fuxi-auth-common.diff fuxi-auth-admin.diff fuxi-auth-sync__1.diff,fuxi-auth-sync__2.diff"`；chunk 名取自 `chunkMap`
   - 输出（stdout 极简）：`agentPromptFiles[]`（每组一份 prompt 文件路径）
4. **派发**：用 Agent 工具，**N 个子代理在同一条消息内并行派发**（禁止逐条或等返回再发），第 i 个 prompt 为"用 Read 读取 <agentPromptFiles[i]> 并严格遵守"。主会话不读 diff 和源码正文。
5. **报告**：基于子代理返回的发现，按「报告格式」在主会话内生成并正文输出完整报告；变更范围取步骤 1 的 `summary`、整体评价取子代理的「整体评价」，汇总表由主会话基于全部发现统一生成；多块时先按「多块合并协议」合并。不得只给结论或链接。

## 多块合并协议

仅 N>1 时适用。合并与输出在**同一次 LLM 调用内完成**（不发起额外 tool 调用，零新增轮次）：

- 收集各子代理的问题块，同文件同语义去重、同根因合并并保留全部位置
- 问题按级别聚合、全局连续重编号（跨块不重置）
- 结论取各块中最严重者（任一 🔴 → 必须修改）
- 按「报告格式」模板输出完整报告

**发现→报告的字段转换**（子代理返回格式与报告格式不同，逐条转换后再按级别分节）：

- 子代理的 `### [级别] 标题` → 去掉 `[级别]`、按全局连续编号改写为 `### N. 标题`；级别决定归入哪个 `##` 分节
- 子代理的 `位置：路径:行:行` 是辅助信息，报告正文不保留（行号已含在源码代码块标记里）
- 子代理的 `影响：` → 去掉标签，正文直接作为影响说明
- 子代理的 `修复：` + 代码块 → 标题改为 `修复方案：` + 代码块
- 子代理"无问题的级别不输出"；报告四个分节固定出现，某级别无问题就在该 `##` 分节下写「无」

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

判定：级别沿用子代理判定，主会话不重新定级
结论：任一 🔴 → 必须修改；仅 🟡🟢💡 → 建议修改；架构分歧 → 需先讨论；无问题 → 通过
