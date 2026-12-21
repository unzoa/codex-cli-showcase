# Codex CLI Web Controller

一个通过官方 `codex app-server` 协议接管本机 Codex CLI 的 Web / PWA 控制台。

它在浏览器里提供常用的 Codex CLI 对话能力，并把回答、命令执行、文件变更、MCP 调用和审批请求以结构化卡片呈现，适合长时间对话、多项目并行和后台运行。

## 界面预览

![Codex CLI Web Controller 界面](docs/screenshots/overview.png)

左侧按项目分组展示历史会话，中间是对话流与命令执行卡片，右侧依次是本次文件变更和收藏栏。

## 功能特性

### 会话与项目

- **历史会话管理**：新建、续聊、读取和切换历史会话，自动打开最近一次会话。
- **按项目分组**：左侧边栏按工作目录归组，项目支持手风琴折叠；当前会话所属项目自动高亮。
- **最近记录与补位**：每个项目默认展示最近 10 条记录；当前打开的旧会话不在其中时会自动补入。
- **后台运行不丢内容**：切换到其他会话后，运行中的会话会在后台继续接收事件；切回时从内存缓存恢复本轮内容，避免丢失切走前的输出。
- **会话重命名**：支持标题栏铅笔按钮、双击标题或左侧会话右键菜单重命名。
- **收藏与快速定位**：左侧会话星标可加入右侧收藏栏；点击收藏记录会打开会话、展开左侧边栏和对应项目，并滚动到具体记录。

### 对话与输入

- **发送 / 追加 / 中断**：空闲时发送新指令，运行中按 Enter 会追加到当前轮次（`turn/steer`），点击停止按钮可中断本轮执行。
- **图片输入**：支持从剪贴板粘贴 PNG / JPEG / WebP / GIF 图片，单条最多 8 张、单张不超过 20 MB；输入区显示缩略图预览，可单独移除，发送时按 `UserInput.image` 传递。
- **模型与推理强度**：输入框下方的状态栏可切换模型和推理强度，不同会话的选择会分别保存。
- **权限模式**：支持「全部权限」「工作区权限」「只读权限」，按会话持久化。
- **工作状态**：输入框下方显示 `ready` / `working`，左侧会话和右侧收藏记录也会同步显示运行状态。

### 实时事件流

- **Markdown 渲染**：支持代码块高亮、表格、列表和链接，并使用 DOMPurify 清洗 HTML。
- **流式输出**：agent 消息、plan 和命令输出增量展示；流式光标只出现在当前进行中轮次的最后一条 agent 消息上。
- **命令执行小卡片**：不直接展示 `/bin/zsh ...` 原始命令；运行中显示跳动动画、`正在运行` 和 spinner。多个连续命令以横向卡片从左到右排列并自动换行，点击卡片可展开输出并占满整行。
- **执行结果**：结束后显示 `命令执行`、退出码和耗时。
- **文件变更 diff**：对话流和右侧「本次文件变更」栏均可展开查看文件 diff；文件变更栏支持拖拽调宽并记住宽度。
- **MCP 工具调用**：展示工具名称、运行状态和进度输出。
- **轮次分隔**：每轮对话结束追加分割线，便于区分多轮任务。
- **轮次书签**：对话右侧显示轮次刻度，滚动时高亮当前轮次，点击刻度可跳转到对应轮次。
- **性能保护**：增量渲染按帧限频；超长代码块跳过高亮，超长消息降级为纯文本，减少大输出导致的页面卡顿。

### 审批与交互

- **命令审批**：允许、本会话允许或拒绝。
- **文件写入审批**：展示待修改文件列表，支持允许、本会话允许或拒绝。
- **额外权限审批**：展示权限请求原因和具体权限项。
- **Agent 提问**：当 Codex 需要补充信息时，以弹窗表单收集选项或文本输入。

### 界面与 PWA

- **浅色 / 深色主题**：一键切换并持久化。
- **三栏可折叠**：左侧项目栏、右侧收藏栏和文件变更栏均可收起或展开。
- **PWA 支持**：构建产物包含 `manifest.webmanifest` 与 Service Worker，可安装为独立窗口应用。

## 环境要求

- Node.js 20.19+ 或 22.12+（Vite 8 的运行要求）
- 本机已安装并登录 Codex CLI
- `codex app-server` 命令可用

## 快速开始

```bash
npm install
npm run dev
```

打开 <http://localhost:5180>。

首次发送消息时会自动创建新会话；也可以点击左侧历史会话继续，或点击项目旁的新建按钮在该项目目录下开始对话。

## 使用说明

### 1. 新建与切换会话

- 点击左侧项目旁的 `+` 按钮，可在该项目目录下新建会话。
- 点击左侧任意历史会话即可切换；运行中的会话会显示 `working`。
- 当前会话所属项目会高亮，并自动展开。
- 点击左侧边栏底部的刷新按钮可重新拉取历史会话列表。

### 2. 发送消息与中断

- 输入内容后按 `Enter` 发送，按 `Shift + Enter` 换行。
- 当前轮次运行中时，`Enter` 会把新内容追加到当前轮次；点击输入框右侧的停止按钮可中断执行。
- 运行状态显示在输入框下方：`ready` 表示空闲，`working` 表示正在执行。

### 3. 粘贴图片

直接复制截图后在输入框区域粘贴，图片会以缩略图显示在输入区；点击缩略图右上角按钮可移除，再按 `Enter` 连同文字一起发送。支持 PNG / JPEG / WebP / GIF，单条最多 8 张，单张不超过 20 MB。

### 4. 查看命令执行与文件变更

- 命令运行时会显示动画卡片；点击卡片可展开完整输出。
- 文件修改会同时出现在对话流和右侧「本次文件变更」栏。
- 点击右侧文件行可展开 diff；拖动右侧栏左边缘可调整宽度。

### 5. 收藏与定位

- 点击左侧会话旁的星标，将其加入右侧收藏栏。
- 点击右侧收藏记录，会切换到该会话，并自动展开左侧对应项目、滚动到该记录。
- 双击收藏记录标题可直接重命名。

### 6. 模型、推理强度与权限

输入框下方的状态栏可切换模型、推理强度和权限模式。权限模式包括：

| 模式 | 说明 |
| --- | --- |
| 全部权限 | 完全自动执行，不弹出审批（默认） |
| 工作区权限 | 仅允许修改工作区，需要时请求审批 |
| 只读权限 | 只读访问，需要时请求审批 |

每个会话会分别保存自己的模型、推理强度和权限选择。

### 7. 安装为 PWA

`npm run build` 后，`dist/` 会包含 `manifest.webmanifest` 和 `sw.js`。将构建产物与兼容的 Node 服务一起部署到 HTTPS 或 `localhost` 后，可通过浏览器安装为独立窗口应用。

> 注意：当前版本的 WebSocket 桥接只挂在 Vite dev server 上，`npm run build` 只生成前端静态资源，不能脱离兼容的 Node 服务单独运行对话功能。开发模式不会注册 Service Worker，避免缓存干扰 HMR 和 WebSocket 连接。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Enter` | 发送消息；运行中追加到当前轮次 |
| `Shift + Enter` | 输入框内换行 |
| `⌘ / Ctrl + [` | 折叠或展开左侧边栏 |
| `⌘ / Ctrl + ]` | 折叠或展开右侧收藏栏 |
| `Enter` / `Esc` | 会话标题编辑时确认 / 取消 |
| `←` / `→` | 聚焦文件变更栏分隔条时微调宽度（每次 16px） |

## 架构

```text
浏览器 ──WebSocket /codex-ws──> Vite dev server 插件 ──stdio JSON-RPC──> codex app-server
```

- `server/codex-bridge.js`：启动 `codex app-server --stdio`，完成初始化握手，转发 JSON-RPC 请求、响应与通知。
- `server/vite-plugin.js`：在 Vite dev server 上挂载 `/codex-ws`，使用随机令牌校验连接，并把令牌注入页面。
- `server/git-branch.js`：监听项目 `.git/HEAD`，同步分支信息到侧边栏。
- `src/core/codex-client.js`：浏览器端 WebSocket JSON-RPC 客户端。
- `src/core/markdown.js`：Markdown 渲染、代码高亮与安全清洗。
- `src/main.js`：会话管理、消息流、审批、模型与权限切换等界面编排。
- `src/styles/`：基础布局、对话流与 Markdown 样式。
- `public/sw.js`、`public/manifest.webmanifest`：PWA 缓存与安装配置。

## 已接管的 Codex 能力

| 能力 | 协议方法 |
| --- | --- |
| 新建 / 续聊 / 历史会话 | `thread/start` `thread/resume` `thread/read` `thread/list` |
| 编辑会话标题 | `thread/name/set` + `thread/name/updated` |
| 发送 / 追加指令 / 中断 | `turn/start` `turn/steer` `turn/interrupt` |
| 粘贴图片输入 | `turn/start` `turn/steer` 的 `UserInput.image`（data URL） |
| 回答与 Plan 流 | `item/agentMessage/delta` `item/plan/delta` |
| 命令执行与实时输出 | `item/commandExecution/*` |
| 文件变更 diff | `item/fileChange/*` |
| MCP 工具调用 | `item/mcpToolCall/*` |
| 命令 / 补丁 / 权限审批 | `item/*/requestApproval` `applyPatchApproval` |
| Agent 向用户提问 | `item/tool/requestUserInput` |
| 模型与推理强度切换 | `model/list` + `turn/start` 的 `model`、`effort` 参数 |
| 权限模式切换 | `thread/start` 的 `sandbox` + `approvalPolicy`，`turn/start` 的 `sandboxPolicy` + `approvalPolicy` |

> 当前版本不展示 `reasoning` 思考过程，也不展示 Token 用量。

## 安全说明

- 服务只监听本机，WebSocket 连接使用每次启动随机生成的令牌校验，降低其他本机程序直接连接的风险。
- 默认权限模式为「全部权限」（`danger-full-access` + `approvalPolicy: never`），命令和文件修改会自动执行，请根据任务风险谨慎选择。
- 命令执行仍受 Codex 自身的沙箱与审批策略约束。
