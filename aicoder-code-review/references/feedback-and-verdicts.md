# 台账、verdict 与回执

`处理审查反馈` / `复查修复情况` / `常规审查` 中与台账写回有关的细节；按需阅读。

## 台账与 uid

- 台账位于 `.aicoder/code-review/`，唯一写者是脚本（`review_state.js` / `finalize.js`）；主会话不直接读改台账，不自行算轮次/去重/合并。
- `uid` 来自 `repo_prep.js` 输出；对应 manifest 在系统临时目录 `review-prep-<uid>/manifest.json`，`review_state.js` 的 `write` / `verify` 需要它。
- 新会话（如 `/clear` 后）没有 uid：先运行 `node <skill根>/scripts/repo_prep.js WORKTREE --change "<id>"` 取得 uid（只准备 diff 与 manifest，不派发子代理）。
- `<id>` 为 current branch 对应的 changeId；不确定时先运行 `node <skill根>/scripts/retro.js summarize` 确认（默认取当前分支对应的 change）。

## verdict 状态语义

| verdict status | 含义 | 台账 finding 状态 | 统计口径 |
|---|---|---|---|
| `resolved` | 已修复，待复核 | resolved | 已修复 |
| `closed` | 复核通过（`verify --result pass` 写入） | closed | 已修复 |
| `reopen` | 复核失败 / 回归（`verify --result fail` 写入） | open（regressionCount +1） | 未决 |
| `decided` | 决策不改（必须带 `reason`） | decided | 忽略 |
| `invalid` | 已忽略 / 无效 / 误报 | invalid | 忽略 |
| `still` | 仍未修复（保持 open，只更新 lastSeenRound） | open | 未决 |

## 反馈选项 ↔ verdict

- 修复 → `resolved`
- 忽略 → `invalid`；若语义是“保留现状并记录理由” → `decided` + `reason`
- 待定 → 暂不写（保持 open），讨论出结论后再写 `resolved` / `decided` / `invalid`
- 反馈页按钮不会自动写台账；收到反馈文本后必须由 agent 调用 `review_state.js write` 写回，否则忽略/决策不会计入台账

## write 示例

```
node <skill根>/scripts/review_state.js write <uid> - [--change "<id>"] <<'EOF'
{"verdicts":[
  {"id":"R1-1","status":"resolved"},
  {"id":"R1-8","status":"invalid","reason":"MVP 只覆盖正向用例"},
  {"id":"R1-4","status":"decided","reason":"保留 DTO 与 Command 分层"}
]}
EOF
```

## 回执处理

回执为单行 JSON：

- `status=committed`：写回成功。完成判据 = 回执 committed 且 `ledgerSummary` 覆盖本次应写项；在回复末行原样输出 `ledgerSummary`（如 `当前变更：<id>，共 N 个问题，未决 X，已修复 Y，忽略 Z`）。
- `status=pendingConfirm`：需用户确认归属变更。**表后空一行，原样输出回执 `notice` 文本（行数以回执为准）；禁止改写、禁止展示 draftId 等内部字段**；禁止输出「已标记 / 已修复 / 已关闭」。
- `status=pendingRetry`：在相同位置输出 `台账未写入：<warnings 中的错误>`；草稿保留，下次运行重试。
- 脚本非 0 退出：在相同位置输出 `台账未写入：<错误>`。

## 草稿补录与放弃（回复待确认提示时）

- 用户回复「接续 <id>」/「新建 <id>」：`node <skill根>/scripts/review_state.js commit-draft <draftId> --change <id>`（id 已存在则接续，不存在则新建）
- 用户回复「忽略」针对**待确认草稿**：`node <skill根>/scripts/review_state.js drop-draft <draftId>`（只丢弃待确认草稿，不输出统计；≠ 把 finding 标为忽略）
- 除「忽略」外，成功后只回一句确认，并在下一行原样输出回执 `ledgerSummary`；不重出报告、不发起其他调用

## 复核单条（verify）

`node <skill根>/scripts/review_state.js verify <uid> <findingId> --result pass|fail [--note "说明"] [--change "<id>"]`

- `pass` → `closed`；`fail` → `reopen`；spec 中「复查修复情况」只使用此命令

## 变更级 lessons（scope/口径）

用途：记录“仅当前 change 有效、用户已确认的范围/口径”（如“MVP 只覆盖正向用例，后续不报缺少负向/异常用例”）。不写入全局 rules、不设预置分类；匹配靠语义判断。

### 字段（最小）

```json
{
  "id": "L1",
  "round": 1,
  "description": "本变更 MVP 只覆盖正向用例：不将缺少负向/异常用例覆盖作为发现上报（安全或明确契约违背除外）",
  "sourceFindings": ["R1-8", "R1-9"],
  "status": "active"
}
```

- 必须：`id`（change 内 `L1`/`L2`… 自增）、`round`（产生轮次，缺省当前台账 round）、`description`（一句“范围 + 不报什么 + 例外”）。
- 可选：`sourceFindings`（来源 finding ID 数组，无则省略）、`status`（`active` | `superseded`，默认 `active`）。
- 不设：category/预置枚举、reason（来源 finding 的 reason 或对话里已有）、examples（可由 sourceFindings 推导）、tag、createdAt、命中计数。

### 自动生成规则（处理反馈时，不询问用户）

- 反馈原因/指令是通用范围表述（含“本变更 / 本次 / 后续 / 同类 / 一律 / MVP 只…”）→ 生成 lesson；
- 同一轮出现 ≥2 条 finding 的反馈原因/决策相同或相近（语义判断，不按固定分类计数）→ 生成 1 条 lesson，`sourceFindings` 列出来源；
- 仅单条且无通用范围语义 → 不生成 lesson（只写 verdict）；
- 原因不明确/仅局部指向 → 不扩宽（不建 lesson），保持保守；
- 已有同类 lesson（`list-lessons` 可见）→ 复用或更新描述，不重复添加；
- 生成 lesson 不阻断 verdict 写回；回复中透明告知（如 `已记录本变更口径：[L1] …（来源 R1-8、R1-9；如不需要可回复撤销 L1）`），用户可后续用 `lesson-status ... superseded` 撤销。

### 命令

- 新增：`node <skill根>/scripts/review_state.js add-lesson <uid> "<description>" [--round <r>] [--source "R1-8,R1-9"] [--change "<id>"]`
  - `uid` 获取同 write（新会话先 `repo_prep.js WORKTREE --change "<id>"`）
  - 回执：`{"status":"committed","changeId":"...","lesson":{...},"lessonsCount":N}`
- 查已有：`node <skill根>/scripts/review_state.js list-lessons <uid> [--change "<id>"]`
- 生效/失效：`node <skill根>/scripts/review_state.js lesson-status <uid> <lessonId> <active|superseded> [--change "<id>"]`
  - `superseded` 后不再注入子代理，也不参与过滤；记录保留可追溯

### 生效方式

- 注入：`repo_prep.js` / `build_subagent_prompt.js` 把 active lessons 拼进子代理 prompt 的「变更级约定（lessons）」段；主会话回执 `lessons` 字段也列出（有则）。子代理规则：落在排除范围的不上报，例外/安全/契约违背照常上报。
- 过滤（双保险）：常规审查步骤 5 主会话看到 `lessons` 时，将明确落入排除范围的子代理发现放入 `drop`，不写入台账。
- 不计入 finding 总数/未决/已修复/忽略统计，不参与去重/合并；跨 change 复现时在复盘阶段再提议提升为 `.aicoder/code-review/rules/*.md`。
