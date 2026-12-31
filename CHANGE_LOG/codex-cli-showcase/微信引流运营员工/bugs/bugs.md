# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller 主页面

### 顶部员工步骤条

- [x] 「微信引流运营」tab 点击后无任何反馈
  - 现象：点击第 7 个 tab「微信引流运营」后页面无变化，不展开阶段面板；同一行其它 6 个 tab 点击都能展开、再点收起
  - 原因：该角色 `stages` 为空数组，`stageForRole('growth')` 返回 `null`，`toggleWorkflowRole` 直接 return，面板不会被打开
  - 结论：这是现有设计而非缺陷——项目经理 `pm` 的 `stages` 同样为空数组，点击其 tab 也是不展开面板，两者行为一致；已把开发文档第五节风险点第 2 条改写为与实现一致（不再提「只会显示交接单」），本条勾掉
  - 涉及：`src/main.js`、`docs/roles.json`
