# BUGS

> 未解决格式 `- [ ] xxx`
> 已解决格式 `- [x] xxx`
> ***注意***修改完成要标注完成

## [1] Codex CLI Web Controller 主页面 (`src/main.js`)

### 右侧收藏栏 → 收藏记录列表

- [x] 收藏栏右侧内边距视觉过大：右侧留白约 27px，左侧仅 10px
  - 原因：`.favorites-sidebar` 与 `.changes-sidebar` / `.todo-sidebar` 共用 `padding: 12px 10px` + `overflow-y: auto` + `scrollbar-gutter: stable`，滚动发生在这层 aside 自身（左侧栏的滚动发生在内层 `.thread-list`，并自定义了 8px 细滚动条）；收藏栏未定义 `::-webkit-scrollbar`，落到系统默认宽度（Windows Chrome 约 17px），17px 槽 + 10px padding ≈ 27px 右留白。
  - 修复：给 `.favorites-sidebar` 补上与左侧 `.thread-list` 一致的 8px 细滚动条（滑块 `--border` + 2px `--bg-elevated` 边框），滚动条槽从约 17px 降到 8px，右侧留白（10px padding + 8px 槽）与左侧栏结构对齐。
  - 涉及：`src/styles/chat.css`
  - 查看路径：主页面 → 右侧收藏栏 → 收藏记录列表
  - 回归：左侧会话列表滚动条、文件变更栏、Todo 侧栏样式未改动；收藏栏拖拽排序插入线仍按 `.favorite-item` 定位，不受影响。
  - 测试员工回标（2027-01-01）：已写入 [todo-tree.md](../todo-tree.md)，待按该清单人工肉眼确认。
