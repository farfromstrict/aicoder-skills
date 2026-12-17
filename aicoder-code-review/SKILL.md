---
name: aicoder-code-review
description: 对指定代码或代码变更进行代码审查，按级别输出问题报告并写回 .aicoder/code-review 台账
allowed-tools: Bash, Agent
disable-model-invocation: true
---

## 流程

1. **准备**：`node <skill根>/scripts/repo_prep.js "<base候选>" [target] [--focus "特殊要求"] [--change "<id>"] [--new]`
   - base：`WORKTREE` 或 ref/版本号/多候选；target 默认 HEAD。`--change` 优先于分支推导，`--new` 强制新建（重名加序号）
   - 输出：`divide`、`uid`、`summary`、`baseRef`/`targetRef`；单块 `agentPromptFile`，多块 `chunkMap`（含 `lines`）；`warnings` 可选
   - 直接以 stdout 为准：非 0 退出则原样报错并停止；不复核产物、不另跑 git log/ls。`warnings` 在步骤 6 由脚本写入 HTML
2. **分支**：`divide:false` → 跳步骤 4（用 `agentPromptFile`）；`divide:true` → 按契约链预分组（同一问题的文件同组、同一判定依据不拆散），参考 `chunkMap[].lines` 均衡负载
3. **生成 prompt**：`node <skill根>/scripts/build_subagent_prompt.js <uid> "<分组字符串>"`
   - 分组字符串：逗号分隔组内 chunk、空格分隔组；chunk 名取自 `chunkMap`
   - 输出：`agentPromptFiles[]`（每组一份文件路径）
4. **派发**：用 Agent 工具一次并行派发 N 个 subagent：单块 1 个（同一 REPL 调用内 Read `agentPromptFile`，原样作为 prompt 传入）；多块 N 个（各 Read 对应 `f{k}.md`，k 对应 `agentPromptFiles`）。各子代理按提示把发现写入 `findings/*.json` 并自校验通过；主会话只收集回执的文件路径、发现 ID 列表、整体评价、惯例增量、`validation: pass`，**不收集源码/影响/修复全文**
5. **写台账并生成报告（静默）**：用一次 Bash：`node <skill根>/scripts/finalize.js <uid> - [--change "<id>"] <<'EOF' …decision JSON… EOF`
   - `<uid>` 取步骤 1；decision JSON 走 heredoc 单次 stdin
   - decision JSON：`{"groups":[{"keep":"f1-3","merge":["f4-2"],"title":"<合并后标题>"}],"drop":["f2-1"],"overall":"<整体评价>","controversy":"<需先讨论的一句>","verdicts":[{"id":"R1-1","status":"resolved"}],"lessons":["<惯例一句话>"]}`
   - `keep`/`merge`/`drop` 的引用取步骤 4 回执的发现 ID；未被 groups/drop 覆盖的发现默认保留；级别沿用子代理，主会话不重新定级
   - `verdicts.status` 取 `resolved`（已修复待复核）/`closed`（复核通过）/`reopen`（复核失败回归）/`decided`（带 `reason`）/`invalid`/`still`；`lessons` 可选
   - 主会话**不读不改** `.aicoder/code-review/`，不自行算轮次/去重/合并（唯一写者是脚本）
   - 回执只看不输出，按 `status` 处理：
     * `committed` → 步骤 6 正常输出 summary；`ledgerSummary` 在结论段输出一行
     * `pendingConfirm` → **表后空一行，原样输出回执 `notice` 文本（行数以回执为准）；禁止改写、禁止展示 draftId 等内部字段**；禁止输出「已标记 / 已修复 / 已关闭」
     * `pendingRetry` → 表后追加 `台账未写入：<warnings 中的错误>`
     * 脚本非 0 退出 → 表后追加 `台账未写入：<错误>`
   - **完成判定**：只有回执 `status=committed` 才算写回完成；`pendingConfirm` 不是完成
6. **报告（最后一步）**：先 Read `<skill根>/assets/report-format.md` 确认 summary 规格，再按步骤 5 回执的 `numbering`/`conclusion`/`htmlUrl`/`notice` 在主会话内输出 summary。完整报告（说明简介/问题详情/修复方案/结论）已由脚本渲染进 HTML，对话不再生成报告正文。输出后不再发起任何工具调用。

## 台账补录与修复/复核（用户回复待确认提示或直接指示时）

- 「接续 <id>」/「新建 <id>」：`node <skill根>/scripts/review_state.js commit-draft <draftId> --change <id>`（id 已存在则接续，不存在则新建）
- 「修复 <findingId>」：`node <skill根>/scripts/review_state.js write <uid> - <<'EOF' {"verdicts":[{"id":"<findingId>","status":"resolved"}]} EOF`（也可在审查流程中一并写回）
- 「忽略」：`node <skill根>/scripts/review_state.js drop-draft <draftId>`（不输出统计）
- 「复核 <findingId> 通过」：`node <skill根>/scripts/review_state.js verify <uid> <findingId> --result pass [--note "说明"]`
- 「复核 <findingId> 不通过」：`node <skill根>/scripts/review_state.js verify <uid> <findingId> --result fail [--note "说明"]`
- `<draftId>` 取步骤 5 回执；除「忽略」外，成功后只回一句确认，并在下一行原样输出回执 `ledgerSummary`；不重出报告、不发起其他调用。示例：
  ```
  已补录到 fxkfpt-3171-user-token 第 2 轮。
  当前变更：fxkfpt-3171-user-token，共 4 个问题，未决 2，已修复 1，忽略 1
  ```
