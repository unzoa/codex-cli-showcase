# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller 主页面 (src/main.js)

### 顶部员工步骤条 → 角色列表
- [x] 员工列表只有四名员工，缺少「项目经理」，且未排在第一位
  - 原因：`ROLE_ORDER = ['req', 'doc', 'dev', 'qa']`，`docs/roles.json` 也只有四名员工；步骤条图标、初始状态、旧数据兜底都按四角色遍历。
  - 修复：`docs/roles.json` 首位新增 `pm`（项目经理，不输出交接单，输出「## 指派结论」）；`ROLE_ORDER` 改为 `['pm', 'req', 'doc', 'dev', 'qa']`；`ROLE_STAGE_ICON` 与 `WORKFLOW_ICONS` 补齐项目经理图标；`freshRoleStates()` / `normalizePipeline()` 按新顺序遍历，旧会话缺 `pm` 时自动补默认状态。
  - 涉及：`docs/roles.json`、`src/main.js`
  - 查看路径：主页面 → 顶部员工步骤条 → 五名员工段
  - [x] 步骤条按「项目经理 → 产品经理 → 文档对接助理 → 程序员 → 测试工程师」顺序展示
  - [x] 旧会话缺少项目经理状态时显示「未开始」，历史轮次记录不被破坏
- [x] 无流水线时被动识别的阶段会把项目经理误标为「已通过」
  - 原因：被动识别按 `ROLE_ORDER` 下标判断已完成角色，项目经理插到首位后，命中产品经理时项目经理下标更小被判为已通过。
  - 修复：`workflowRoleStatesForRender()` 被动识别分支中，项目经理始终返回 `pending`。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 打开无流水线记录的旧会话 → 顶部员工步骤条 → 项目经理段

### 顶部员工步骤条 → 流程模式说明
- [x] 流程模式说明仍写「四个角色逐角色执行」「按顺序连续执行」
  - 原因：`PIPELINE_MODE_OPTIONS` 文案未随项目经理指派规则更新。
  - 修复：审批模式与快速模式说明改为「先由项目经理指派员工，首次指派需人工审批，后续由项目经理自行决定下一角色并自动流转」；极速模式说明改为「不经过角色流程，消息直接交给 AI 对话；顶部只记录项目经理状态」。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 顶部员工步骤条右侧 → 流程模式选择区「?」说明浮层

### 输入框 → 发送入口
- [x] 审批模式 / 快速模式发送后直接进入产品经理，未先经过项目经理
  - 原因：`buildPipelineSendContext()` 新一轮固定返回 `roleId: 'req'`，`commitPipelineSendStart()` 固定把 `currentRole` 设为 `req`。
  - 修复：新一轮 `roleId` 与 `currentRole` 改为 `pm`，重置五角色后 `roles.pm.status = 'working'`。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 输入框 → 选择审批模式或快速模式发送任意需求
  - [x] 发送后顶部步骤条「项目经理」段显示进行中 / 运行中
- [x] 极速模式发送与回合结束不更新顶部项目经理状态
  - 原因：极速模式 `buildPipelineSendContext()` 返回 `null`，没有写入流水线状态，回合完成也不处理。
  - 修复：新增 `markTurboPipelineWorking()` / `markTurboPipelineFailed()`，发送时把 `currentRole = 'pm'`、`roles.pm.status = 'working'`；`handlePipelineTurnCompleted()` 增加极速分支，回合完成 / 失败时同步项目经理状态为已通过 / 失败；不创建其它角色流转，也不注入角色契约。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 流程模式选择「极速模式」→ 发送消息并等待回复
  - [x] 极速模式回复期间项目经理段显示「进行中」，回复结束后显示「已通过」，不出现指派卡片

### 对话流 → 项目经理指派结论与首次指派审批卡片
- [x] 项目经理回复没有可解析的指派协议，仍按交接单解析
  - 原因：所有角色共用 `parseHandoff()`，项目经理不产生交接单。
  - 修复：新增 `parseAssignment()` / `resolveRoleIdFromText()` / `parseAssignmentFromReplies()`，解析「## 指派结论」里的「指派给：xxx」与理由；支持角色 id、显示名、简称及常见别名（文档对接员 / 测试人员等），取最长命中；解析不到目标时返回 `null`，不猜测。
  - 涉及：`src/main.js`、`docs/roles.json`
- [x] 首次指派未展示员工 radio-group 审批卡片
  - 原因：`renderPipelineCard()` 只按交接单渲染「通过 / 打回」卡片。
  - 修复：新增 `isPmAssignmentWaiting()` 与 `buildPmAssignmentCardHtml()`，展示指派结论、五名员工 radio-group（默认选中推荐目标，可改选）与【流转】/【终止】按钮，不展示交接单区块；`confirmPmAssignment()` 记录最终选择并启动目标角色；解析失败时不预选，按钮禁用直到用户选择。
  - 涉及：`src/main.js`、`src/styles/chat.css`
  - 查看路径：主页面 → 对话流末尾 → 首次指派审批卡片
  - [x] 卡片默认选中项目经理推荐目标，可改选任意员工（含项目经理本人）
  - [x] 点击【流转】后才进入被指派员工
- [x] 快速模式隐藏了首次指派审批卡片
  - 原因：`renderPipelineCard()` 对快速模式直接返回隐藏。
  - 修复：快速模式下若处于项目经理首次指派待审批，仍渲染指派卡片；步骤条项目经理段在快速模式保留「待审批」徽标。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 选择快速模式发送需求 → 对话流首次指派卡片与步骤条项目经理段

### 角色流水线 → 员工完成后的流转
- [x] 员工完成后仍进入角色间审批卡片，且按 `ROLE_ORDER` 固定取下一角色
  - 原因：`handlePipelineTurnCompleted()` 在快速模式用 `nextRoleAfter()` 连续流转，在审批模式进入 `waiting_review`。
  - 修复：任一员工完成后直接置为已通过并切到 `pm`，由项目经理重新判断下一角色；项目经理后续指派解析成功后调用 `activateRoleAfterPmAssignment()` 直接启动目标角色，不再审批；`buildNextRolePrompt()` 改为汇总各角色最新产物与项目经理指派理由，不再依赖 `ROLE_ORDER.slice()` 上游前缀；项目经理确认「本轮需求已完成」时归档结束。
  - 涉及：`src/main.js`
  - 查看路径：主页面 → 任一员工完成后 → 对话流与顶部步骤条
  - [x] 员工完成后不弹出角色间审批卡片，自动进入项目经理决策
  - [x] 项目经理可指派任意角色（含项目经理本人），不固定沿用原顺序
- [x] 后台会话停在待启动状态时只有快速模式会补发下一角色
  - 原因：`resumeFastPipelineIfNeeded()` 只对快速模式生效。
  - 修复：去掉快速模式限制，切回会话时只要当前角色处于 `pending` 就补发开场指令。
  - 涉及：`src/main.js`

### 角色流水线 → 状态兼容与旧逻辑
- [x] 旧的 `approveCurrentRole()` 可能被用于项目经理待审批
  - 原因：旧审批函数没有区分项目经理。
  - 修复：`approveCurrentRole()` 遇到 `currentRole === 'pm'` 直接返回，项目经理必须走指派卡片的【流转】；`terminateCurrentCycle()` 允许在快速模式首次指派卡片上终止本轮。
  - 涉及：`src/main.js`
