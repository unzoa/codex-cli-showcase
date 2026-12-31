# 指派失败交互优化 · 设计说明

- 项目：codex-cli-showcase
- 需求：这里判定指派失败，需要优化交互内容
- 角色：UI设计师
- 参考实现：`src/main.js` 的 `PM_ASSIGNMENT_FAILURE_LABEL` / `collectPipelineTraceRecords` / `buildPipelineTraceHtml`；样式 `src/styles/chat.css` 的 `.pipeline-trace*` / `.pipeline-btn*` / `.pm-assign-*`
- 设计规范依据：项目当前没有 DESIGN.md，本轮沿用 `src/styles/chat.css` 既有 token 与组件（`.pipeline-btn`、`.pm-assign-option`、`.pipeline-trace`），不新增色值

## 一、设计北极星

**失败不是终点，是一条分岔路口：卡片必须在一屏内回答三件事 —— 为什么失败（可核对）、下一步点哪里（可执行）、谁来决定（用户）。**

## 二、现状问题（代码已核对）

1. **只读死胡同**：`buildPipelineTraceHtml` 的失败分支只输出「项目经理指派失败 / 已停止 / 原因：xxx / 本轮未自动流转。请修改需求后重新发送。」，没有任何可点控件；失败后 `renderPipelineCard` 直接隐藏底部卡片，用户无处可去。
2. **原因不可核对**：界面只有三条通用文案（未找到可解析的指派结论 / 未找到合法指派对象 / 识别到多个不同指派对象），`parseAssignment` 已经解析出的 `targetText`（模型到底写了谁）没有回显，用户不知道该改什么。
3. **责任甩回用户**：「请修改需求后重新发送」把恢复动作全部推给用户，但失败往往与需求内容无关（是模型没按格式输出或写了个不存在的角色），用户重打一遍还是可能失败。

## 三、方案总览（三处改动，均落在失败留痕卡片内）

| # | 改动 | 目的 |
|---|---|---|
| A | 原因区加「项目经理写的是：`xxx`」回显 + 可折叠「查看项目经理的原始结论」 | 让用户能自己核对失败点 |
| B | 底部加行动区：`让项目经理重新判断`（主）+ `手动指定员工`（次） | 给两条可执行的恢复路径 |
| C | 引导文案改为「本轮已停止，没有员工开始工作。可以重试，也可以直接指定一名员工继续。」 | 去掉指责感，改成动作导向 |

## 四、卡片线框（失败态 · 可操作）

```
┌──────────────────────────────────────────────────────────────┐
│ 项目经理指派失败   [已停止]                                   │  ← 头部不变（红色徽章）
│                                                              │
│ 原因：未找到合法指派对象                                      │
│ 项目经理写的是：`前端`                                        │  ← 新增（仅 invalid-target / multiple-targets）
│ ▸ 查看项目经理的原始结论                                      │  ← 新增折叠（原生 details）
│                                                              │
│ 本轮已停止，没有员工开始工作。你可以让项目经理重新判断一次，   │
│ 或直接指定一名员工继续。                                      │  ← 改写后的引导行
│                                                              │
│ [ 让项目经理重新判断 ]  [ 手动指定员工 ]                      │  ← 新增行动区
└──────────────────────────────────────────────────────────────┘
```

点开「手动指定员工」后，卡片在行动区下方就地展开（不弹窗、不新增卡片）：

```
│ 选择接下来由谁继续                                            │
│ ( ) 项目经理  ( ) 产品经理  ( ) 文档对接助理  ( ) UI设计师     │  ← 复用 .pm-assign-group / .pm-assign-option
│ ( ) 程序员   ( ) 测试工程师                                   │
│ [ 确认指派 ]  [ 取消 ]                                        │
```

## 五、逐元素规格

### A. 原因区

| 元素 | 文案 / 内容 | 出现条件 | 样式 |
|---|---|---|---|
| 原因行 | `原因：{三条固定映射文案}` | 恒定 | 沿用 `.pipeline-trace-line` |
| 回显行 | `项目经理写的是：` + 等宽 `code` 片段（`targetText` 原文） | `failureCode` 为 `invalid-target` / `multiple-targets` 且 `targetText` 非空 | 新增 `.pipeline-trace-quote`；`code` 片段用 `font-family: var(--mono)`、`background: var(--code-bg)`、`color: var(--text)`、`padding: 0 4px`、`border-radius: 4px` |
| 无结论说明 | `项目经理的回复里没有出现「指派给：xxx」这样的结论。` | `failureCode === 'unparsable'` 且 `raw` 为空 | 同 `.pipeline-trace-line`，色 `var(--text-dim)` |
| 原始结论折叠 | `<details><summary>查看项目经理的原始结论</summary><pre>{raw}</pre></details>` | `raw` 非空 | `summary` 11px、`var(--text-dim)`、`cursor: pointer`；`pre` 用 `var(--bg-code)` + 1px `var(--border-soft)`、`border-radius: 6px`、`font-family: var(--mono)`、11px、`white-space: pre-wrap`、`max-height: 120px`、`overflow: auto` |

### B. 行动区

| 元素 | 文案 | 行为 | 样式 |
|---|---|---|---|
| 主按钮 | `让项目经理重新判断` | 用上一轮用户需求原文重新发给项目经理（走现有 new-cycle 流程，无需用户重打）；点击后按钮置 `disabled` + `aria-busy="true"`，文案改 `正在重新判断…` | `.pipeline-btn.primary` |
| 次按钮 | `手动指定员工` | 就地展开手动区（再次点击 = 收起） | `.pipeline-btn` |
| 手动区标题 | `选择接下来由谁继续` | 展开后显示 | `.pipeline-trace-line`，12px |
| 员工单选组 | 6 名员工（仅列出已启用的） | 默认**不预选**（失败即无可信推荐，不猜） | 复用 `.pm-assign-group` + `.pm-assign-option`，`role="radiogroup"` + `aria-label="选择接下来由谁继续"` |
| 确认指派 | `确认指派` | 选中后才可点；确认后立即启动该角色并回写本轮指派结果 | `.pipeline-btn.primary`，未选时 `disabled` |
| 取消 | `取消` | 收起手动区，回到两个按钮 | `.pipeline-btn` |

### C. 引导行

原文案：`本轮未自动流转。请修改需求后重新发送。`
新文案：`本轮已停止，没有员工开始工作。你可以让项目经理重新判断一次，或直接指定一名员工继续。`

## 六、状态与流转（关键规则）

1. **只有「当前轮次」的失败卡片可操作**：`record.cycle === pipeline.cycle && pipeline.status === 'failed'` 时才渲染行动区。归档轮次（`pipeline.cycles`）里的失败卡片一律只读，只显示原因 + 回显 + 折叠 —— 历史不该再长出按钮。
2. **重试**：点击后卡片不消失，按钮变为「正在重新判断…」；PM 新回合完成后，旧失败卡片自动降级为只读历史，新回合结尾出现新的留痕卡片（成功则为绿色「已自动流转」）。
3. **手动接管**：确认指派后，该卡片原位变为成功态 —— 徽章换成 `.pipeline-trace-badge.auto` 样式、文案 `已手动接管`；行动区整块替换为一行说明 `已由你手动指派给「{角色名}」，本轮已继续流转。`；手动区收起。
4. **卡片不可操作时**（历史态）不渲染任何 `<button>`，保持现状的纯只读语义。

## 七、无障碍与键盘

- 所有可点元素用原生 `<button type="button">`，Tab 可达，自动继承全局 `:focus-visible` 的 2px 强调色焦点环（`chat.css` 末尾统一规则），不额外覆写 `outline`。
- 折叠用原生 `<details>/<summary>`，键盘 Enter/Space 可展开。
- 单选组 `role="radiogroup"` + `aria-label="选择接下来由谁继续"`。
- 重试进行中：按钮 `disabled` + `aria-busy="true"`，避免连点重复发起回合。

## 八、设计取舍

1. **不做自动重试**：静默重试会掩盖失败、白烧 token，且用户看不到发生过什么；把决定权留给用户，两条路各点一次即可。
2. **主按钮选「重新判断」而不是「重新发送」**：多数失败是模型输出格式问题，重跑一次成本最低，且不必让用户重打需求。
3. **保留「手动指定」作为次按钮但常驻可见**：这是唯一 100% 能走通的兜底路径，失败态下不能藏进二级菜单。
4. **手动区默认不预选**：失败意味着没有可信推荐，预选一个员工等于替用户猜，容易被误点「确认指派」。
5. **行动区只出现在当前轮次**：历史留痕保持只读，避免用户点了历史卡片上的按钮却作用于当前轮次，产生错位。

## 九、验收标准（肉眼可判定）

1. 触发一次指派失败后，卡片上同时可见：原因行、`项目经理写的是：…` 回显行（`invalid-target` / `multiple-targets` 时）、引导行、两个按钮。
2. `unparsable` 且无原始结论时，不出现空白的「查看项目经理的原始结论」折叠，改为显示无结论说明。
3. 点「让项目经理重新判断」后按钮变灰并显示「正在重新判断…」，PM 回合结束后旧卡片不再有按钮、新卡片出现在对话流末尾。
4. 点「手动指定员工」就地展开 6 个员工单选项，未选中时「确认指派」为禁用态；选中并确认后卡片徽章变为绿色「已手动接管」，行动区消失，目标角色开始工作。
5. 深色 / 浅色 / 赛博朋克三个主题下，卡片边框仍为 `--red-border`，按钮文字与背景对比清晰，键盘 Tab 焦点环可见。
6. 切到其它会话再切回、或刷新后，失败卡片能恢复且当前轮次仍可操作、历史轮次仍只读。

## 十、给开发的实现提示

- `parseAssignment` 已经返回 `targetText`，但 `assignmentRecord` 目前只存了 `raw` 与 `reason`，需要补存 `targetText`，并经 `collectPipelineTraceRecords` 透传给 `buildPipelineTraceHtml`。
- 「重新判断」复用现有 `send(上一轮用户需求原文)` 即可（`pipeline.status === 'failed'` 时 `buildPipelineSendContext` 会走 new-cycle），无需新写发送逻辑。
- 「确认指派」复用 `activateRoleAfterPmAssignment(threadId, roleId, '', { viaApproval: true })`，但需把本轮失败记录的 `failureCode/failedAt` 清掉并标记为「手动接管」，否则该卡片会被判定为既非 auto 也非 failed 而消失。
- 新增样式统一放 `src/styles/chat.css` 的 `.pipeline-trace` 区块内，类名统一以 `.pipeline-trace-` 为前缀。
