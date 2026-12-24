---
name: aicoder-code-review
description: 对指定代码或代码变更进行代码审查，按级别输出问题报告并写回 .aicoder/code-review 台账
allowed-tools: Bash, Agent
disable-model-invocation: true
---

## 场景

按用户意图进入对应分支，严格按该分支流程执行：

- **常规审查（默认）**：对代码或变更发起新一轮审查（如 `/aicoder-code-review <base候选/目标>`，且未要求复查或复盘）→ 按「常规审查流程」执行。
- **处理审查反馈**：用户发来「## 代码审查反馈」或直接指示修复 / 忽略 / 待定某 finding → 按「处理审查反馈」执行；结论必须写回台账。
- **复查修复情况**：用户说「复查 / 复核 / 复查第一轮修复情况」等，目的是核对历史 finding 是否已修复 → 按「复查修复情况」执行；只逐条写 verdict，不重新审查 diff。
- **复盘与规则提炼**：用户明确要求「复盘 / 梳理台账 / 提炼规则」→ 按「复盘与规则提炼」执行。

台账、verdict、回执与变更级 lessons 细节见 `references/feedback-and-verdicts.md`；复盘细则见 `references/retro-and-rules.md`。

## 常规审查流程

1. **准备**：`node <skill根>/scripts/repo_prep.js "<base候选>" [target] [--focus "特殊要求"] [--change "<id>"] [--new]`
   - base：`WORKTREE` 或 ref/版本号/多候选；target 默认 HEAD。`--change` 优先于分支推导，`--new` 强制新建（重名加序号）
   - 输出：`divide`、`uid`、`summary`、`baseRef`/`targetRef`；单块 `agentPromptFile`，多块 `chunkMap`（含 `lines`）；`warnings`、`lessons`（变更级约定，有则列出）可选
   - 直接以 stdout 为准：非 0 退出则原样报错并停止；不复核产物、不另跑 git log/ls。`warnings` 在步骤 6 由脚本写入 HTML
2. **分支**：`divide:false` → 跳步骤 4（用 `agentPromptFile`）；`divide:true` → 按契约链预分组（同一问题的文件同组、同一判定依据不拆散），参考 `chunkMap[].lines` 均衡负载
3. **生成 prompt**：`node <skill根>/scripts/build_subagent_prompt.js <uid> "<分组字符串>"`
   - 分组字符串：逗号分隔组内 chunk、空格分隔组；chunk 名取自 `chunkMap`
   - 输出：`agentPromptFiles[]`（每组一份文件路径）
4. **派发**：用 Agent 工具一次并行派发 N 个 subagent：单块 1 个（同一 REPL 调用内 Read `agentPromptFile`，原样作为 prompt 传入）；多块 N 个（各 Read 对应 `f{k}.md`，k 对应 `agentPromptFiles`）。各子代理按提示把发现写入 `findings/*.json` 并自校验通过；主会话只收集回执的文件路径、发现 ID 列表、整体评价、`validation: pass`，**不收集源码/影响/修复全文**
5. **写台账并生成报告（静默）**：用一次 Bash：`node <skill根>/scripts/finalize.js <uid> - [--change "<id>"] <<'EOF' …decision JSON… EOF`
   - `<uid>` 取步骤 1；decision JSON 走 heredoc 单次 stdin
   - decision JSON：`{"groups":[{"keep":"f1-3","merge":["f4-2"],"title":"<合并后标题>"}],"drop":["f2-1"],"overall":"<整体评价>","controversy":"<需先讨论的一句>","verdicts":[{"id":"R1-1","status":"resolved"}]}`
   - `keep`/`merge`/`drop` 的引用取步骤 4 回执的发现 ID；未被 groups/drop 覆盖的发现默认保留；级别沿用子代理，主会话不重新定级
   - 若步骤 1 回执含 `lessons`：子代理发现若明确落在某条 lesson 的排除范围（不含其例外/安全/契约）→ 放入 `drop`，不写入台账；不确定时保留
   - `verdicts` 仅在复核历史 finding 时填写，状态取值见 `references/feedback-and-verdicts.md`；首次审查可省略
   - 主会话**不读不改** `.aicoder/code-review/`，不自行算轮次/去重/合并（唯一写者是脚本）
   - 回执只看不输出，按 `status` 处理：
     * `committed` → 步骤 6 正常输出 summary；`ledgerSummary` 在结论段输出一行
     * `pendingConfirm` → **表后空一行，原样输出回执 `notice` 文本（行数以回执为准）；禁止改写、禁止展示 draftId 等内部字段**；禁止输出「已标记 / 已修复 / 已关闭」
     * `pendingRetry` → 表后追加 `台账未写入：<warnings 中的错误>`
     * 脚本非 0 退出 → 表后追加 `台账未写入：<错误>`
   - **完成判定**：只有回执 `status=committed` 才算写回完成；`pendingConfirm` 不是完成
6. **报告（最后一步）**：先 Read `<skill根>/assets/report-format.md` 确认 summary 规格，再按步骤 5 回执的 `numbering`/`conclusion`/`htmlUrl`/`notice` 在主会话内输出 summary。完整报告（说明简介/问题详情/修复方案/结论）已由脚本渲染进 HTML，对话不再生成报告正文。输出后不再发起任何工具调用。

## 处理审查反馈

适用：用户发来「## 代码审查反馈」（含 修复 / 忽略 / 待定 + 原因），或直接指示某条 finding 的处置。

1. **逐项分类**：列出反馈中每条 finding 与选择（修复 / 忽略 / 待定）；有待定项先讨论（必要时查代码与文档），明确结论后再动手。
2. **执行**：修复项改代码并按项目方式验证（跑测试、按需同步文档）；忽略项不改代码；决策不改项保留现状并记下理由。
3. **写回台账（必须，完成判据）**：所有有结论的反馈项用一次 `review_state.js write` 写回：
   `node <skill根>/scripts/review_state.js write <uid> - [--change "<id>"] <<'EOF' {"verdicts":[{"id":"R1-x","status":"resolved"},{"id":"R1-y","status":"invalid"},{"id":"R1-z","status":"decided","reason":"原因"}]} EOF`
   - 反馈选项 → verdict：修复 → `resolved`；忽略 → `invalid`；决策不改 → `decided` + `reason`；待定 → 暂不写（保持 open），讨论出结论后再写
   - `uid` 取本次审查步骤 1 的输出；新会话没有 uid 时先运行 `node <skill根>/scripts/repo_prep.js WORKTREE --change "<id>"` 取得（只准备，不派发子代理）
   - 完成判据：回执 `status=committed`，且最后一条回执的 `ledgerSummary` 覆盖全部有结论的反馈项；`pendingConfirm` / `pendingRetry` / 非 0 的处理见 `references/feedback-and-verdicts.md`
4. **变更级 lessons（自动判定，不询问用户）**：按规则判断是否记录 `lessons`（字段与细节见 `references/feedback-and-verdicts.md`）：
   - 反馈原因/指令是通用范围表述（如“本变更 / 本次 / 后续 / 同类 / 一律 / MVP 只…”），或同一轮 ≥2 条 finding 的反馈原因/决策相同或相近（语义判断）→ 自动写入一条 lesson；仅单条且无通用范围语义 → 不建 lesson，只写 verdict；
   - 写入前可用 `node <skill根>/scripts/review_state.js list-lessons <uid>` 查重（`uid` 同步骤 3）；写入命令：
     `node <skill根>/scripts/review_state.js add-lesson <uid> "<description>" [--round <r>] [--source "R1-8,R1-9"] [--change "<id>"]`
   - `description` 写成可判定的“范围/口径 + 不报什么 + 例外”，如 `本变更 MVP 只覆盖正向用例：不将缺少负向/异常用例覆盖作为发现上报（安全或明确契约违背除外）`；不设 category/预置枚举；
   - 失败不阻断 verdict 写回。
5. **回复**：简短列出已修复 / 忽略 / 决策不改 / 待定项与验证结果；若自动记录 lesson，加一行 `已记录本变更口径：[L1] <description>（来源 R1-8、R1-9；如不需要可回复撤销 L1）`；末行原样输出回执 `ledgerSummary`；不重出报告、不发起其他调用。

## 复查修复情况

适用：用户要求核对历史 finding（如「复查第一轮的问题修复情况」）。只逐条复核并写 verdict，不派发子代理、不调用 `finalize.js`、不产出新一轮审查结果。

1. **取得上下文**：`uid` 用当前会话已有的审查 uid；没有时先运行 `node <skill根>/scripts/repo_prep.js WORKTREE --change "<id>"`（只准备），记下输出的 `uid`。
2. **列出待核对项**：运行只读 `node <skill根>/scripts/retro.js summarize --change "<id>"` 读取历史 finding（ID、标题、路径、状态）；用户限定了范围时只核对指定项。
3. **逐条复核**：核对当前代码/测试后，每条执行：
   `node <skill根>/scripts/review_state.js verify <uid> <findingId> --result pass|fail --note "<说明>" --change "<id>"`
   `pass` = 已修复（closed）；`fail` = 未修复 / 仅部分修复 / 回归（reopen）。每条都要有结论；不确定的按 fail 并写清缺口。
   **完成判据**：范围内每条 finding 都有本次复核回执（committed）且原文的 `ledgerSummary` 已输出。
4. **回复**：一行汇总（通过 / 未通过数量）+ 逐条 `findingId 结果 一句话说明`，末行原样输出最后一条回执的 `ledgerSummary`。不再发起其他工具调用。

## 复盘与规则提炼

触发后按 `references/retro-and-rules.md` 执行：只读汇总台账与 lessons → 列出候选规则与现有规则优化建议 → 用户确认后写入。
