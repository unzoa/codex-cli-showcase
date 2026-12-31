# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller 主页面 (src/main.js)

### 对话流 → 项目经理判定完成
- [x] 项目经理判定本轮需求已完成、可以发布后，没有任何卡片提示，直接静默归档结束
  - 原因：`handlePipelineTurnCompleted` 在后续项目经理回合命中 `assignment.completed` 时直接调用 `archiveAndFinishPipeline()`，卡片区因状态变为 `done` 被隐藏。
  - 修复：新增 `awaiting_finish` 待完成态；项目经理判定完成时置 `roles.pm.status = 'approved'`、`pipeline.status = 'awaiting_finish'`，由 `buildPmFinishCardHtml()` 渲染完成卡片（标题「项目经理」+「已完成 · 可发布」徽标 + 判定结论 + 【完成】按钮）；点击【完成】走 `finishCompletedCycle()` 归档并置 `done`，卡片关闭。
  - 涉及：`src/main.js`、`src/styles/chat.css`
  - 查看路径：主页面 → 员工完成后由项目经理判定「本轮需求已完成（可以发布）」→ 对话流底部完成卡片
  - [x] 完成卡片在审批模式与快速模式下均展示，且不含员工单选组、交接单、打回、终止控件
  - [x] 点击【完成】后卡片消失，顶部步骤条显示「本轮需求已完成」
- [x] 完成结论「可以发布 / 可发布」未被识别为完成
  - 原因：`parseAssignment` 的完成结论正则只有「已完成 / 全部完成 / 结束」。
  - 修复：正则补充「可发布 / 可以发布」；`docs/roles.json` 项目经理契约与 `buildNextRolePrompt` 补充输出协议「- 结论：本轮需求已完成（可以发布）」。
  - 涉及：`src/main.js`、`docs/roles.json`
- [x] 待完成期间流程模式仍可切换
  - 原因：`PIPELINE_MODE_LOCKED_STATUSES` 未包含新的待完成态。
  - 修复：`PIPELINE_MODE_LOCKED_STATUSES` 加入 `awaiting_finish`，点【完成】归档为 `done` 后自动解锁。
  - 涉及：`src/main.js`
- [x] 首次回复即给出「结论：本轮需求已完成」时仍弹出「首次指派 · 待审批」审批卡片
  - 原因：两处叠加：(1) `parseAssignmentFromReplies` 只返回 `found=true` 的解析结果，完成结论 `found=false` 会被后续空结果覆盖，导致 `assignment.completed` 丢失；(2) `handlePipelineTurnCompleted` 的完成分支带 `!isFirstAssignment` 前置条件，首次项目经理回合即使识别出完成结论也被拦到首次指派审批分支，显示「项目经理未给出可解析的指派结论，请手动选择要流转的员工。」
  - 修复：`parseAssignmentFromReplies` 兜底保留第一个 `completed=true` 的完成结论；`handlePipelineTurnCompleted` 改为 `assignment.completed` 优先于 `isFirstAssignment`，直接置 `roles.pm.status = 'approved'`、`pipeline.status = 'awaiting_finish'` 并刷新，完成结论的 `needsApproval` 恒为 `false`。首次指派审批卡片、后续自动流转逻辑不变。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 新会话首次发送需求 → 项目经理回复「- 结论：本轮需求已完成（可以发布）」→ 对话流底部
  - 测试回标（2026-12-31）：已完成页面实测。审批模式与快速模式各新建会话首次发送需求，项目经理回复「- 结论：本轮需求已完成（可以发布）」后，均直接出现仅含【完成】的完成卡片，不出现「首次指派 · 待审批」；点击【完成】后卡片关闭、顶部显示「本轮需求已完成」、流程模式恢复可选，右侧最近记录由「待确认完成」变为「需求已完成」。肉眼校验项见 [todo-tree.md](../todo-tree.md)「首次回复即完成 · 审批模式 / 快速模式」。
  - [x] 首次回合命中「- 结论：本轮需求已完成（可以发布）」时进入待完成态而非首次指派审批（修复复核通过）
  - [x] 期望卡片标题：左侧显示「项目经理」，右侧显示绿色「已完成 · 可发布」（复用 `buildPmFinishCardHtml`，静态检查通过）
  - [x] 期望卡片操作区：仅显示【完成】按钮；不显示员工单选组、「交接单」区块、【流转】、【终止】（沿用原完成卡片渲染，未变）
  - [x] 期望右侧最近记录：显示「待确认完成」；点击【完成】后变为「需求已完成」（`pipelineThreadBadge` 的 `awaiting_finish` 分支已存在）
