# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成
> 浏览器肉眼验收清单：[todo-tree.md](../todo-tree.md)；2026-12-31 浏览器人工验收 47 项中 46 项首轮通过，1 项失败已登记为下方 BUG 并由测试工程师复验通过，当前无未解决项。

## [1] Codex CLI Web Controller 主页面 (src/main.js)

### 对话流 → 项目经理指派结论
- [x] 新会话有效首次指派仍停在 `waiting_review`，展示员工单选、【流转】与【终止】
  - 原因：`handlePipelineTurnCompleted()` 将首次指派统一送入旧审批卡片分支。
  - 修复：新流程有效指派直接调用 `activateRoleAfterPmAssignment()`，写入 `decision = 'auto'`、`needsApproval = false`、`finalRoleId` 与 `confirmedAt`；旧 `waiting_review` 仅在持久化兼容标记命中时保留。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 审批模式 / 快速模式发送新需求 → 项目经理回复唯一合法指派 → 顶部步骤条与对话流
  - [x] 项目经理直接显示已通过，目标员工直接进入当前运行态，不再出现项目经理「待审批」
  - [x] 新流程不再出现员工单选、【流转】或【终止】确认控件
- [x] 自动流转结论只依赖一次性系统消息，刷新、重开或本轮结束后丢失
  - 原因：旧实现只在启动角色时追加 `appendSystem()`，未从持久化流水线恢复。
  - 修复：新增 `collectPipelineTraceRecords()` / `buildPipelineTraceHtml()` / `renderPipelineConversationTraces()`，从当前 `roles.pm.runs` 与归档 `cycles` 重建只读信息，并用 `cycle + turnId` 去重；按项目经理回复的 `turnId` 插到回复之后、目标员工之前。
  - 涉及：`src/main.js`、`src/styles/chat.css`
  - 查看路径：主页面 → 触发自动流转 → 刷新或切回会话 → 对话流「项目经理指派结论」
  - [x] 固定展示「项目经理指派结论」「已自动流转」「已指派给「员工名称」」、可选理由与「免审批自动流转」
  - [x] 卡片不含单选、确认、流转、终止等操作控件
- [x] 自动流转仍额外追加内容重复的普通系统消息
  - 原因：`activateRoleAfterPmAssignment()` 对自动流转和人工流转都调用 `appendSystem()`。
  - 修复：仅旧会话人工【流转】保留原系统消息，免审批自动流转统一由只读结论承载。
  - 涉及：`src/main.js`

### 对话流 → 项目经理指派失败
- [x] 目标为空时未停止，误自动流转到测试工程师
  - 现象：项目经理输出「## 指派结论」，其中「- 指派给：」为空、「- 理由：测试空目标」包含员工关键字时，页面未显示「项目经理指派失败」与「原因：未找到合法指派对象」，反而显示「项目经理指派结论」并自动流转到测试工程师。
  - 原因：`parseAssignment()` 的目标行正则中冒号后的 `\s*` 可以跨行吞掉换行，把下一行「- 理由：测试空目标」当成目标文本；理由中的「测试」命中员工别名，导致空目标被误解析为测试工程师。
  - 修复：`parseAssignment()` 目标行（及理由行）正则的前后空白由 `\s*` 改为 `[ \t]*`，只允许行内空白，冒号后为空时不再跨行吞掉「- 理由：测试空目标」；同时把 `hasEmptyTarget` 判定提前到多目标冲突之前，空目标优先返回 `failureCode = 'invalid-target'`，由 `handlePipelineTurnCompleted()` 走失败停止分支，不再解析出员工别名。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 审批模式发送新需求 → 项目经理输出目标为空且理由含员工关键字的结论 → 对话流与顶部步骤条
  - 复验（2026-12-31 测试工程师）：以「## 指派结论 / - 指派给： / - 理由：测试空目标」驱动解析，返回失败码 `invalid-target`（原因「未找到合法指派对象」），不再解析出测试工程师；空目标带尾随空格、空目标无理由同样落 `invalid-target`；合法目标、重复同一目标、多目标冲突、非法目标、可发布结论的解析结果与首轮验收一致，无回归。已同步勾选本项及 [todo-tree.md](../todo-tree.md:33) 第 33 行。
- [x] 无目标或非法目标会回退到员工单选卡片，多目标只取第一个匹配
  - 原因：`parseAssignment()` 只取第一行目标且无法区分「无解析结论」「非法目标」「多目标冲突」。
  - 修复：新增结论块提取与完整目标行扫描，分别产出 `unparsable`、`invalid-target`、`multiple-targets`；重复同一员工不算冲突，出现不同对象时不再任选首个。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 项目经理输出无结论 / 空目标 / 非法员工 / 多个不同员工 → 对话流失败提示
  - [x] 只读提示固定展示「项目经理指派失败」「已停止」和对应失败原因
  - [x] 本轮停止、项目经理标为失败、不启动任何员工、不回退单选、不自动重试
- [x] 失败原因未持久化，刷新或开启新轮次后失败留痕消失
  - 原因：旧流水线没有失败码与失败时间，且失败轮次直接重置时没有归档快照。
  - 修复：在 `roles.pm.runs[].assignment` 写入 `failureCode / failedAt` 并保持 `finalRoleId = null`、`confirmedAt = null`；新轮次开始前通过 `archiveCurrentCycleSnapshot()` 归档未归档轮次。
  - 涉及：`src/main.js`

### 角色流水线 → 旧会话首次指派待审批兼容
- [x] 旧 `waiting_review` 会话补充内容让项目经理重答后，刷新会丢失旧审批上下文并误走自动流转
  - 原因：兼容判断只依赖临时状态，没有持久化到该轮次。
  - 修复：`normalizePipeline()` 识别旧待审批轮次并写入 `pmApprovalLegacy` 与 `legacyApprovalCompat`；补充重答期间沿用旧卡片。人工【流转】、终止、完成当前轮次或开启新轮次时清除兼容标记。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 打开旧版「首次指派 · 待审批」会话 → 补充消息 / 改选流转 / 终止 / 新轮次
  - [x] 仅打开旧会话不会自动启动模型或变更状态
  - [x] 旧卡片仍支持改选、【流转】与【终止】，新轮次才恢复免审批自动流转

### 对话流 → 历史审批记录
- [x] 历史审批记录过滤条件未显式排除 `decision === 'auto'`
  - 原因：旧代码只判断 `run.decision || run.comment`，会把自动流转与人工审批混在一起。
  - 修复：仅保留人工 `approved / rejected` 与既有「已补充」，显式排除 `decision === 'auto'`。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 旧数据角色审批卡片 → 历史审批记录

### 顶部员工步骤条 / 角色契约 / 模式说明
- [x] 审批模式、快速模式、项目经理角色契约与项目说明仍写「首次指派需审批」
  - 原因：`PIPELINE_MODE_OPTIONS`、`buildRoleWireText()`、`docs/roles.json`、`docs/role-pipeline-design.md`、`README.md` 未同步新规则。
  - 修复：按需求文档 v2 固定文案替换模式说明、快速模式约束、项目经理 `summary` 与 `contract`，并同步设计说明和 README。
  - 涉及：`src/main.js`、`docs/roles.json`、`docs/role-pipeline-design.md`、`README.md`
  - 查看路径：主页面 → 顶部员工步骤条右侧流程模式说明 / 项目经理角色契约

## 静态检查

- [x] `node --check src/main.js` 通过
- [x] `node -e "JSON.parse(require('fs').readFileSync('docs/roles.json','utf8'))"` 通过
- [x] `npm run build` 通过（无 ESLint 依赖，未新装依赖）
