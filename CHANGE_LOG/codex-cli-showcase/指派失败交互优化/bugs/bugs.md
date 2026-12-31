# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller 主页面 (`src/main.js`)

### 对话流 → 项目经理指派失败卡片

- [x] 【手动指定员工】键盘展开 / 收起手动选人区后焦点丢失：在按钮上按 Enter 展开后焦点落到页面顶部，需重新从头按 Tab 才能进入员工单选项
  - 原因：展开 / 收起走 `renderPipelineConversationTraces` 整块替换卡片 `innerHTML`，被聚焦的按钮随之被移除，浏览器把焦点交回 `body`
  - 修复：新增 `focusTracePickButton(key)`，在「展开 / 收起」「取消」两处重绘后按卡片 key 把焦点还原到【手动指定员工】按钮（`focus({ preventScroll: true })`，不滚动卡片位置）
  - 涉及：`src/main.js`（`conversation` 的 `click` 处理里 `data-trace-pick` / `data-trace-assign-cancel` 分支、`focusTracePickButton`）
- [x] 【确认指派】手动选人区展开期间若卡片发生重绘，已选中的员工会回到未选状态且【确认指派】重新变灰
  - 原因：单选选中态只记在临时变量里，重绘生成的单选组不带 `checked`；`确认指派` 的可用态也在重绘后回到初始禁用态
  - 修复：`buildTraceRolePickerHtml` 按 `traceUi.selectedRoleId` 回填选中员工的 `checked`，并同步【确认指派】的禁用态
  - 涉及：`src/main.js`（`buildTraceRolePickerHtml`）
  - 触发概率低：需要展开手动区期间卡片被重绘（例如另一窗口同步到同一会话）
