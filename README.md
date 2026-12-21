# Codex CLI Web Controller

通过官方 `codex app-server` 协议接管本机 Codex CLI 的 Web 界面。终端 TUI 能做的事这里都能做，并且事件流以结构化方式优美呈现。

## 架构

```
浏览器 ──WebSocket──> Vite dev server 插件 ──stdio JSON-RPC──> codex app-server
```

- `server/codex-bridge.js`：启动 `codex app-server --stdio`，完成 initialize 握手，提供请求/响应与通知转发
- `server/vite-plugin.js`：在 dev server 上挂 `/codex-ws`，用随机令牌校验连接（令牌注入页面 meta）
- `src/core/codex-client.js`：浏览器端 JSON-RPC 客户端
- `src/main.js`：会话、消息流、审批、中断的界面编排

## 运行

```bash
npm install
npm run dev
```

打开 http://localhost:5180 。首次发送消息时会创建新会话；也可以在左侧点击历史会话继续。

## 已接管的 Codex 能力

| 能力 | 协议方法 |
| --- | --- |
| 新建 / 续聊 / 历史会话 | `thread/start` `thread/resume` `thread/read` `thread/list` |
| 编辑会话标题 | `thread/name/set` + `thread/name/updated` |
| 发送 / 追加指令 / 中断 | `turn/start` `turn/steer` `turn/interrupt` |
| 粘贴图片输入 | `turn/start` `turn/steer` 的 `UserInput.image`（data URL） |
| 思考与回答流 | `item/reasoning/*` `item/agentMessage/delta` |
| 命令执行与实时输出 | `item/commandExecution/*` |
| 文件变更 diff | `item/fileChange/*` |
| MCP 工具调用 | `item/mcpToolCall/*` |
| 命令 / 补丁 / 权限审批 | `item/*/requestApproval` `applyPatchApproval` |
| Agent 向用户提问 | `item/tool/requestUserInput` |
| 模型切换 | `model/list` + `turn/start` 的 `model` 参数 |
| 权限模式切换 | `thread/start` 的 `sandbox` + `approvalPolicy`，`turn/start` 的 `sandboxPolicy`（默认全部权限） |
| Token 用量 | `thread/tokenUsage/updated` |

## 说明

- 服务只监听本机，WebSocket 使用一次性随机令牌，其他本机程序无法直接接管 Codex。
- 对话标题支持在顶部标题栏点击铅笔按钮或双击编辑，左侧会话记录可双击标题或右键选择「重命名」。
- 命令执行仍遵循 Codex 自身的沙箱与审批策略；底部默认选中「全部权限」（`danger-full-access` + `approvalPolicy: never`），表示完全自动执行，请谨慎使用。
- `npm run build` 只构建前端静态资源；WebSocket 桥接依赖 dev server，生产部署需要单独的 Node 服务（未包含在本版本）。

## PWA

- `npm run build` 后产物包含 `manifest.webmanifest` 与 `sw.js`，生产环境下页面会自动注册 Service Worker，可安装为独立应用。
- 缓存策略：导航请求网络优先、断网回退应用壳；`/assets/` 下带 hash 的资源缓存优先。
- 开发模式不注册 Service Worker，避免缓存干扰 HMR 和 WebSocket 桥接。
- 图标由 `node scripts/generate-icons.mjs` 生成（仅依赖 Node 内置模块），修改配色后重新运行即可。
