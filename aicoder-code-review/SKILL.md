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
   - 直接以 stdout 为准：非 0 退出则原样报错并停止；不复核产物、不另跑 git log/ls。`warnings` 在步骤 6 简介末尾一句补充
2. **分支**：`divide:false` → 跳步骤 4（用 `agentPromptFile`）；`divide:true` → 按契约链预分组（同一问题的文件同组、同一判定依据不拆散），参考 `chunkMap[].lines` 均衡负载
3. **生成 prompt**：`node <skill根>/scripts/build_subagent_prompt.js <uid> "<分组字符串>"`
   - 分组字符串：逗号分隔组内 chunk、空格分隔组；chunk 名取自 `chunkMap`
   - 输出：`agentPromptFiles[]`（每组一份文件路径）
4. **派发**：用 Agent 工具一次并行派发 N 个 subagent：单块 1 个（同一 REPL 调用内 Read `agentPromptFile`，原样作为 prompt 传入）；多块 N 个（各 Read 对应 `f{k}.md`，k 对应 `agentPromptFiles`）
5. **写回台账（静默）**：用一次 Bash：`node <skill根>/scripts/review_state.js write <uid> - [--change "<id>"] <<'EOF' … EOF`
   - `write` / `verify` 可追加 `--change` 明确归属；delta 带 verdict ID（`R<轮>-<序号>`）时脚本自动按 ID 归属并提交，无需人工补录
   - `<uid>` 取步骤 1；delta 走 heredoc 单次 stdin，为紧凑 JSON：`{"new":[{"level":"🟡","title":"<一句话>","path":"<相对路径>"}],"verdicts":[{"id":"R1-1","status":"resolved"}],"lessons":["<惯例一句话>"]}`
   - `new` 按 🔴→🟡→🟢→💡、同级保持合并顺序；`verdicts.status` 取 `resolved`（已修复待复核）/`closed`（复核通过）/`reopen`（复核失败回归）/`decided`（带 `reason`）/`invalid`/`still`；`lessons` 可选
   - 用户显式要求修复/复核时走相同写回流程；复核通过或失败用下方 `verify` 入口，skill 本身不主动复核
   - 主会话**不读不改** `.aicoder/code-review/`，不自行算轮次/去重/合并（唯一写者是脚本）
   - 回执只看不输出：`committed` → 取 `ledgerSummary` 与 `newItems`，按报告规格在「说明简介」末尾追加统计行（其他字段不输出）；`pendingRetry` → 表后追加 `台账未写入：<error>`；脚本非 0 → 追加 `台账未写入：<错误>`
   - `pendingConfirm` 是唯一例外：**表后空一行，原样输出回执 `notice` 文本（行数以回执为准）；禁止改写、禁止展示 draftId 等内部字段**
   - **完成判定**：只有回执 `status=committed` 才算写回完成；`pendingConfirm` 不是完成，禁止输出「已标记 / 已修复 / 已关闭」
6. **报告（最后一步）**：先 Read `<skill根>/assets/report-format.md`，再按其中排列编号、字段转换与模板在主会话内生成完整报告；范围取 `summary`，整体评价取子代理，汇总表统一生成。读完规格后不再发起工具调用。默认「问题汇总表」为最后一行；仅步骤 5 指定情况在表后空一行追加对应内容，此后不再输出任何内容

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
