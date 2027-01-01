/**
 * 应用入口：通过 codex app-server 协议完整接管 Codex CLI。
 * 职责：会话管理、消息发送/中断、事件流渲染、权限审批、模型切换。
 */
import './styles/base.css'
import './styles/chat.css'
import './styles/markdown.css'
import { renderMarkdown } from './core/markdown'
import { CodexClient } from './core/codex-client'
import { formatUsageLimitText, isUsageLimitError } from './core/usage-limit'
import { mountWorkflowPanel } from './components/workflow-panel.jsx'
import workflow from '../docs/workflow.json'
import rolesConfig from '../docs/roles.json'

// ---------- 基础工具 ----------
const escapeHtml = (str) =>
  String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const el = (html) => {
  const node = document.createElement('div')
  node.innerHTML = html.trim()
  return node.firstElementChild
}

// HTML 增量同步：流式回复与侧边栏都用它替换 innerHTML，避免整棵子树重建导致闪动
const htmlSyncTemplate = document.createElement('template')

function syncHtmlInto(container, html) {
  htmlSyncTemplate.innerHTML = html
  syncChildren(container, htmlSyncTemplate.content)
}

function syncChildren(currentParent, nextParent) {
  const currentNodes = [...currentParent.childNodes]
  const nextNodes = [...nextParent.childNodes]
  const count = Math.max(currentNodes.length, nextNodes.length)
  for (let i = 0; i < count; i++) {
    const current = currentNodes[i]
    const next = nextNodes[i]
    if (!next) {
      current.remove()
      continue
    }
    if (!current) {
      currentParent.appendChild(next.cloneNode(true))
      continue
    }
    const synced = syncDomNode(current, next)
    if (synced !== current) currentParent.replaceChild(synced, current)
  }
}

function syncDomNode(current, next) {
  // 节点类型或标签不同无法原地更新，直接克隆新节点替换
  if (current.nodeType !== next.nodeType) return next.cloneNode(true)
  if (current.nodeType === Node.TEXT_NODE || current.nodeType === Node.COMMENT_NODE) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue
    return current
  }
  if (current.nodeType === Node.ELEMENT_NODE) {
    if (current.tagName !== next.tagName) return next.cloneNode(true)
    syncAttributes(current, next)
    syncChildren(current, next)
  }
  return current
}

function syncAttributes(current, next) {
  // 先移除多余属性，再同步新增或变化的属性，属性值相同不触发写入
  for (const attr of [...current.attributes]) {
    if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name)
  }
  for (const attr of next.attributes) {
    if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value)
  }
}

// 同步滚动容器的 HTML，同时保留用户当前滚动位置，避免列表重绘后跳回顶部
function syncHtmlKeepingScroll(container, html, scrollContainer = container) {
  const scrollTop = scrollContainer?.scrollTop || 0
  syncHtmlInto(container, html)
  if (scrollContainer && scrollContainer.scrollTop !== scrollTop) {
    scrollContainer.scrollTop = scrollTop
  }
}

// 只有类名状态变化时才写入 classList，避免无意义的重绘
function setClassFlag(node, className, enabled) {
  if (!node) return
  const next = Boolean(enabled)
  if (node.classList.contains(className) !== next) node.classList.toggle(className, next)
}

// 收藏星标 icon：项目分组、最近记录与右侧收藏栏共用
const FAVORITE_STAR_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.98 4.02 4.44.64-3.21 3.13.76 4.42L8 11.62l-3.97 2.09.76-4.42L1.58 6.16l4.44-.64L8 1.5z"/></svg>`
// 收藏记录拖拽手柄 icon：六点栅格，提示该记录可以上下拖动排序
const FAVORITE_DRAG_ICON = `<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="3.5" cy="3" r="1"/><circle cx="8.5" cy="3" r="1"/><circle cx="3.5" cy="6" r="1"/><circle cx="8.5" cy="6" r="1"/><circle cx="3.5" cy="9" r="1"/><circle cx="8.5" cy="9" r="1"/></svg>`
// 整轮复制按钮 icon：默认显示重叠纸片，复制成功后切换为对勾
const TURN_COPY_ICON = `<svg class="turn-copy-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`
const TURN_COPIED_ICON = `<svg class="turn-copied-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`

// 对话流只渲染明确支持的 ThreadItem 类型；reasoning 以及协议新增/隐藏类型直接忽略，
// 不创建 DOM、不写入会话缓存，避免出现“事件：xxx”节点撑开布局造成闪动。
const SUPPORTED_ITEM_TYPES = new Set([
  'userMessage',
  'agentMessage',
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  // Codex multi-agent：父线程派生 / 等待子 agent 的工具调用卡片（spawnAgent / wait / …）
  'collabAgentToolCall',
  'webSearch',
  'plan',
  'contextCompaction',
])

// 每个项目下最多展示的历史记录条数（按最近更新时间倒序取前 N 条）
const MAX_THREADS_PER_PROJECT = 10
// 右侧栏「最近记录」跨项目展示的条数，同样按最近更新时间倒序
const MAX_RECENT_THREADS = 10

// 上下文超限自动处理：最多连续自动恢复 1 次，防止压缩无效时无限循环
const MAX_CONTEXT_RECOVERIES = 1
// 服务商实际的上下文窗口上限（tokens），用于展示用量与百分比
const CONTEXT_WINDOW_TOKENS = 1048568
// 常见模型服务商的上下文超限报错文案（含 InvalidParameter 包装的英文报错）
const CONTEXT_LIMIT_PATTERNS = [
  /exceeds the context limit/i,
  /context[_ -]?(?:window|length)[^\n]{0,60}(?:exceed|limit|too (?:long|large|many))/i,
  /(?:exceed|over)[^\n]{0,30}context[_ -]?(?:window|length)/i,
  /context[_ -]?(?:window|length)[^\n]{0,40}(?:full|exhausted)/i,
  /maximum context length/i,
  /prompt is too long/i,
  /input (?:is )?too long/i,
  /too many tokens/i,
  /token limit/i,
  /超出.{0,6}上下文/,
  /上下文.{0,10}(?:超限|超出|超过|过长|已满)/,
  /输入.{0,10}过长/,
]

// 权限模式预设：默认全部权限；thread/start 用 sandbox，turn/start 用 sandboxPolicy
const PERMISSION_MODES = {
  full: {
    label: '全部权限',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
  workspace: {
    label: '工作区权限',
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite' },
  },
  readonly: {
    label: '只读权限',
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly' },
  },
}
const DEFAULT_PERMISSION_MODE = 'full'

function normalizePermissionMode(mode) {
  return PERMISSION_MODES[mode] ? mode : DEFAULT_PERMISSION_MODE
}

function getPermissionPreset(mode) {
  return PERMISSION_MODES[normalizePermissionMode(mode)]
}

// ---------- 骨架 ----------
document.querySelector('#app').innerHTML = `
  <div class="app">
    <!-- 最左侧应用菜单栏：类似 VS Code 活动栏，点击切换主页 / Todo / 人员 / Skill / 快捷键 -->
    <nav class="app-menu" id="app-menu" aria-label="应用导航">
      <div class="app-menu-items">
      <button class="app-menu-item" type="button" data-app-page="home" title="主页" aria-label="主页">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 8.3 8 3l5.5 5.3V13a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M6.4 14v-3.8h3.2V14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="app-menu-label">主页</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="todo" title="Todo" aria-label="Todo">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 4l1.2 1.2L6 2.8M2.5 8.5l1.2 1.2L6 7.3M2.5 13l1.2 1.2L6 11.8M8 4h5.5M8 8.5h5.5M8 13h5.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="app-menu-label">todo</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="people" title="人员" aria-label="人员">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="5.8" cy="5.4" r="2.1" fill="none" stroke="currentColor" stroke-width="1.4"/>
          <path d="M1.8 13.2c0-2.1 1.8-3.6 4-3.6s4 1.5 4 3.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <circle cx="11.6" cy="6.4" r="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/>
          <path d="M11 9.7c1.8.1 3.3 1.3 3.3 3.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span class="app-menu-label">人员</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="skills" title="Skill" aria-label="Skill">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M9.3 1.8 3.8 8.9h3.6l-.8 5.3 5.6-7.1H8.7l.6-5.3z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
        </svg>
        <span class="app-menu-label">skill</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="doc" title="Doc 文档" aria-label="Doc 文档">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 2.5h5.3l3.2 3.2v7.8H4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M9.3 2.5v3.2h3.2M6 8h4.5M6 10.3h4.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="app-menu-label">Doc</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="shortcuts" title="快捷键" aria-label="快捷键">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1.5" y="4" width="13" height="8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/>
          <path d="M4.2 6.6h.01M6.4 6.6h.01M8.6 6.6h.01M10.8 6.6h.01M12.2 6.6h.01M4.6 9.4h6.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        <span class="app-menu-label">快捷键</span>
      </button>
      <button class="app-menu-item" type="button" data-app-page="settings" title="设置" aria-label="设置">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/>
          <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span class="app-menu-label">设置</span>
      </button>
      </div>
      <!-- 菜单栏底部的折叠按钮：点击或按 ⌘/Ctrl + B 收起菜单栏 -->
      <button class="app-menu-toggle" id="btn-toggle-app-menu" type="button" title="收起菜单栏 (⌘/Ctrl + B)" aria-label="收起菜单栏" aria-keyshortcuts="Meta+B Control+B" aria-expanded="true">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10 3.5 5.5 8 10 12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
    </nav>

    <!-- 菜单栏折叠后的独立圆形展开按钮：脱离菜单栏，悬浮在内容区左上角 -->
    <button class="app-menu-open-btn" id="btn-open-app-menu" type="button" title="展开菜单栏 (⌘/Ctrl + B)" aria-label="展开菜单栏" aria-keyshortcuts="Meta+B Control+B" hidden>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>

    <div class="app-pages">
      <!-- 主页：左侧栏 + 顶部步骤 + 对话流 + 收藏；Todo 已拆为全局独立页面 -->
      <div class="app-page app-page-home" id="page-home" data-app-page-panel="home">
      <aside class="sidebar">
      <div class="sidebar-head">
        <span class="brand">codex</span>
        <div class="sidebar-head-actions">
          <span class="conn-state" id="conn-state">connecting…</span>
          <button class="sidebar-icon-btn" id="btn-collapse-left" type="button" title="收起侧边栏 (⌘/Ctrl + [)" aria-label="收起侧边栏" aria-keyshortcuts="Meta+[ Control+[">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M6 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M12.2 5.8L10 8l2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
        </div>
      </div>

      <button class="cwd-picker" id="btn-cwd" type="button" title="选择工作目录">
        <span class="cwd-label">工作目录</span>
        <span class="cwd-value" id="cwd">—</span>
      </button>

      <button class="btn-new-thread" id="btn-new-thread" type="button">＋ 新对话</button>

      <div class="thread-list" id="thread-list"></div>

      <div class="sidebar-footer">
        <div class="sidebar-footer-row">
          <span class="sidebar-footer-label">项目 <span id="sidebar-project-count">0</span></span>
          <div class="sidebar-footer-actions">
            <button class="sidebar-icon-btn" id="btn-refresh-threads" type="button" title="刷新" aria-label="刷新">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M15.33 2.67V6.67H11.33M13.66 10a6 6 0 1 1-1.41-6.24L15.33 6.67" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button class="sidebar-icon-btn" id="btn-collapse-projects" type="button" title="折叠全部" aria-label="折叠全部">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.5 7L8 3.5 11.5 7M4.5 12L8 8.5l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </aside>

    <main class="chat">
      <div class="chat-titlebar">
        <button class="sidebar-icon-btn" id="btn-rename-thread" type="button" title="编辑对话标题（Enter 保存 · Esc 取消）" aria-label="编辑对话标题" aria-keyshortcuts="Enter Escape" hidden>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10.8 2.6l2.6 2.6-7.7 7.7-3.3.7.7-3.3 7.7-7.7z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
            <path d="M9.5 3.9l2.6 2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
          </svg>
        </button>
        <span class="chat-title" id="chat-title"></span>
      </div>
      <div class="workflow-shell">
        <div class="workflow-stepper" id="workflow-stepper" aria-label="工作流步骤条">
          <!-- 左侧栏收起后的「打开」入口：固定在步骤条最左侧 -->
          <button class="sidebar-icon-btn" id="btn-open-left" type="button" title="打开侧边栏 (⌘/Ctrl + [)" aria-label="打开侧边栏" aria-keyshortcuts="Meta+[ Control+[" hidden>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M6 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M9.8 5.8L12 8l-2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
          <div class="workflow-track" id="workflow-track" role="tablist" aria-label="四个角色"></div>
          <div class="workflow-meta" id="workflow-meta" hidden></div>
          <!-- 收藏栏收起后的「打开」入口：固定在步骤条最右侧，避免为此显示顶部标题栏 -->
          <div class="workflow-actions">
            <button class="sidebar-icon-btn" id="btn-open-right" type="button" title="打开收藏栏 (⌘/Ctrl + ])" aria-label="打开收藏栏" aria-keyshortcuts="Meta+] Control+]" hidden>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
                <path d="M10 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
                <path d="M6.2 5.8L4 8l2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
        <!-- React 孤岛：内部由 src/components/workflow-panel.jsx 的 GlassCard 接管（玻璃 + 三栏内容） -->
        <div class="workflow-panel" id="workflow-panel" hidden></div>
      </div>
      <div class="conversation-wrap">
        <div class="conversation" id="conversation" title="⌘/Ctrl + ↓ 将对话流滚动到底部并恢复自动跟随"></div>
        <nav class="turn-rail" id="turn-rail" aria-label="对话轮次导航" hidden></nav>
        <div class="turn-rail-tip" id="turn-rail-tip" role="tooltip" hidden>
          <span class="turn-rail-tip-index" id="turn-rail-tip-index"></span>
          <span class="turn-rail-tip-text" id="turn-rail-tip-text"></span>
        </div>
      </div>

      <div class="pipeline-card" id="pipeline-card" hidden></div>

      <div class="composer">
        <div class="composer-top">
          <span class="composer-project" id="composer-project" hidden></span>
          <!-- 项目名后的「+」：一键开启新会话，与侧边栏「新对话」走同一个 newThread() -->
          <button class="titlebar-action composer-new-thread" id="btn-composer-new-thread" type="button" title="开启新会话" aria-label="开启新会话" hidden>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3.2v9.6M3.2 8h9.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          </button>
          <div class="branch-picker" id="branch-picker" hidden>
            <button class="branch-trigger" id="btn-branch" type="button" title="切换分支" aria-haspopup="listbox" aria-expanded="false">
              <svg class="branch-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="4" cy="3.5" r="1.5"/>
                <circle cx="4" cy="12.5" r="1.5"/>
                <circle cx="12" cy="4.5" r="1.5"/>
                <path d="M4 5v6M12 6c0 2.6-1.6 4.1-4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
              </svg>
              <span class="branch-name" id="branch-name"></span>
              <span class="branch-conflict-badge" id="branch-conflict-badge" hidden></span>
              <svg class="branch-caret" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <div class="branch-menu" id="branch-menu" title="Esc 关闭分支菜单" hidden>
              <input class="branch-search" id="branch-search" type="text" placeholder="搜索分支…"
                aria-label="搜索分支" autocomplete="off" spellcheck="false">
              <div class="branch-menu-list" id="branch-menu-list" role="listbox" aria-label="切换分支"></div>
            </div>
          </div>
          <button class="titlebar-action composer-changes" id="btn-toggle-changes" type="button" title="文件变更（⌘/Ctrl + L 打开/收起）" aria-label="文件变更" aria-pressed="false" aria-keyshortcuts="Meta+L Control+L">
            <span class="changes-counts" id="composer-changes-counts">
              <span class="changes-metric"><span id="changes-pull-count">0</span>↓</span>
              <span class="changes-metric"><span id="changes-push-count">0</span>↑</span>
            </span>
          </button>
          <button class="titlebar-action composer-git-action" id="btn-commit" type="button" title="发送 commit 快捷提示词" aria-label="commit">commit</button>
          <button class="titlebar-action composer-git-action" id="btn-push" type="button" title="没有待推送的提交" aria-label="git push" disabled>push</button>
          <button class="titlebar-action composer-continue" id="btn-continue" type="button" title="发送「继续」提示词" aria-label="继续">继续</button>
        </div>
        <div class="composer-box">
          <div class="composer-attachments" id="composer-attachments" hidden></div>
          <div class="composer-row">
            <span class="prompt-mark">›</span>
            <textarea id="input" rows="1" placeholder="给 Codex 下达任务，Shift+Enter 发送，Enter 换行（支持粘贴图片）" title="Shift + Enter 发送消息 · Enter 换行" aria-keyshortcuts="Shift+Enter"></textarea>
            <button class="composer-action" id="composer-action" type="button" title="发送（Shift + Enter）" aria-label="发送" aria-keyshortcuts="Shift+Enter">
              <svg class="icon-send" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 19V5M5 12l7-7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="composer-hint">
          <span class="composer-left">
            <span class="composer-state">
              <span class="work-state" id="work-state">ready</span>
            </span>
            <span class="select-field">
              <select id="profile-select" class="status-select" title="Codex profile（cx -s）" aria-label="Codex profile"></select>
              <svg class="select-icon" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
            <span class="select-field">
              <select id="model-select" class="status-select" title="模型"></select>
              <svg class="select-icon" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
            <span class="select-field">
              <select id="effort-select" class="status-select" title="推理强度"></select>
              <svg class="select-icon" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
            <span class="select-field">
              <select id="permission-select" class="status-select" title="权限模式" aria-label="权限模式">
                ${Object.entries(PERMISSION_MODES)
                  .map(([value, mode]) => `<option value="${value}">${escapeHtml(mode.label)}</option>`)
                  .join('')}
              </select>
              <svg class="select-icon" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
            <span class="context-usage" id="context-usage" title="上下文窗口与使用量将在对话开始后显示">
              <span class="context-usage-label">上下文</span>
              <span class="context-usage-value" id="context-usage-value">--</span>
            </span>
          </span>
          <button class="theme-toggle" id="btn-theme" type="button" title="切换到浅色模式" aria-label="切换到浅色模式">
            <svg class="theme-icon theme-icon-sun" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="3.3" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M8 1.2v1.4M8 13.4v1.4M3.2 3.2l1 1M11.8 11.8l1 1M1.2 8h1.4M13.4 8h1.4M3.2 12.8l1-1M11.8 4.2l1-1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
            <svg class="theme-icon theme-icon-moon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M14 10.6A5.6 5.6 0 1 1 5.4 2 4.6 4.6 0 0 0 14 10.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
            </svg>
            <svg class="theme-icon theme-icon-cyber" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M9.3 1.5 3.7 8.8h3.7l-.9 5.7 5.8-7.5H8.6l.7-5.5z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>
            </svg>
            <svg class="theme-icon theme-icon-ai" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M7.2 1.8 8.5 5.5l3.7 1.3-3.7 1.3L7.2 11.8 5.9 8.1 2.2 6.8l3.7-1.3L7.2 1.8z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
              <path d="M12.4 10.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6.6-1.5z" fill="currentColor"/>
            </svg>
          </button>
        </div>
      </div>
    </main>

    <aside class="changes-sidebar" id="changes-sidebar" aria-label="本次文件变更">
      <div class="sidebar-resizer" id="changes-resizer" role="separator" aria-orientation="vertical"
        aria-label="拖拽调整文件变更栏宽度" title="拖拽调整宽度；聚焦后按 ← / → 每次调整 16px" aria-keyshortcuts="ArrowLeft ArrowRight" tabindex="0"></div>
      <div class="sidebar-head">
        <span class="brand">文件变更</span>
        <div class="sidebar-head-actions">
          <span class="changes-count" id="changes-count">0</span>
          <button class="sidebar-icon-btn" id="btn-collapse-changes" type="button" title="收起文件变更栏（⌘/Ctrl + L）" aria-label="收起文件变更栏" aria-keyshortcuts="Meta+L Control+L">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M10 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M4.8 5.8L7 8l-2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="changes-list" id="changes-list"></div>
    </aside>

    <aside class="favorites-sidebar" id="favorites-sidebar">
      <div class="sidebar-head">
        <button class="sidebar-icon-btn" id="btn-collapse-right" type="button" title="收起收藏栏 (⌘/Ctrl + ])" aria-label="收起收藏栏" aria-keyshortcuts="Meta+] Control+]">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
            <path d="M10 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
            <path d="M4.8 5.8L7 8l-2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <span class="brand">收藏</span>
        <span class="favorites-count" id="favorites-count">0</span>
      </div>
      <div class="favorite-list" id="favorite-list"></div>
      <div class="recent-list" id="recent-list" title="↑ / ↓ 切换最近记录中的会话"></div>
    </aside>
      </div>

      <!-- 人员页面：展示 docs/roles.json 的全部角色，内容由 renderPeoplePage 填充 -->
      <section class="app-page app-page-sub" id="page-people" data-app-page-panel="people" aria-label="人员" hidden>
        <header class="app-page-head">
          <span class="app-page-title">人员</span>
          <span class="app-page-meta" id="people-count"></span>
        </header>
        <div class="app-page-body">
          <div class="page-content">
<p class="app-page-desc">会话级流水线的角色配置。默认值来自 docs/roles.json；每个角色可在此禁用 / 开启，禁用后项目经理在主页不会再指派给该角色（步骤条与指派卡片同步变化）。绑定 Skill 可在本页运行时插拔：把下载的 skill 放入 Codex 配置目录的 skills/（默认 ~/.codex/skills/，可用 CODEX_HOME 指定）后，「+ 绑定 Skill」即可绑给任意角色，保存后模型派发会按新绑定注入。</p>
            <div class="info-card-list" id="people-list"></div>
          </div>
        </div>
      </section>

      <!-- Skill 页面：汇总 workflow.json 与 roles.json 引用到的全部 skill -->
      <section class="app-page app-page-sub" id="page-skills" data-app-page-panel="skills" aria-label="Skill" hidden>
        <header class="app-page-head">
          <span class="app-page-title">Skill</span>
          <span class="app-page-meta" id="skills-count"></span>
        </header>
        <div class="app-page-body">
          <div class="page-content skills-page-content">
            <p class="app-page-desc">按流程阶段汇总的全部 skill 及触发词，来自 docs/workflow.json 与人员页当前生效的角色绑定。</p>
            <input class="skill-search" id="skills-search" type="search" placeholder="搜索 skill 名称 / 角色 / 阶段 / 触发词…" aria-label="搜索 skill" autocomplete="off" />
            <div class="info-card-list skill-card-list" id="skills-list"></div>
            <p class="skill-empty" id="skills-empty" hidden>没有匹配的 skill</p>
          </div>
        </div>
      </section>

      <!-- Doc 页面：索引 doc/ 目录下的离线 HTML 文档，本应用内 iframe 预览，也可用系统浏览器打开 -->
      <section class="app-page app-page-sub" id="page-doc" data-app-page-panel="doc" aria-label="Doc" hidden>
        <header class="app-page-head">
          <span class="app-page-title">Doc</span>
          <span class="app-page-meta" id="doc-count"></span>
          <button class="doc-refresh-btn" id="btn-doc-refresh" type="button" title="重新扫描 doc/ 目录">刷新</button>
        </header>
        <div class="app-page-body doc-page-body">
          <div class="page-content doc-page-content">
            <p class="app-page-desc">项目里生成的离线 HTML 文档统一放在 <code>doc/</code> 目录，这里列出全部文档：左侧点选后在本应用内预览，也可以点「系统浏览器打开」用本机默认浏览器离线查看。</p>
            <div class="doc-layout">
              <aside class="doc-index" id="doc-index" aria-label="文档索引"></aside>
              <div class="doc-viewer">
                <div class="doc-viewer-bar">
                  <div class="doc-viewer-meta">
                    <span class="doc-viewer-title" id="doc-viewer-title">未选择文档</span>
                    <span class="doc-viewer-path" id="doc-viewer-path"></span>
                  </div>
                  <button class="btn-modal" id="btn-doc-open-browser" type="button" disabled>系统浏览器打开</button>
                </div>
                <iframe class="doc-frame" id="doc-frame" title="文档预览" sandbox="allow-scripts allow-same-origin allow-modals allow-popups"></iframe>
                <div class="doc-empty" id="doc-empty">暂无文档，把离线 HTML 放到项目 <code>doc/</code> 目录后点击右上角「刷新」。</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 快捷键页面：原左侧栏底部的快捷键速查迁到这里 -->
      <section class="app-page app-page-sub" id="page-shortcuts" data-app-page-panel="shortcuts" aria-label="快捷键" hidden>
        <header class="app-page-head">
          <span class="app-page-title">快捷键</span>
          <span class="app-page-meta">⌘ = Ctrl</span>
        </header>
        <div class="app-page-body">
          <div class="page-content">
            <div class="shortcut-list info-card">
              <div class="shortcut-row"><span class="shortcut-desc">菜单栏折叠 / 展开</span><kbd>⌘/Ctrl + B</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">左侧栏折叠 / 展开</span><kbd>⌘/Ctrl + [</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">右侧收藏栏折叠 / 展开</span><kbd>⌘/Ctrl + ]</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">Todo 栏展开 / 收起（全局）</span><kbd>⌘/Ctrl + T</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">折叠卡片展开 / 收起</span><kbd>⌘/Ctrl + S</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">文件变更栏打开 / 收起</span><kbd>⌘/Ctrl + L</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">对话流滚动到底部</span><kbd>⌘/Ctrl + ↓</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">发送消息 / 追加指令</span><kbd>Shift + Enter</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">输入框换行 / 保存编辑</span><kbd>Enter</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">中断本轮 / 关闭浮层</span><kbd>Esc</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">切换右侧最近记录</span><kbd>↑ / ↓</kbd></div>
              <div class="shortcut-row"><span class="shortcut-desc">调整文件变更栏宽度</span><kbd>← / →</kbd></div>
            </div>
          </div>
        </div>
      </section>

      <!-- 设置页面：本机环境相关配置，目前仅 Codex CLI 可执行文件路径 -->
      <section class="app-page app-page-sub" id="page-settings" data-app-page-panel="settings" aria-label="设置" hidden>
        <header class="app-page-head">
          <span class="app-page-title">设置</span>
          <span class="app-page-meta">本机环境</span>
        </header>
        <div class="app-page-body">
          <div class="page-content">
            <p class="app-page-desc">不同电脑上 Codex CLI 的安装位置不一样。默认会按「环境变量 → 本页配置 → 自动探测（PATH / Homebrew / nvm 等）」的顺序查找；自动探测失败或想指定其它版本时，在下面填写 codex 可执行文件的路径。</p>
            <article class="info-card">
              <div class="info-card-head">
                <div class="info-card-heading">
                  <h2 class="info-card-title">Codex CLI 路径</h2>
                  <span class="info-card-sub" id="codex-cli-source"></span>
                </div>
              </div>
              <div class="info-card-section">
                <span class="info-card-label">当前生效</span>
                <code class="codex-cli-current" id="codex-cli-current">读取中…</code>
              </div>
              <form class="codex-cli-form" id="codex-cli-form" autocomplete="off">
                <input class="codex-cli-input" id="codex-cli-input" type="text" placeholder="留空自动探测，例如 /Users/you/.nvm/versions/node/v22.23.2/bin/codex" autocomplete="off" spellcheck="false" aria-label="Codex CLI 路径">
                <button class="btn-modal primary" type="submit" id="btn-codex-cli-save">保存并重启</button>
                <button class="btn-modal" type="button" id="btn-codex-cli-reset">恢复自动探测</button>
              </form>
              <p class="app-page-desc" id="codex-cli-msg"></p>
              <p class="app-page-desc">提示：终端执行 <code>which codex</code>（Windows 用 <code>where codex</code>）查看本机路径。环境变量 <code>CODEX_CLI_PATH</code> 优先于本页配置；保存后配置写入 <code>~/.codex/web-controller-config.json</code>。</p>
            </article>
          </div>
        </div>
      </section>
    </div>

    <!-- Todo 全局侧栏：不属于任何页面，独立贴在 app body 内容区右侧，由最左侧菜单栏的 todo 项显示 / 隐藏 -->
    <aside class="todo-sidebar" id="todo-sidebar" aria-label="Todo 待办">
      <div class="sidebar-head">
        <button class="sidebar-icon-btn" id="btn-collapse-todo" type="button" title="收起 Todo 栏 (⌘/Ctrl + T)" aria-label="收起 Todo 栏" aria-keyshortcuts="Meta+T Control+T">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/>
            <path d="M10 2.5v11" fill="none" stroke="currentColor" stroke-width="1.3"/>
            <path d="M4.8 5.8L7 8l-2.2 2.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <span class="brand">Todo</span>
        <span class="todo-count" id="todo-count" title="已完成 / 总数">0/0</span>
      </div>
      <form class="todo-add" id="todo-add-form" autocomplete="off">
        <input class="todo-input" id="todo-input" type="text" maxlength="200" placeholder="添加待办，Enter 保存" aria-label="添加待办" autocomplete="off" spellcheck="false">
        <button class="todo-add-btn" type="submit" title="添加待办" aria-label="添加待办">＋</button>
      </form>
      <input class="todo-search" id="todo-search" type="search" placeholder="搜索待办…" aria-label="搜索待办" autocomplete="off" spellcheck="false">
      <div class="todo-list" id="todo-list"></div>
    </aside>
  </div>

  <div id="modal-root"></div>
  <div class="context-menu" id="context-menu" title="Esc 关闭菜单" hidden>
    <button class="context-menu-item" type="button" data-context-action="rename-thread" hidden>重命名</button>
    <button class="context-menu-item danger" type="button" data-context-action="delete-thread" hidden>删除</button>
    <button class="context-menu-item danger" type="button" data-context-action="remove-project" hidden>移除</button>
  </div>
    </div>
  </div>
`

const conversation = document.querySelector('#conversation')
const conversationWrap = document.querySelector('.conversation-wrap')
const turnRail = document.querySelector('#turn-rail')
const turnRailTip = document.querySelector('#turn-rail-tip')
const turnRailTipIndex = document.querySelector('#turn-rail-tip-index')
const turnRailTipText = document.querySelector('#turn-rail-tip-text')
const input = document.querySelector('#input')
const attachmentsEl = document.querySelector('#composer-attachments')
const btnAction = document.querySelector('#composer-action')
const workState = document.querySelector('#work-state')
const profileSelect = document.querySelector('#profile-select')
const modelSelect = document.querySelector('#model-select')
const effortSelect = document.querySelector('#effort-select')
const permissionSelect = document.querySelector('#permission-select')
const contextUsageEl = document.querySelector('#context-usage')
const contextUsageValueEl = document.querySelector('#context-usage-value')
const themeToggle = document.querySelector('#btn-theme')
const threadList = document.querySelector('#thread-list')
const btnRefreshThreads = document.querySelector('#btn-refresh-threads')
const btnCollapseProjects = document.querySelector('#btn-collapse-projects')
const sidebarProjectCount = document.querySelector('#sidebar-project-count')
const favoriteList = document.querySelector('#favorite-list')
const recentList = document.querySelector('#recent-list')
const favoritesCount = document.querySelector('#favorites-count')
const favoritesSidebar = document.querySelector('#favorites-sidebar')
// Todo 全局侧栏：独立贴在 app body 内容区右侧，不随页面切换
const todoSidebar = document.querySelector('#todo-sidebar')
const todoList = document.querySelector('#todo-list')
const todoCount = document.querySelector('#todo-count')
const todoInput = document.querySelector('#todo-input')
const todoAddForm = document.querySelector('#todo-add-form')
const todoSearch = document.querySelector('#todo-search')
// 最左侧应用菜单栏与各页面容器：点击菜单项切换页面
const appMenu = document.querySelector('#app-menu')
const btnToggleAppMenu = document.querySelector('#btn-toggle-app-menu')
const btnOpenAppMenu = document.querySelector('#btn-open-app-menu')
const appMenuItems = [...appMenu.querySelectorAll('[data-app-page]')]
const appPagePanels = new Map(
  [...document.querySelectorAll('[data-app-page-panel]')].map((node) => [node.dataset.appPagePanel, node]),
)
// 人员页与 Skill 页的动态内容宿主
const peopleCount = document.querySelector('#people-count')
const peopleList = document.querySelector('#people-list')
const skillsCount = document.querySelector('#skills-count')
const skillsList = document.querySelector('#skills-list')
const skillsSearch = document.querySelector('#skills-search')
const skillsEmpty = document.querySelector('#skills-empty')
// Doc 页：doc/ 离线 HTML 文档索引 + 内嵌预览 + 系统浏览器打开
const docCount = document.querySelector('#doc-count')
const docIndex = document.querySelector('#doc-index')
const docFrame = document.querySelector('#doc-frame')
const docEmpty = document.querySelector('#doc-empty')
const docViewerTitle = document.querySelector('#doc-viewer-title')
const docViewerPath = document.querySelector('#doc-viewer-path')
const btnDocRefresh = document.querySelector('#btn-doc-refresh')
const btnDocOpenBrowser = document.querySelector('#btn-doc-open-browser')
// 设置页：Codex CLI 路径
const codexCliForm = document.querySelector('#codex-cli-form')
const codexCliInput = document.querySelector('#codex-cli-input')
const codexCliCurrent = document.querySelector('#codex-cli-current')
const codexCliSource = document.querySelector('#codex-cli-source')
const codexCliMsg = document.querySelector('#codex-cli-msg')
const btnCodexCliSave = document.querySelector('#btn-codex-cli-save')
const btnCodexCliReset = document.querySelector('#btn-codex-cli-reset')
const changesSidebar = document.querySelector('#changes-sidebar')
const changesList = document.querySelector('#changes-list')
const changesCount = document.querySelector('#changes-count')
const changesResizer = document.querySelector('#changes-resizer')
const appEl = document.querySelector('.app')
const btnCollapseLeft = document.querySelector('#btn-collapse-left')
const btnOpenLeft = document.querySelector('#btn-open-left')
const btnCollapseRight = document.querySelector('#btn-collapse-right')
const btnOpenRight = document.querySelector('#btn-open-right')
const btnCollapseTodo = document.querySelector('#btn-collapse-todo')
const btnToggleChanges = document.querySelector('#btn-toggle-changes')
const btnCollapseChanges = document.querySelector('#btn-collapse-changes')
const composerProjectEl = document.querySelector('#composer-project')
const btnComposerNewThread = document.querySelector('#btn-composer-new-thread')
const branchPicker = document.querySelector('#branch-picker')
const btnBranch = document.querySelector('#btn-branch')
const branchNameEl = document.querySelector('#branch-name')
const branchConflictBadge = document.querySelector('#branch-conflict-badge')
const branchMenu = document.querySelector('#branch-menu')
const branchMenuList = document.querySelector('#branch-menu-list')
const branchSearchInput = document.querySelector('#branch-search')
const changesPullCount = document.querySelector('#changes-pull-count')
const changesPushCount = document.querySelector('#changes-push-count')
const btnCommit = document.querySelector('#btn-commit')
const btnPush = document.querySelector('#btn-push')
const btnContinue = document.querySelector('#btn-continue')
const btnRenameThread = document.querySelector('#btn-rename-thread')
const modalRoot = document.querySelector('#modal-root')
const contextMenu = document.querySelector('#context-menu')
const contextMenuItems = contextMenu.querySelectorAll('.context-menu-item')

const token = document.querySelector('meta[name="codex-token"]')?.content
const profileHash = document.querySelector('meta[name="codex-profile"]')?.content || null
const client = new CodexClient(token)

// ---------- 会话级模型/强度偏好 ----------
const THREAD_PREFS_KEY = 'codex-thread-prefs'
const HIDDEN_PROJECTS_KEY = 'codex-hidden-projects'
const PROJECT_NAMES_KEY = 'codex-project-names'
// 已完成待办分组是否折叠，跨刷新保留；默认折叠
const TODO_DONE_COLLAPSED_KEY = 'codex-todo-done-collapsed'
const SIDEBAR_STATE_KEY = 'codex-sidebar-collapsed'
// 当前应用菜单页面（主页 / 人员 / skill / 快捷键），跨刷新保留；todo 是全局侧栏，不参与页面切换
const APP_PAGE_KEY = 'codex-app-page'
// Doc 页上次选中的文档文件名，跨刷新保留
const DOC_ACTIVE_KEY = 'codex-doc-active'
const APP_PAGES = ['home', 'doc', 'people', 'skills', 'shortcuts', 'settings']
// 全局 Todo 侧栏是否展开，跨刷新保留；默认展开，与旧版右侧 Todo 栏一致
const TODO_PANEL_KEY = 'codex-todo-panel-open'
// 最左侧应用菜单栏是否折叠（⌘/Ctrl + B），跨刷新保留
const APP_MENU_COLLAPSED_KEY = 'codex-app-menu-collapsed'
const CHANGES_WIDTH_KEY = 'codex-changes-sidebar-width'
const THEME_KEY = 'codex-theme'
const THEMES = ['dark', 'light', 'cyberpunk', 'ai-editor']
const THEME_META_COLOR = { dark: '#161b22', light: '#f6f8fa', cyberpunk: '#070a16', 'ai-editor': '#0d0f14' }
const THEME_ACTION_LABEL = {
  dark: '切换到浅色模式',
  light: '切换到赛博朋克模式',
  cyberpunk: '切换到 AI 编辑器模式',
  'ai-editor': '切换到深色模式',
}
// 文件变更栏默认宽度，实际宽度完全由用户拖拽决定，不设上下限
const CHANGES_WIDTH_DEFAULT = 240

// 读取上次停留的页面；未知值回落到主页
function loadAppPage() {
  try {
    const raw = localStorage.getItem(APP_PAGE_KEY)
    return APP_PAGES.includes(raw) ? raw : 'home'
  } catch {
    return 'home'
  }
}

function persistAppPage(page) {
  try {
    localStorage.setItem(APP_PAGE_KEY, page)
  } catch {
    // 存储不可用时仅保留内存中的当前页面
  }
}

function loadDocActive() {
  try {
    return localStorage.getItem(DOC_ACTIVE_KEY) || ''
  } catch {
    return ''
  }
}

function persistDocActive(name) {
  try {
    if (name) localStorage.setItem(DOC_ACTIVE_KEY, name)
    else localStorage.removeItem(DOC_ACTIVE_KEY)
  } catch {
    // 存储不可用时仅保留内存中的选中项
  }
}

function loadTodoPanelOpen() {
  try {
    const raw = localStorage.getItem(TODO_PANEL_KEY)
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

function persistTodoPanelOpen() {
  try {
    localStorage.setItem(TODO_PANEL_KEY, state.todoPanelOpen ? '1' : '0')
  } catch {
    // 存储不可用时仅保留内存中的展开状态
  }
}

function loadAppMenuCollapsed() {
  try {
    return localStorage.getItem(APP_MENU_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function persistAppMenuCollapsed() {
  try {
    localStorage.setItem(APP_MENU_COLLAPSED_KEY, state.appMenuCollapsed ? '1' : '0')
  } catch {
    // 存储不可用时仅保留内存中的折叠状态
  }
}

// 左右侧边栏与文件变更栏的折叠状态，跨刷新保留
function loadSidebarCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(SIDEBAR_STATE_KEY) || '{}')
    return {
      left: Boolean(raw.left),
      right: Boolean(raw.right),
      // 文件变更栏默认收起，仅在点击标题栏 icon 后展开，避免初次进入挤占对话区
      changes: raw.changes === undefined ? true : Boolean(raw.changes),
    }
  } catch {
    return { left: false, right: false, changes: true }
  }
}

function persistSidebarCollapsed() {
  try {
    localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state.sidebarCollapsed))
  } catch {
    // 存储不可用时仅保留内存中的折叠状态
  }
}

// 只兜底非负值，避免负宽度导致布局异常；不限制最大或最小宽度
function normalizeChangesWidth(width) {
  return Math.max(0, Math.round(width))
}

// 读取文件变更栏宽度，未保存或异常时回落到默认 240px
function loadChangesWidth() {
  try {
    const saved = localStorage.getItem(CHANGES_WIDTH_KEY)
    if (saved === null) return CHANGES_WIDTH_DEFAULT
    const raw = Number(saved)
    return Number.isFinite(raw) ? normalizeChangesWidth(raw) : CHANGES_WIDTH_DEFAULT
  } catch {
    return CHANGES_WIDTH_DEFAULT
  }
}

// 应用宽度并同步分隔条的 aria-valuenow，供无障碍工具读取当前值
function applyChangesWidth(width) {
  state.changesWidth = normalizeChangesWidth(width)
  changesSidebar.style.width = `${state.changesWidth}px`
  changesResizer.setAttribute('aria-valuenow', String(state.changesWidth))
}

// 拖拽结束后持久化宽度，刷新后保持
function persistChangesWidth() {
  try {
    localStorage.setItem(CHANGES_WIDTH_KEY, String(state.changesWidth))
  } catch {
    // 存储不可用时仅保留内存中的宽度
  }
}

// 把外部输入收窄为受支持的主题名，避免非法值写入 data-theme
function normalizeTheme(theme) {
  return THEMES.includes(theme) ? theme : 'dark'
}

// 按深色 → 浅色 → 赛博朋克 → AI 编辑器 → 深色循环，返回下一个主题
function getNextTheme(theme) {
  const current = normalizeTheme(theme)
  return THEMES[(THEMES.indexOf(current) + 1) % THEMES.length]
}

// 读取主题偏好；仅支持 dark / light / cyberpunk / ai-editor，异常或未知值回落到深色
function loadTheme() {
  try {
    return normalizeTheme(localStorage.getItem(THEME_KEY))
  } catch {
    return 'dark'
  }
}

// 应用主题到根节点，并同步原生控件配色与移动端状态栏颜色
function applyTheme(theme) {
  const next = normalizeTheme(theme)
  document.documentElement.dataset.theme = next
  // 图标由 CSS 按 data-theme 显隐，这里只同步下一次切换动作的提示文案
  const actionLabel = THEME_ACTION_LABEL[next]
  themeToggle.title = actionLabel
  themeToggle.setAttribute('aria-label', actionLabel)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_META_COLOR[next])
}

// 切换并持久化主题，刷新后保持
function setTheme(theme) {
  const next = normalizeTheme(theme)
  applyTheme(next)
  try {
    localStorage.setItem(THEME_KEY, next)
  } catch {
    // 存储不可用时仅保留当前会话内的主题
  }
}

applyTheme(loadTheme())

function loadThreadPrefs(profile) {
  try {
    const raw = JSON.parse(localStorage.getItem(THREAD_PREFS_KEY) || '{}')
    // 只保留当前 profile 下的会话偏好，profile 切换后旧偏好自动失效
    return new Map(
      Object.entries(raw).filter(([, pref]) => pref?.profile && pref.profile === profile),
    )
  } catch {
    return new Map()
  }
}

function persistThreadPrefs() {
  try {
    localStorage.setItem(THREAD_PREFS_KEY, JSON.stringify(Object.fromEntries(state.threadPrefs)))
  } catch {
    // 存储不可用（隐私模式等）时仅保留内存中的选择
  }
}

// 读取当前 profile 下从侧边栏移除的项目 cwd 列表，按 profile 隔离避免互相影响
function loadHiddenProjects(profile) {
  try {
    const raw = JSON.parse(localStorage.getItem(HIDDEN_PROJECTS_KEY) || '{}')
    const list = raw?.[profile || '']
    return new Set(Array.isArray(list) ? list : [])
  } catch {
    return new Set()
  }
}

// 持久化当前 profile 的隐藏项目列表，仅隐藏侧边栏分组，不删除底层会话
function persistHiddenProjects() {
  try {
    const raw = JSON.parse(localStorage.getItem(HIDDEN_PROJECTS_KEY) || '{}')
    const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    all[state.profileHash || ''] = [...state.hiddenProjects]
    localStorage.setItem(HIDDEN_PROJECTS_KEY, JSON.stringify(all))
  } catch {
    // 存储不可用时仅保留内存中的隐藏状态
  }
}

// 读取当前 profile 下自定义的项目名称（cwd -> 名称），按 profile 隔离
function loadProjectNames(profile) {
  try {
    const raw = JSON.parse(localStorage.getItem(PROJECT_NAMES_KEY) || '{}')
    const names = raw?.[profile || '']
    if (!names || typeof names !== 'object' || Array.isArray(names)) return new Map()
    return new Map(
      Object.entries(names)
        .filter(([cwd, name]) => typeof cwd === 'string' && cwd && typeof name === 'string' && name.trim())
        .map(([cwd, name]) => [cwd, name.trim()]),
    )
  } catch {
    return new Map()
  }
}

// 持久化当前 profile 的项目名称映射，刷新后保留
function persistProjectNames() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROJECT_NAMES_KEY) || '{}')
    const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    all[state.profileHash || ''] = Object.fromEntries(state.projectNames)
    localStorage.setItem(PROJECT_NAMES_KEY, JSON.stringify(all))
  } catch {
    // 存储不可用时仅保留内存中的项目名称
  }
}

// 持久化当前 profile 的收藏会话：只写共享服务端（~/.codex/web-controller-state.json），
// 不再落 localStorage，随 ~/.codex 一起迁移，Chrome PWA 与原生 App 保持一致
function persistFavoriteThreads() {
  client.saveFavorites(state.profileHash, state.favoriteThreads)
}

// 接收服务端共享收藏：以服务端为准，服务端无记录（null）时视为还没有收藏
function applyFavoriteThreadsFromServer(profile, favorites) {
  if ((profile || '') !== (state.profileHash || '')) return
  const next = Array.isArray(favorites) ? favorites.filter((thread) => thread?.id) : []
  if (JSON.stringify(state.favoriteThreads) === JSON.stringify(next)) return
  state.favoriteThreads = next
  renderFavoriteList()
  renderThreadList()
}

// ---------- Todo 待办持久化 ----------
// 清洗 Todo 列表：只保留带 id 与文本的条目，长度与时间字段统一兜底，损坏数据直接丢弃
function sanitizeTodos(list) {
  if (!Array.isArray(list)) return []
  return list
    .filter((todo) => todo && typeof todo.id === 'string' && todo.id && typeof todo.text === 'string')
    .map((todo) => ({
      id: todo.id,
      text: todo.text.slice(0, 200),
      done: Boolean(todo.done),
      createdAt: Number(todo.createdAt) || Date.now(),
      updatedAt: Number(todo.updatedAt) || Number(todo.createdAt) || Date.now(),
    }))
}

// 读取已完成分组折叠状态：未保存过时默认折叠，只有明确存为 '0' 才视为展开
function loadTodoDoneCollapsed() {
  try {
    const saved = localStorage.getItem(TODO_DONE_COLLAPSED_KEY)
    return saved === null ? true : saved !== '0'
  } catch {
    return true
  }
}

function persistTodoDoneCollapsed() {
  try {
    localStorage.setItem(TODO_DONE_COLLAPSED_KEY, state.todoDoneCollapsed ? '1' : '0')
  } catch {
    // 存储不可用时仅保留内存中的折叠状态
  }
}

// 持久化 Todo：只写共享服务端（~/.codex/web-controller-state.json），
// 不再落 localStorage，随 ~/.codex 一起迁移，Chrome PWA 与原生 App 保持一致
function persistTodos() {
  client.saveTodos(state.todos)
}

// 接收服务端共享 Todo：以服务端为准，服务端无记录（null）时视为空列表
function applyTodosFromServer(todos) {
  const next = sanitizeTodos(todos)
  if (JSON.stringify(state.todos) === JSON.stringify(next)) return
  state.todos = next
  renderTodoList()
}

// 旧版 profile 指纹把整个 config.toml 也算了进去，codex 写项目信任等配置时会误判成切换。
// 指纹改为只看 auth.json 后，把旧指纹 key 下的隐藏项目一次性并入当前 profile，避免升级后读空
const PROFILE_STORAGE_VERSION_KEY = 'codex-profile-storage-version'
function migrateLegacyProfileStorage(profile) {
  try {
    if (localStorage.getItem(PROFILE_STORAGE_VERSION_KEY) === '2') return
    // 隐藏项目：同样把各旧 key 下的 cwd 去重合并到当前 profile
    const hidden = JSON.parse(localStorage.getItem(HIDDEN_PROJECTS_KEY) || '{}')
    if (hidden && typeof hidden === 'object' && !Array.isArray(hidden)) {
      const merged = new Set()
      for (const list of Object.values(hidden)) {
        if (!Array.isArray(list)) continue
        for (const cwd of list) {
          if (cwd) merged.add(cwd)
        }
      }
      if (merged.size) {
        hidden[profile || ''] = [...merged]
        localStorage.setItem(HIDDEN_PROJECTS_KEY, JSON.stringify(hidden))
      }
    }
    localStorage.setItem(PROFILE_STORAGE_VERSION_KEY, '2')
  } catch {
    // localStorage 不可用或内容损坏时跳过迁移，不影响正常加载
  }
}

migrateLegacyProfileStorage(profileHash)

// 把当前模型/强度/权限选择保存到当前会话
function saveCurrentThreadPref() {
  if (!state.threadId) return
  state.threadPrefs.set(state.threadId, {
    model: state.model,
    effort: state.effort,
    permissionMode: state.permissionMode,
    profile: state.profileHash,
  })
  persistThreadPrefs()
}

const state = {
  // 启动加载中：先不渲染欢迎屏与默认标题，避免刷新时闪一下「新对话」
  booting: true,
  // 当前 codex profile 指纹（cx -s 切换后变化）
  profileHash,
  // 当前 profile 名称（对应 ~/.codex/auth/<name>.json），底部下拉框回显用
  profile: null,
  // 当前应用菜单页面：home / doc / people / skills / shortcuts
  appPage: loadAppPage(),
  // Doc 页：doc/ 下的离线 HTML 文档列表与当前选中项
  docs: [],
  docActive: loadDocActive(),
  // 全局 Todo 侧栏是否展开（独立贴在 app body 右侧，由最左侧菜单栏的 todo 项切换）
  todoPanelOpen: loadTodoPanelOpen(),
  // 最左侧应用菜单栏是否折叠（⌘/Ctrl + B 切换）
  appMenuCollapsed: loadAppMenuCollapsed(),
  sidebarCollapsed: loadSidebarCollapsed(),
  threads: [],
  // 项目 cwd -> 当前 git 分支，由服务端监听 .git 推送
  gitBranches: {},
  // 项目 cwd -> 待拉取提交数（落后 upstream 的数量），由服务端 git-state 推送
  gitBehind: {},
  // 项目 cwd -> 待推送提交数（领先 upstream 的数量），由服务端 git-state 推送
  gitAhead: {},
  // 项目 cwd -> 未提交文件绝对路径 Set；null 表示非 git 仓库（无法判断提交状态）
  gitUncommitted: {},
  // 项目 cwd -> 合并冲突文件绝对路径 Set；null 表示非 git 仓库
  gitConflicts: {},
  // 项目 cwd -> 是否处于 merge 未完成状态（存在 MERGE_HEAD）
  gitMerging: {},
  // 项目 cwd -> 仓库根目录，用于把冲突文件绝对路径展示为仓库内相对路径
  gitRoots: {},
  // 侧边栏默认全部折叠：只记录用户主动展开的项目 cwd
  expandedProjects: new Set(),
  // 右侧栏的「最近记录」是否折叠，默认展开，方便不展开项目也能直接看最近 10 条
  recentCollapsed: false,
  // 用户从侧边栏移除的项目（cwd），只影响展示，不删除项目下的历史会话
  hiddenProjects: loadHiddenProjects(profileHash),
  // 用户自定义的项目名称（cwd -> 名称），仅影响侧边栏与收藏栏展示
  projectNames: loadProjectNames(profileHash),
  // 用户收藏到右侧栏的会话快照，按收藏栏当前展示顺序保存，支持拖拽调整
  // 收藏只以服务端（~/.codex/web-controller-state.json）为准，启动后由 loadFavorites 拉回
  favoriteThreads: [],
  // Todo 全局页面的待办列表，不区分 profile，通过本地服务跨窗口共享
  // 待办只以服务端（~/.codex/web-controller-state.json）为准，启动后由 loadTodos 拉回
  todos: [],
  // 【人员】页可插拔 skill：服务端 role-skills 覆盖表（roleId -> skillId[]）与本机 skill 注册表
  roleSkillOverrides: {},
  // 【人员】页启用 / 禁用状态：被禁用的角色 id 列表，项目经理不会把任务指派给这些角色
  disabledRoleIds: [],
  skillRegistry: [],
  // skill 注册表是否成功读取过：false 时提示「重启 dev server」而不是「没有可用 skill」
  skillRegistryLoaded: false,
  // 人员页当前展开 skill 选择器的角色 id 与搜索词
  peoplePickerRole: null,
  peoplePickerQuery: '',
  // Skill 页顶部搜索框的当前搜索词
  skillQuery: '',
  // Todo 页面已完成分组是否折叠，默认折叠，展开状态跨刷新保留
  todoDoneCollapsed: loadTodoDoneCollapsed(),
  // 文件变更栏里已展开 diff 的文件路径，实时更新重绘时保留展开状态
  expandedChanges: new Set(),
  // 文件变更栏宽度，支持拖拽左侧分隔条调整并跨刷新保留
  changesWidth: loadChangesWidth(),
  threadId: null,
  turnId: null,
  turnActive: false,
  // 新对话使用的工作目录，thread/start 时传给 app-server
  cwd: null,
  model: null,
  // 当前推理强度（reasoning effort），由 model/list 的 supportedReasoningEfforts 决定可选值
  effort: null,
  models: [],
  // 当前权限模式，底部权限下拉切换后对后续 turn 生效
  permissionMode: DEFAULT_PERMISSION_MODE,
  // 当前会话最近一次上下文用量，由 thread/tokenUsage/updated 通知更新
  tokenUsage: null,
  items: new Map(),
  // 已追加结束分割线的 turn id，避免同一轮重复追加
  finishedTurns: new Set(),
  // 轮次书签：每个用户消息气泡对应右侧轨道上的一个刻度
  turnMarks: [],
  activeTurnMark: -1,
  // 每个会话（threadId）的模型/强度/权限选择，切换会话时恢复，刷新后仍保留
  threadPrefs: loadThreadPrefs(profileHash),
  // 按 threadId 缓存会话数据：切走后后台流式事件继续写入，切回时据此重建对话流
  threadSessions: new Map(),
  // 子 agent 线程归属：childThreadId -> { parentId, turnId }；父线程通过 collabAgentToolCall 的 receiverThreadIds 登记
  subagentThreads: new Map(),
  // 子 agent 线程的条目缓存：childThreadId -> 会话缓存（同 threadSessions 结构），只给父线程的工作流证据用，不进侧边栏
  subagentSessions: new Map(),
  // 按 threadId 保存各自的工作流步骤状态（{ activeId, activeHit }）：步骤条只跟着当前 active 会话的对话流走
  workflowByThread: new Map(),
  // 会话级角色流水线：threadId -> { cycle, mode, auto, fastMode, status, currentRole, intake, roles, cycles }
  pipelineByThread: new Map(),
  // 新会话（尚未 thread/start）时流程模式三选一 radio 的草稿值；默认极速模式
  pipelineModeDraft: 'turbo',
  // 最近一次发送内容（输入、模型参数），上下文超限后用于自动重试
  lastTurnRequest: null,
}

permissionSelect.value = state.permissionMode

// 上一次同步给服务端的项目 cwd 列表，列表未变时不重复发送订阅消息
let gitWatchKey = ''
let gitWatchCwds = []
let gitRefreshTimer = 0

// ---------- 滚动 ----------
// 自动跟随开关：流式输出时贴底滚动；用户向上翻阅后暂停，滚回底部自动恢复
const autoFollow = { on: true }
// 自动跟随的缓动状态：内容按约 100ms 的节拍增长时，滚动仍按帧逼近最新底部，避免整段页面跟着一起跳
const autoScroll = { raf: 0, running: false, lastTime: 0, expectedTop: -1 }
// 程序性写入 scrollTop 后浏览器会在下一帧异步派发 scroll 事件；记录预期位置，
// 让 scroll 监听能识别并跳过这次「伪用户滚动」（滚动步骤先于 rAF 执行，故用 rAF 清理标记）
const programmaticScroll = { top: -1, clearRaf: 0 }

function writeConversationScrollTop(top) {
  programmaticScroll.top = top
  conversation.scrollTop = top
  if (programmaticScroll.clearRaf) return
  programmaticScroll.clearRaf = requestAnimationFrame(() => {
    programmaticScroll.clearRaf = 0
    programmaticScroll.top = -1
  })
}

function nearBottom() {
  return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 120
}

// 把可滚动容器贴到底部；已经在底部时跳过赋值，避免触发多余 scroll 事件与重排
function scrollOutputToBottom(node) {
  if (!node || !node.clientHeight) return
  const target = Math.max(0, node.scrollHeight - node.clientHeight)
  if (Math.abs(node.scrollTop - target) <= 1) return
  node.scrollTop = target
}

// 停止自动跟随的缓动滚动：切换会话、强制跳转或用户接管滚动时立即让出控制权
function stopAutoScroll() {
  if (autoScroll.raf) cancelAnimationFrame(autoScroll.raf)
  autoScroll.raf = 0
  autoScroll.running = false
  autoScroll.lastTime = 0
  autoScroll.expectedTop = -1
}

// 每帧向最新底部靠近：指数缓动保持跟手，步长上限避免长输出堆积后一次瞬移
function stepAutoScroll(now) {
  autoScroll.raf = 0
  if (!autoFollow.on) {
    stopAutoScroll()
    return
  }
  const target = Math.max(0, conversation.scrollHeight - conversation.clientHeight)
  const current = conversation.scrollTop
  const distance = target - current
  // 距离不足 1px 时直接落底，避免整数滚动位置下亚像素步长推不动而空转
  if (distance <= 1) {
    if (distance > 0) writeConversationScrollTop(target)
    autoScroll.running = false
    autoScroll.lastTime = 0
    autoScroll.expectedTop = -1
    return
  }
  // elapsed 上限 32ms：标签页切回或短暂掉帧后仍按一帧步长推进，不一口气跳过一大段
  const elapsed = autoScroll.lastTime ? Math.min(32, Math.max(1, now - autoScroll.lastTime)) : 16
  autoScroll.lastTime = now
  const easing = 1 - Math.exp(-elapsed / 36) // 36ms 时间常数：约 3 帧覆盖八成距离，连续增长时既跟手又不突跳
  const step = Math.min(distance, Math.max(1, Math.min(72, distance * easing)))
  const nextTop = current + step
  autoScroll.expectedTop = nextTop
  conversation.scrollTop = nextTop
  autoScroll.raf = requestAnimationFrame(stepAutoScroll)
}

// 启动自动跟随；动画已在跑时不重复调度，下一帧会自动读取最新内容高度
function scheduleAutoScroll() {
  if (!autoFollow.on || autoScroll.running) return
  autoScroll.running = true
  autoScroll.lastTime = performance.now()
  autoScroll.expectedTop = conversation.scrollTop
  autoScroll.raf = requestAnimationFrame(stepAutoScroll)
}

function maybeScroll(force = false) {
  // 非强制调用走缓动跟随；强制调用用于打开会话、报错定位等需要立即落底的场景
  if (!force) {
    if (!autoFollow.on) return
    scheduleAutoScroll()
    return
  }
  stopAutoScroll()
  const target = Math.max(0, conversation.scrollHeight - conversation.clientHeight)
  if (Math.abs(conversation.scrollTop - target) <= 1) return
  writeConversationScrollTop(target)
}

// 滚动时同步跟随状态：自动滚动自身触发的 scroll 不算用户接管；
// 若当前位置偏离预期目标，说明用户滚动了视图，立即停止动画并按是否接近底部决定是否继续跟随
conversation.addEventListener(
  'scroll',
  () => {
    const top = conversation.scrollTop
    if (autoScroll.running && Math.abs(top - autoScroll.expectedTop) <= 2) {
      scheduleActiveTurnMark()
      return
    }
    // 程序性滚动（让位补偿 / 强制落底）也会派发 scroll 事件，位置与预期一致时跳过，
    // 避免把自动跟随误判成用户接管而永久关掉
    if (programmaticScroll.top >= 0 && Math.abs(top - programmaticScroll.top) <= 2) {
      programmaticScroll.top = -1
      scheduleActiveTurnMark()
      return
    }
    if (autoScroll.running) stopAutoScroll()
    autoFollow.on = nearBottom()
    scheduleActiveTurnMark()
  },
  { passive: true },
)

// ---------- 轮次书签（右侧轮次导航） ----------
// 每个用户消息气泡视为一轮的起点；侧边轨道最多保留最近 30 轮，避免长会话生成过多刻度 DOM
const MAX_TURN_RAIL_TURNS = 30
let activeTurnRaf = 0

// 提取轮次预览文案：优先用户输入文本，纯图片消息回退为 [图片]，提示气泡与无障碍标签共用
function getTurnPreview(markEl) {
  const text = (markEl.querySelector('.msg-text')?.textContent || '').trim()
  if (text) return text.replace(/\s+/g, ' ')
  return markEl.querySelector('.msg-images') ? '[图片]' : '空消息'
}

// 截断过长的预览文案，避免提示气泡和无障碍标签过长
function truncatePreview(text, max = 60) {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

// 隐藏悬浮提示
function hideTurnTip() {
  turnRailTip.hidden = true
}

// 悬浮/聚焦刻度时显示该轮预览，位置对齐刻度并夹紧在会话容器内
function showTurnTip(btn, index) {
  const mark = state.turnMarks[index]
  if (!mark) return
  turnRailTipIndex.textContent = `第 ${mark.turnNumber} 轮`
  turnRailTipText.textContent = getTurnPreview(mark.el)
  turnRailTip.hidden = false
  // 先显示再量尺寸，才能按气泡实际高度做垂直居中与上下边界夹紧
  const wrapRect = conversationWrap.getBoundingClientRect()
  const btnRect = btn.getBoundingClientRect()
  const tipRect = turnRailTip.getBoundingClientRect()
  const idealTop = btnRect.top - wrapRect.top + btnRect.height / 2 - tipRect.height / 2
  const maxTop = Math.max(8, wrapRect.height - tipRect.height - 8)
  turnRailTip.style.top = `${Math.max(8, Math.min(idealTop, maxTop))}px`
}

// 按滚动位置计算当前轮次并高亮对应刻度
function updateActiveTurnMark() {
  const marks = state.turnMarks
  if (!marks.length || turnRail.hidden) return

  // 贴近底部时固定高亮最后一轮：最后一轮气泡可能尚未到达阈值，否则会误亮上一轮
  let active = 0
  if (nearBottom()) {
    active = marks.length - 1
  } else {
    // 以视口上方 96px 为基准线，取最后一个已越过基准线的用户消息
    const threshold = conversation.getBoundingClientRect().top + 96
    for (let i = 0; i < marks.length; i++) {
      if (marks[i].el.getBoundingClientRect().top <= threshold) active = i
      else break
    }
  }
  if (active === state.activeTurnMark) return
  state.activeTurnMark = active

  // 更新刻度高亮与无障碍状态
  marks.forEach((mark, i) => {
    const isActive = i === active
    setClassFlag(mark.btn, 'active', isActive)
    if (isActive) {
      if (mark.btn && mark.btn.getAttribute('aria-current') !== 'true') {
        mark.btn.setAttribute('aria-current', 'true')
      }
    } else if (mark.btn?.hasAttribute('aria-current')) {
      mark.btn.removeAttribute('aria-current')
    }
  })

  // 轮次过多导致轨道溢出时，把当前刻度滚入轨道可视区
  const btn = marks[active].btn
  if (
    btn &&
    (btn.offsetTop < turnRail.scrollTop ||
      btn.offsetTop + btn.offsetHeight > turnRail.scrollTop + turnRail.clientHeight)
  ) {
    const nextScrollTop = Math.max(0, btn.offsetTop - turnRail.clientHeight / 2)
    if (Math.abs(turnRail.scrollTop - nextScrollTop) > 1) turnRail.scrollTop = nextScrollTop
  }
}

// 滚动与尺寸变化频繁，用 rAF 合并到每帧最多计算一次
function scheduleActiveTurnMark() {
  if (activeTurnRaf) return
  activeTurnRaf = requestAnimationFrame(() => {
    activeTurnRaf = 0
    updateActiveTurnMark()
  })
}

// 点击刻度平滑跳转到对应轮次，让该轮用户消息顶部对齐会话视口上沿
function jumpToTurnMark(index) {
  const mark = state.turnMarks[index]
  if (!mark) return
  const targetTop =
    conversation.scrollTop + mark.el.getBoundingClientRect().top - conversation.getBoundingClientRect().top - 16
  // 跳往历史轮次时先暂停自动跟随，避免流式输出把视图拉回底部；落点靠近底部时 scroll 事件会自动恢复跟随
  stopAutoScroll()
  autoFollow.on = false
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  conversation.scrollTo({ top: Math.max(0, targetTop), behavior: reduceMotion ? 'auto' : 'smooth' })
  hideTurnTip()
}

// 扫描会话里的用户消息并重建轨道刻度；气泡集合未变时只同步预览文案，避免重复创建 DOM
function refreshTurnRail() {
  const allUserEls = [...conversation.querySelectorAll('.msg-user')]
  // 超过阈值时裁剪掉最旧的轮次，只保留最近 30 轮用于侧边导航
  const startIndex = Math.max(0, allUserEls.length - MAX_TURN_RAIL_TURNS)
  const userEls = allUserEls.slice(startIndex)
  const unchanged =
    userEls.length === state.turnMarks.length && userEls.every((userEl, i) => state.turnMarks[i].el === userEl)

  // 同一批气泡只刷新文案（item/completed 可能补全图片内容），不重建刻度
  if (unchanged) {
    state.turnMarks.forEach((mark, i) => {
      // 保留真实轮次编号：裁剪掉旧轮次后，第一枚刻度仍显示它在整段会话中的轮次
      mark.turnNumber = startIndex + i + 1
      const label = `跳转到第 ${mark.turnNumber} 轮：${truncatePreview(getTurnPreview(mark.el))}`
      if (mark.btn && mark.btn.getAttribute('aria-label') !== label) {
        mark.btn.setAttribute('aria-label', label)
      }
    })
    updateActiveTurnMark()
    return
  }

  // 少于两轮时不显示轨道，单轮对话没有跳转意义
  state.turnMarks = userEls.map((userEl, index) => ({
    el: userEl,
    btn: null,
    turnNumber: startIndex + index + 1,
  }))
  state.activeTurnMark = -1
  turnRail.innerHTML = ''
  hideTurnTip()
  const hideRail = userEls.length < 2
  if (turnRail.hidden !== hideRail) turnRail.hidden = hideRail
  if (turnRail.hidden) {
    return
  }

  // 逐轮生成刻度按钮，并绑定点击跳转与悬浮/聚焦预览
  userEls.forEach((userEl, index) => {
    const mark = state.turnMarks[index]
    const btn = el(`<button class="turn-rail-tick" type="button"><span class="turn-rail-bar"></span></button>`)
    btn.setAttribute('aria-label', `跳转到第 ${mark.turnNumber} 轮：${truncatePreview(getTurnPreview(userEl))}`)
    btn.addEventListener('click', () => jumpToTurnMark(index))
    btn.addEventListener('mouseenter', () => showTurnTip(btn, index))
    btn.addEventListener('mouseleave', hideTurnTip)
    btn.addEventListener('focus', () => showTurnTip(btn, index))
    btn.addEventListener('blur', hideTurnTip)
    turnRail.appendChild(btn)
    mark.btn = btn
  })
  updateActiveTurnMark()
}

// 窗口缩放、侧边栏折叠会改变会话宽高和气泡位置，尺寸变化后重新计算当前轮次
if ('ResizeObserver' in window) {
  new ResizeObserver(() => scheduleActiveTurnMark()).observe(conversation)
}

// 轨道自身滚动时刻度位置会变化，提示气泡无法跟随，直接隐藏
turnRail.addEventListener('scroll', hideTurnTip, { passive: true })

// ---------- 请求封装 ----------
async function request(method, params) {
  try {
    return await client.request(method, params)
  } catch (error) {
    appendError(`${method} 失败：${error.message}`)
    throw error
  }
}

// ---------- 欢迎屏 ----------
function renderWelcome() {
  conversation.innerHTML = `
    <div class="welcome">
      <div class="ascii">╭──────────────────────────────╮
    │  Codex CLI · app-server    │
    ╰──────────────────────────────╯</div>
      <h1>已接管 Codex CLI</h1>
      <p>当前页面通过 <code>codex app-server</code> 协议驱动本机 Codex，提供以下常用能力：</p>
      <ul>
        <li>新建 / 续聊 / 切换历史会话</li>
        <li>实时查看回复、运行中/失败的命令、文件变更、MCP 调用</li>
        <li>命令与补丁的审批弹窗（允许 / 拒绝 / 本会话允许）</li>
        <li>运行中发送消息即追加指令，随时可中断</li>
      </ul>
      <p>当前工作目录：<code>${escapeHtml(state.cwd || '未选择')}</code></p>
      <p>在下方输入任务开始。</p>
    </div>
  `
  refreshTurnRail()
}

// ---------- 工作流步骤条 ----------
// 数据来自 docs/workflow.json：10 个阶段 + 识别关键词(signals) + 结果规则(results)。
// 步骤条贴在标题栏下方常驻；active 阶段由当前会话条目自动识别；点步骤展开动作与结果面板。
const workflowTrackEl = document.querySelector('#workflow-track')
const workflowPanelEl = document.querySelector('#workflow-panel')
const workflowMetaEl = document.querySelector('#workflow-meta')
const pipelineCardEl = document.querySelector('#pipeline-card')
// 步骤折叠面板是 React 孤岛：GlassCard（docs/card 原版组件）负责玻璃背景，三栏内容仍由本文件拼 HTML 传入
const workflowPanelIsland = mountWorkflowPanel(workflowPanelEl)
// 面板高度会随三栏内容、窗口宽度和侧边栏折叠状态变化：尺寸变化后重新计算对话流顶部的让位高度
if ('ResizeObserver' in window && workflowPanelEl) {
  new ResizeObserver(() => syncWorkflowPanelOffset()).observe(workflowPanelEl)
}
const workflowStages = [...(workflow.stages || [])].sort((a, b) => a.order - b.order)
const workflowStageById = new Map(workflowStages.map((stage) => [stage.id, stage]))

// 正则转义：识别关键词是普通字符串，避免其中的 / . * 被当成正则元字符
const escapeWorkflowRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// 同一条消息命中多个阶段关键词时的取舍优先级：越具体的阶段越优先，通用的「编码实现」垫底兜底
const WORKFLOW_SIGNAL_RANK = {
  commit: 9,
  reply: 8,
  verify: 7,
  record: 6,
  specialty: 5,
  alignment: 4,
  baseline: 3,
  intake: 2,
  implement: 1,
}

// 每条识别规则编译成大小写不敏感的正则，并按 rank 降序排列（命中即停，取最具体的那条）
const workflowSignalRules = [...workflowStages]
  .map((stage) => ({
    id: stage.id,
    patterns: (stage.signals || []).map((keyword) => new RegExp(escapeWorkflowRegExp(keyword), 'i')),
  }))
  .sort((a, b) => (WORKFLOW_SIGNAL_RANK[b.id] ?? 0) - (WORKFLOW_SIGNAL_RANK[a.id] ?? 0))

// 用户整条消息就是一句快捷命令（如 commit、记录bug、校验点）：这是最强的阶段意图
const workflowQuickCommands = new Map()
for (const stage of workflowStages) {
  for (const command of stage.quickCommands || []) {
    workflowQuickCommands.set(String(command).trim().toLowerCase(), stage.id)
  }
}

// 去掉 【】「」“” 里引用的内容：讨论样式 / UI 时提到的阶段名（如「边框用【commit】的紫色」）不代表当前阶段
function stripWorkflowQuotes(text) {
  return String(text || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/“[^”]*”/g, ' ')
}

// 每个阶段的结果规则：__fileChange__ / __commit__ 为特殊标记，其余是匹配产物路径或对话文本的正则
const workflowResultRules = new Map(
  workflowStages.map((stage) => [
    stage.id,
    (stage.results || []).map((result) => ({
      label: result.label,
      pattern: result.pattern,
      re: result.pattern?.startsWith('__') ? null : new RegExp(result.pattern, 'i'),
    })),
  ]),
)

let workflowActiveId = null
let workflowActiveHit = ''
let workflowExpandedId = null
// 面板是否处于「跟随 active」模式：默认 true，识别到 active 步骤时自动展开面板；
// 用户手动收起或展开其它步骤后变为 false，固定显示（或不显示）该步骤内容，不再被 active 变化带走
let workflowFollowActive = true
let workflowSig = ''
let workflowPanelSig = ''
// 步骤折叠面板展开时写入对话流的顶部让位高度（px）；面板收起时为 0
let workflowPanelOffset = 0
let workflowTimer = 0

/**
 * 把单条会话条目压成可检索文本：只看用户输入、助手正文、命令、MCP 名称和文件变更路径。
 * 输出、diff、审批之类的噪声文本不参与识别，避免误判阶段。
 */
function workflowItemText(entry) {
  const item = entry?.item
  if (!item) return ''
  const parts = []
  const push = (value) => {
    if (typeof value === 'string' && value) parts.push(value)
  }
  switch (item.type) {
    case 'userMessage':
      // 用户消息里可能拼了角色契约隐藏块，识别阶段关键词前先剥掉，避免契约文案干扰被动识别
      for (const part of item.content || []) if (part?.type === 'text') push(stripRoleContract(part.text))
      break
    case 'agentMessage':
    case 'plan':
      push(entry.text ?? item.text ?? '')
      break
    case 'commandExecution':
      push(item.command)
      break
    case 'mcpToolCall':
      push(item.server)
      push(item.tool)
      break
    case 'fileChange':
      for (const change of item.changes || []) push(change?.path)
      break
  }
  return parts.join('\n')
}

/**
 * 对一组会话条目按时间顺序匹配识别关键词：最后一条命中的阶段即当前 active 阶段。
 * 返回 { id, hit }，hit 为命中的关键词原文，用于面板上的「自动识别依据」。
 */
function detectWorkflowFromEntries(entries) {
  // 证据分级：3 = 用户整条消息就是快捷命令；2 = 用户消息 / 命令行里出现阶段关键词；
  // 1 = 文件变更、MCP 工具名等间接证据。同级取最后出现的，高级别优先。
  let best = null
  let index = 0
  for (const entry of entries) {
    const item = entry?.item
    if (!item) continue
    const currentIndex = index++
    // 助手正文是总结/复述，经常把前面阶段的词（接口对齐、待后端确认…）再提一遍，噪声太大不参与识别；
    // 只认用户消息、命令、工具调用和文件变更这几类「强信号」。
    if (item.type === 'agentMessage' || item.type === 'plan') continue
    const rawText = workflowItemText(entry)
    if (!rawText) continue
    // 用户输入整条就是快捷命令时直接采信，不再看后面的工具/文件证据
    if (item.type === 'userMessage') {
      const quickId = workflowQuickCommands.get(rawText.trim().toLowerCase())
      if (quickId) {
        best = { level: 3, id: quickId, hit: rawText.trim(), index: currentIndex }
        continue
      }
    }
    const haystack = stripWorkflowQuotes(rawText)
    let matched = null
    if (haystack) {
      for (const rule of workflowSignalRules) {
        // commit 只认用户输入和命令行，避免助手正文里提到 commit 就误判为提交阶段
        if (rule.id === 'commit' && item.type !== 'userMessage' && item.type !== 'commandExecution') continue
        const hit = rule.patterns.find((re) => re.test(haystack))
        if (hit) {
          matched = { id: rule.id, hit: haystack.match(hit)?.[0] || '' }
          break
        }
      }
    }
    // 任意文件变更都算进入编码实现阶段（没有命中任何关键词时的兜底）
    if (!matched && item.type === 'fileChange') matched = { id: 'implement', hit: '文件变更' }
    if (!matched) continue
    const level = item.type === 'userMessage' || item.type === 'commandExecution' ? 2 : 1
    if (!best || level > best.level || (level === best.level && currentIndex >= best.index)) {
      best = { level, id: matched.id, hit: matched.hit, index: currentIndex }
    }
  }
  return best ? { id: best.id, hit: best.hit } : null
}

// 工作流证据条目：当前会话条目 + 它派生的子 agent 线程条目。
// 子 agent 的 userMessage 是父线程派发的 prompt（含角色契约），会污染关键词匹配，直接跳过；
// 子 agent 的正文、命令、工具调用、文件变更才是父线程本轮「正在干活」的实时证据。
function workflowEvidenceEntries() {
  const entries = [...state.items.values()]
  for (const session of subagentSessionsOf(state.threadId)) {
    for (const entry of session.items.values()) {
      if (entry?.item?.type === 'userMessage') continue
      entries.push(entry)
    }
  }
  return entries
}

/**
 * 从 skill 注册表的 description 里解析「触发词」：只取「触发词：」之后的引号词，
 * 避免 description 前半段其它带引号的词（如「爬梯子」）误算成触发词。
 * @param {string} description SKILL.md frontmatter 的 description 原文
 * @returns {string[]} 触发词列表；没有触发词段落时返回空数组
 */
function parseSkillTriggerWords(description) {
  const text = String(description || '')
  const idx = text.search(/触发词[:：]/)
  if (idx === -1) return []
  const tail = text.slice(idx)
  const words = []
  // 兼容中英文引号（"“”「」『』），逐个取出被引号包裹的词
  const re = /[""“”「」『』]([^""“”「」『』]{1,40})[""“”「」『』]/g
  let match
  while ((match = re.exec(tail))) {
    const word = match[1].trim()
    if (word) words.push(word)
  }
  return words
}

/**
 * 计算某个阶段里哪些 skill 被本轮会话「命中」：用 skill id、name 和触发词去匹配对话证据，
 * 只认用户消息/命令/工具调用/文件变更（不含助手正文，避免总结里复述 skill 名造成误判）。
 * @param {object} stage workflow.json 中的阶段对象
 * @param {string[]} [skillIds] 覆盖阶段自带的 skill 列表（角色自有阶段用它当前绑定的 skill）
 * @returns {Set<string>} 命中的 skill id 集合；没命中时为空集合
 */
function workflowSkillHits(stage, skillIds = stage?.skills || []) {
  const hits = new Set()
  if (!skillIds.length) return hits
  // 每个 skill 的匹配词：id、name 和触发词，统一小写做包含匹配
  const registry = skillRegistryById()
  const matchers = skillIds.map((id) => {
    const skill = registry.get(id)
    const words = [id, skill?.name, ...parseSkillTriggerWords(skill?.description)]
      .filter(Boolean)
      .map((word) => String(word).toLowerCase())
    return { id, words: [...new Set(words)] }
  })
  // 汇总对话证据文本：与阶段识别保持同一口径，跳过助手正文和 plan
  let haystack = ''
  for (const entry of workflowEvidenceEntries()) {
    const item = entry?.item
    if (!item || item.type === 'agentMessage' || item.type === 'plan') continue
    const text = workflowItemText(entry)
    if (text) haystack += `\n${text.toLowerCase()}`
  }
  if (!haystack) return hits
  // 逐个 skill 判断是否有任一匹配词出现在证据文本里
  for (const { id, words } of matchers) {
    if (words.some((word) => haystack.includes(word))) hits.add(id)
  }
  return hits
}

// 最新一轮对话：最后一条用户消息及其之后的所有条目（含本轮的工具调用、文件变更、助手回复）
function latestTurnEntries() {
  const entries = [...state.items.values()]
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.item?.type === 'userMessage') return entries.slice(i)
  }
  return entries
}

// 汇总当前会话证据（含子 agent 的实时进度，供面板「动作 / 结果」勾选）：纯文本、被改动的文件路径、是否有文件变更、是否执行过 git commit
function collectWorkflowEvidence() {
  const texts = []
  const files = []
  let hasFileChange = false
  let hasCommit = false
  for (const entry of workflowEvidenceEntries()) {
    const item = entry?.item
    if (!item) continue
    const text = workflowItemText(entry)
    if (text) texts.push(text)
    if (item.type === 'commandExecution' && /git\s+commit\b/i.test(item.command || '')) hasCommit = true
    if (item.type === 'fileChange') {
      hasFileChange = true
      for (const change of item.changes || []) if (change?.path) files.push(change.path)
    }
  }
  return { text: texts.join('\n'), files, hasFileChange, hasCommit }
}

// 阶段的结果列表：把 workflow.json 的结果规则落到当前会话的实际产物上——
// 能定位到本次会话改动文件的，直接列出真实文件路径（点击用 VS Code 打开）；
// 匹配不到文件时才回退成规则里写的预期产物名（只读展示，不能点）
function workflowPanelResults(stage, evidence) {
  const rows = []
  const files = [...new Set(evidence.files)]
  for (const rule of workflowResultRules.get(stage.id) || []) {
    if (rule.pattern === '__fileChange__') {
      // 「代码改动」只给一行汇总，详情交给右侧「本次文件变更」栏，避免两处重复列同一批文件
      if (files.length) rows.push({ label: `代码改动 · ${files.length} 个文件`, path: '', found: true, action: 'changes' })
      else rows.push({ label: rule.label, path: '', found: false })
      continue
    }
    if (rule.pattern === '__commit__') {
      rows.push({ label: rule.label, path: '', found: evidence.hasCommit })
      continue
    }
    const matched = files.filter((file) => rule.re.test(file))
    if (matched.length) {
      for (const file of matched) rows.push({ label: file, path: file, found: true })
      continue
    }
    // 没有对应改动文件时，文本里提到过也只算「已出现」，不能点击
    rows.push({ label: rule.label, path: '', found: rule.re.test(evidence.text) })
  }
  return rows
}

// 动作是否完成：已经走过的阶段整段算完成；当前阶段按动作关键词是否在对话里出现过粗略判断
function workflowActionDone(stage, action, activeOrder, evidence) {
  if (stage.order < activeOrder) return true
  if (stage.order > activeOrder) return false
  const tokens = action.match(/[\u4e00-\u9fa5]{2,}|[a-zA-Z][a-zA-Z0-9_./-]{2,}/g) || []
  return tokens.some((token) => evidence.text.includes(token))
}

// 把一段文字填入现有输入框并触发自动高度调整，用户接着按 Shift+Enter 发送
function fillWorkflowPrompt(text) {
  if (!text) return
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.focus()
}

// 展开右侧「本次文件变更」栏（结果里的「代码改动」汇总行、以及 VS Code 打开失败时的回退都用它）
function openWorkflowChanges() {
  if (!state.sidebarCollapsed.changes) return
  state.sidebarCollapsed.changes = false
  persistSidebarCollapsed()
  applySidebarCollapsed()
  scheduleGitRefresh(0)
}

// 点击结果文件：展开右侧「文件变更」栏并定位到对应文件的 diff 行
function revealWorkflowFile(path) {
  if (!path) return
  openWorkflowChanges()
  state.expandedChanges.add(path)
  renderFileChanges()
  const row = changesList.querySelector(`[data-change-path="${CSS.escape(path)}"]`)
  if (row) row.scrollIntoView({ block: 'nearest' })
}

// 用本机 VS Code 打开会话里的文件；打不开（没装 code 命令等）时退回展开右侧「文件变更」栏定位该文件
async function openWorkflowFileInVsCode(path, line = null, column = null) {
  if (!path) return
  try {
    await client.openInEditor(toAbsolutePath(path), line, column)
  } catch (error) {
    console.warn('[codex] VS Code 打开失败，退回文件变更栏：', error)
    revealWorkflowFile(path)
  }
}

// 解析对话流 markdown 里的本地文件链接：支持绝对路径、相对路径、file:// 以及 :行:列 / #L行 后缀；
// 普通网页链接返回 null，交给浏览器按原逻辑处理
function parseLocalFileLink(href) {
  if (!href || typeof href !== 'string') return null
  let raw = href.trim()
  if (!raw || raw.startsWith('#')) return null
  if (raw.startsWith('file://')) {
    try {
      raw = decodeURIComponent(new URL(raw).pathname)
    } catch {
      return null
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    // http(s) / mailto / 其它协议不是本机文件
    return null
  }

  // 去掉行号后缀：path:181、path:181:24 或 path#L181
  let line = null
  let column = null
  const hashLine = /^(.*?)#L(\d+)(?:C(\d+))?$/i.exec(raw)
  if (hashLine) {
    raw = hashLine[1]
    line = Number(hashLine[2])
    column = hashLine[3] ? Number(hashLine[3]) : null
  } else {
    const colonLine = /^(.*?):(\d+)(?::(\d+))?$/.exec(raw)
    if (colonLine) {
      raw = colonLine[1]
      line = Number(colonLine[2])
      column = colonLine[3] ? Number(colonLine[3]) : null
    }
  }
  try {
    raw = decodeURIComponent(raw)
  } catch {}

  const isAbsolutePath = raw.startsWith('/') && !raw.startsWith('//')
  const basename = raw.split('/').pop() || ''
  const hasFileExt = /\.[A-Za-z0-9]{1,12}$/.test(basename)
  // 绝对路径只认常见本机根目录或有扩展名的文件，避免把 /foo/bar 这类站内路径误判为文件
  const isKnownAbsoluteRoot = /^\/(Users|home|private|tmp|var|etc|opt|Volumes|Applications|Library)\//.test(raw)
  const isRelativePath =
    !isAbsolutePath && (raw.startsWith('./') || raw.startsWith('../') || raw.includes('/') || hasFileExt)
  if (!isRelativePath && !((isKnownAbsoluteRoot || hasFileExt) && isAbsolutePath)) return null
  return { path: raw, line, column }
}

// 对话流 markdown 里的本地文件链接：点击后直接用本机 VS Code 打开（带行号时定位到对应行），
// 拦截默认的 target=_blank 跳转，避免落到 localhost 的 404 页面
document.addEventListener('click', (e) => {
  const link = e.target instanceof Element ? e.target.closest('a[href]') : null
  if (!link || !link.closest('.markdown')) return
  const target = parseLocalFileLink(link.getAttribute('href'))
  if (!target) return
  e.preventDefault()
  e.stopPropagation()
  openWorkflowFileInVsCode(target.path, target.line, target.column)
})

// 步骤条每段 label 前的 SVG icon：统一 currentColor 描边，颜色跟着步骤状态走
const WORKFLOW_ICON_ATTRS = 'fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"'
const WORKFLOW_ICONS = {
  pm: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><circle cx="8" cy="4.4" r="2.2"/><path d="M3.6 13.4c0-2.4 2-4.1 4.4-4.1s4.4 1.7 4.4 4.1"/></svg>`,
  intake: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M4 2.5h5.3l3.2 3.2v7.8H4z"/><path d="M9.3 2.5v3.2h3.2"/></svg>`,
  baseline: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M8 2.5 13 5 8 7.5 3 5z"/><path d="M3.5 8 8 10.3 12.5 8"/><path d="M3.5 10.8 8 13.1l4.5-2.3"/></svg>`,
  alignment: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M6.5 9.5 9.5 6.5"/><path d="M7.2 5.3 8.6 3.9a2.4 2.4 0 0 1 3.4 3.4l-1.4 1.4"/><path d="M8.8 10.7l-1.4 1.4a2.4 2.4 0 0 1-3.4-3.4l1.4-1.4"/></svg>`,
  implement: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M5.5 4.5 2 8l3.5 3.5"/><path d="M10.5 4.5 14 8l-3.5 3.5"/><path d="M9 3.5 7 12.5"/></svg>`,
  specialty: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M8 2.2l1.7 3.6 3.9.5-2.9 2.7.7 3.9L8 11l-3.4 1.9.7-3.9L2.4 6.3l3.9-.5z"/></svg>`,
  record: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><rect x="5" y="5.5" width="6" height="8" rx="3"/><path d="M8 2.5v3M3 6.5l1.9 1.5M13 6.5l-1.9 1.5M3.2 12.4l2.1-1.5M12.8 12.4l-2.1-1.5"/></svg>`,
  verify: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><rect x="2.5" y="2.5" width="11" height="11" rx="1.6"/><path d="M5 8.2l2 2 4-4.2"/></svg>`,
  reply: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M2.5 3.5h11V11h-6L4.5 13.5V11h-2z"/><path d="M5 6.2h6M5 8.4h4"/></svg>`,
  commit: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><circle cx="8" cy="8" r="2.4"/><path d="M2 8h3.6M10.4 8H14"/></svg>`,
  ui: `<svg viewBox="0 0 16 16" ${WORKFLOW_ICON_ATTRS}><path d="M8 2.5c3 0 5.5 2.2 5.5 5 0 1.9-1.6 3-3.2 3h-1c-.9 0-1.5.8-1.2 1.6.3.9-.3 1.9-1.4 1.9-2.6 0-4.7-2.6-4.7-5.7 0-3.3 2.7-5.8 6-5.8z"/><circle cx="5.6" cy="6.2" r=".8"/><circle cx="8.2" cy="5.2" r=".8"/><circle cx="10.6" cy="6.8" r=".8"/></svg>`,
}

// ---------- 角色流水线：会话级七角色 + 审批模式用户指派 ----------
// 每个会话包含七名员工：项目经理 → 产品经理 → 文档对接员工 → UI设计师 → 开发程序员 → 测试员工 → 微信引流运营。
// 审批模式由用户在卡片里自行指派执行人员，执行者完成后由用户审批并可选择下一执行人员或完成；
// 快速模式仍由项目经理判断指派并自动流转，旧会话历史待审批状态单独兼容；
// 项目经理不输出交接单，只输出「## 指派结论」。
const ROLE_ORDER = ['pm', 'req', 'doc', 'uidesign', 'dev', 'qa', 'growth']
const roleById = new Map((rolesConfig.roles || []).map((role) => [role.id, role]))
const roleList = ROLE_ORDER.map((id) => roleById.get(id)).filter(Boolean)
// 审批模式面向用户指派六名执行员工；项目经理只在快速模式负责指派，不作为审批模式的执行选项
const USER_ASSIGNABLE_ROLE_IDS = ROLE_ORDER.filter((id) => id !== 'pm')
// 人员启用状态：被禁用的角色不出现在项目经理的可指派名单里，默认全部启用
function isRoleEnabled(roleId) {
  return !state.disabledRoleIds.includes(roleId)
}
// 项目经理当前可调用的角色（保持 ROLE_ORDER 顺序，供契约 / 指派卡片 / 解析共用）
function enabledRoleList() {
  return roleList.filter((role) => isRoleEnabled(role.id))
}
// 审批模式下可选的执行员工 id（排除项目经理，再按启用状态过滤）
function enabledUserAssignableRoleIds() {
  return USER_ASSIGNABLE_ROLE_IDS.filter((id) => isRoleEnabled(id))
}
// 不归属任何角色的辅助快捷命令（commit / 回复测试等，role 为 aux 的阶段）：
// 整句命中时跳过角色契约与流水线状态，避免 commit 被当成某个角色的工作提交
const AUX_QUICK_COMMANDS = new Set(
  workflowStages
    .filter((stage) => stage.role === 'aux')
    .flatMap((stage) => stage.quickCommands || [])
    .map((command) => String(command).trim().toLowerCase()),
)

// 辅助快捷命令判定：整句命中，或带编号 / 参数的写法（如「commit bug 8921」「git commit」）
function isAuxQuickCommand(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  if (AUX_QUICK_COMMANDS.has(raw.toLowerCase())) return true
  return /^(git\s+)?commit\b/i.test(raw) || /^提交代码\b/.test(raw)
}
// 每个角色在步骤条上的图标：项目经理单独一套，其余角色复用其首个阶段的图标
const ROLE_STAGE_ICON = { pm: 'pm', req: 'intake', doc: 'baseline', uidesign: 'ui', dev: 'implement', qa: 'verify', growth: 'reply' }
const ROLE_STATUS_LABEL = {
  pending: '未开始',
  working: '进行中',
  awaiting_start: '待开始',
  waiting_review: '待审批',
  approved: '已通过',
  failed: '失败',
  blocked: '阻塞',
  terminated: '已终止',
}
const PIPELINE_STATUS_LABEL = {
  idle: '未开始',
  working: '进行中',
  awaiting_start: '待开始',
  waiting_review: '待审批',
  awaiting_finish: '待完成',
  blocked: '阻塞',
  done: '已完成',
  failed: '失败',
  terminated: '已终止',
}
// 快速模式不展示普通审批状态，只保留运行中与失败；其余阶段按“无状态”处理
const FAST_ROLE_STATUS_LABEL = {
  working: '运行中',
  failed: '失败',
}
// 本轮开始后到结束或失败停止前，流程控制开关必须锁定
const PIPELINE_MODE_LOCKED_STATUSES = new Set([
  'working',
  'waiting_review',
  'awaiting_start',
  'awaiting_finish',
  'blocked',
])
// 流程模式三选一：审批模式由用户自行指派执行人员，快速模式由项目经理自动指派，极速模式直接与 AI 对话
const PIPELINE_MODE_OPTIONS = [
  {
    value: 'approval',
    label: '审批模式',
    description: '由用户自行指派执行人员；执行者完成后由用户审批，可选择下一名执行人员或点击【完成】结束本轮；工具级审批按原规则执行',
  },
  {
    value: 'fast',
    label: '快速模式',
    description: '先由项目经理自动指派员工，后续由项目经理自动决定下一角色并连续流转；步骤条会随当前执行者切换 active「运行中」状态，其余角色不显示审批状态；保留工具级审批',
  },
  {
    value: 'turbo',
    label: '极速模式',
    description: '不经过角色流程，消息直接交给 AI 对话；步骤条不标记任何角色为进行中 / 已通过 / 失败，也不切换到其他员工',
  },
]
// 切换原则：整组模式在本轮运行中锁定，结束后改选只影响下一轮，避免中途切换改变当前轮流程
const PIPELINE_MODE_SWITCH_RULE =
  '本轮运行中不可切换；本轮结束或失败停止后可重新选择，新模式从下一轮开始生效。'
const PIPELINE_MODES = PIPELINE_MODE_OPTIONS.map((option) => option.value)
// 状态在内存与落盘里一律用英文键（pending / working / …）；旧数据可能误把中文标签存了进去，按标签反查回键
const ROLE_STATUS_BY_LABEL = new Map(Object.entries(ROLE_STATUS_LABEL).map(([key, label]) => [label, key]))
const PIPELINE_STATUS_BY_LABEL = new Map(
  Object.entries(PIPELINE_STATUS_LABEL).map(([key, label]) => [label, key]),
)
function normalizeRoleStatus(value) {
  if (ROLE_STATUS_LABEL[value]) return value
  return ROLE_STATUS_BY_LABEL.get(value) || 'pending'
}
function normalizePipelineStatus(value) {
  if (PIPELINE_STATUS_LABEL[value]) return value
  return PIPELINE_STATUS_BY_LABEL.get(value) || 'idle'
}

/**
 * 判断当前流水线是否处于不可切换流程模式的运行阶段。
 * 已完成或失败停止后允许在下一轮开始前重新选择模式。
 *
 * @param {object|null} pipeline 当前会话的流水线对象
 * @returns {boolean} true 表示当前模式不可切换（审批模式 / 快速模式 / 极速模式统一生效）
 */
function isPipelineModeLocked(pipeline) {
  if (pipeline && pipeline.cycle > 0 && PIPELINE_MODE_LOCKED_STATUSES.has(pipeline.status)) return true
  // 极速模式不建角色流水线，没有流水线状态可用：只看当前会话的 AI 回复是否在途
  const isCurrentSession = !pipeline || pipeline === currentPipeline()
  const mode = pipeline ? pipeline.mode : state.pipelineModeDraft
  return isCurrentSession && state.turnActive && mode === 'turbo'
}

/**
 * 把流程模式归一为三选一的合法值。
 * 旧数据没有 mode 字段时按 fastMode=true → 快速模式，其余 → 审批模式 兼容映射。
 *
 * @param {string} mode 流程模式取值（approval / fast / turbo）
 * @param {boolean} [fastMode] 历史字段：快速模式开关
 * @returns {'approval'|'fast'|'turbo'} 规范化后的模式
 */
function normalizePipelineMode(mode, fastMode) {
  if (PIPELINE_MODES.includes(mode)) return mode
  return fastMode === true ? 'fast' : 'approval'
}

/**
 * 由模式派生旧的 auto / fastMode 布尔字段，保持既有判断与落盘数据兼容。
 *
 * @param {string} mode 规范化后的流程模式
 * @returns {{mode: string, auto: boolean, fastMode: boolean}} 模式与兼容字段
 */
function pipelineModeFlags(mode) {
  const normalized = normalizePipelineMode(mode)
  return { mode: normalized, auto: normalized === 'approval', fastMode: normalized === 'fast' }
}
const INTAKE_KIND_LABEL = { zentao: '禅道链接', text: '手动文本', file: '本地文档' }
// 角色契约是拼在模型输入最前面的隐藏块：用固定起止标记包裹，界面展示时剥掉
const ROLE_CONTRACT_START = '⟦ROLE-CONTRACT'
const ROLE_CONTRACT_END = '⟦/ROLE-CONTRACT⟧'
let pipelineCardHtmlCache = ''
// 对话流只读指派留痕按 cycle + turnId 去重，切会话或重建对话流时清空后从持久化流水线恢复
let renderedPipelineTraceKeys = new Set()
// 失败留痕卡片的临时交互态：哪个失败卡片展开了手动选人（key）、选了谁（roleId）、哪个正在重试（key）
// 只影响当前页面，不落盘；切会话 / 重建对话流时由 resetTraceUi 清空
const traceUi = { pickerKey: '', selectedRoleId: '', retryingKey: '' }
// 打开会话重建对话流期间禁止增量插入留痕，避免历史消息尚未渲染完就落到错误位置
let threadRendering = false
// 本页启动过的「非角色回合」turnId（commit / 回复测试等辅助指令），turn/completed 时用来排除
const auxTurnIds = new Set()

// 全部角色的初始状态：都未开始、没有提交记录
function freshRoleStates() {
  const roles = {}
  for (const id of ROLE_ORDER) roles[id] = { status: 'pending', runs: [] }
  return roles
}

function freshPipeline() {
  const flags = pipelineModeFlags(state.pipelineModeDraft)
  return {
    cycle: 0,
    ...flags,
    status: 'idle',
    currentRole: null,
    // 当前角色在途回合的 turnId：turn/completed 的 items 可能只是摘要，靠它判断这一轮是不是角色提交
    activeTurnId: null,
    intake: null,
    pmApprovalLegacy: false,
    awaitingUserAssign: false,
    // 本轮任务汇报 md 全文与落盘绝对路径：所有角色汇报汇总成一份，指派角色时自动带进 prompt 读取
    reportMd: '',
    reportPath: '',
    roles: freshRoleStates(),
    cycles: [],
    updatedAt: Date.now(),
  }
}

// 服务端读回的流水线做字段兜底，避免旧数据缺字段时渲染出 undefined
function normalizePipeline(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  // 旧会话没有 mode / fastMode 字段：沿用旧默认值开启快速模式
  const rawFastMode = typeof raw.fastMode === 'boolean' ? raw.fastMode : true
  const flags = pipelineModeFlags(normalizePipelineMode(raw.mode, rawFastMode))
  const roles = freshRoleStates()
  for (const id of ROLE_ORDER) {
    const roleState = raw.roles?.[id]
    if (!roleState || typeof roleState !== 'object') continue
    roles[id] = {
      status: normalizeRoleStatus(roleState.status),
      runs: Array.isArray(roleState.runs)
        ? roleState.runs.filter((run) => run && typeof run === 'object').slice(-50)
        : [],
    }
  }
  const cycle = Number.isFinite(Number(raw.cycle)) ? Number(raw.cycle) : 0
  // 极速模式不经过角色流程：旧版本实现曾在 cycle=0 的极速会话里写入项目经理状态，读回时一律清掉
  const turboIdle = flags.mode === 'turbo' && cycle === 0
  const status = turboIdle ? 'idle' : normalizePipelineStatus(raw.status)
  const currentRole = turboIdle ? null : roleById.has(raw.currentRole) ? raw.currentRole : null
  if (turboIdle) Object.assign(roles, freshRoleStates())
  const latestPmRun = roles.pm?.runs?.[roles.pm.runs.length - 1]
  // 本规则上线前已落盘的首次指派待审批会话必须保留旧卡片；标记写入流水线后，补充重答期间刷新也不会误自动流转
  const legacyWaitingReview = Boolean(
    status === 'waiting_review' &&
      currentRole === 'pm' &&
      latestPmRun?.assignment &&
      latestPmRun.decision !== 'auto' &&
      !latestPmRun.assignment.confirmedAt,
  )
  const pmApprovalLegacy = Boolean(raw.pmApprovalLegacy || legacyWaitingReview)
  if (pmApprovalLegacy && latestPmRun?.assignment) {
    latestPmRun.assignment.legacyApprovalCompat = true
  }
  return {
    cycle,
    ...flags,
    status,
    currentRole,
    activeTurnId: typeof raw.activeTurnId === 'string' && raw.activeTurnId ? raw.activeTurnId : null,
    intake: raw.intake && typeof raw.intake === 'object' ? raw.intake : null,
    pmApprovalLegacy,
    awaitingUserAssign: Boolean(raw.awaitingUserAssign && status === 'waiting_review'),
    reportMd: typeof raw.reportMd === 'string' ? raw.reportMd : '',
    reportPath: typeof raw.reportPath === 'string' ? raw.reportPath : '',
    roles,
    cycles: Array.isArray(raw.cycles) ? raw.cycles.slice(-20) : [],
    updatedAt: Number(raw.updatedAt) || Date.now(),
  }
}

// 当前会话的流水线；没有 threadId（新建会话尚未发送）时返回 null
function currentPipeline() {
  return state.threadId ? state.pipelineByThread.get(state.threadId) || null : null
}

// 每个会话都有一份流水线对象：首次打开时建一份 idle 的，后续发送需求才会进入 working
function ensurePipeline(threadId) {
  if (!threadId) return null
  let pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline) {
    pipeline = freshPipeline()
    state.pipelineByThread.set(threadId, pipeline)
  }
  return pipeline
}

// 落盘当前会话的流水线：本地 Map 立即生效，同时交给本地服务共享存储，跨窗口 / PWA 一致
function persistPipeline(threadId = state.threadId) {
  if (!threadId) return
  const pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline) return
  pipeline.updatedAt = Date.now()
  // 流水线一有变化就顺手重算任务汇报 md：只有内容真的变了才会写盘，避免频繁发请求
  syncTaskReport(threadId, pipeline)
  client.savePipeline(threadId, pipeline)
}

/**
 * 把本轮需求里项目经理的指派记录与各角色汇报汇总成一份 markdown。
 * 同一轮需求只有一份汇报 md：角色完成 / 项目经理指派后整份重写，指派角色时由系统自动带进 prompt 读取。
 *
 * @param {object} pipeline 当前会话流水线
 * @param {string} [threadId] 会话 id
 * @returns {string} markdown 全文；流水线还没开始或没有可汇报内容时返回空串
 */
function buildTaskReportMarkdown(pipeline, threadId = state.threadId) {
  if (!pipeline || pipeline.cycle <= 0) return ''
  // 格式化时间：固定本地时区 YYYY-MM-DD HH:mm:ss，便于跨角色对照交接时间
  const pad = (value) => String(value).padStart(2, '0')
  const fmt = (ms) => {
    if (!ms) return ''
    const date = new Date(ms)
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  }
  const lines = [`# 任务汇报（第 ${pipeline.cycle} 轮需求）`, '']
  lines.push(`- 会话：${threadId || ''}`)
  if (pipeline.intake) {
    const intake = pipeline.intake
    const source = intake.resolvedPath || intake.source || ''
    lines.push(`- 需求来源：${INTAKE_KIND_LABEL[intake.kind] || intake.kind || '手动文本'}${source ? `（${source}）` : ''}`)
  }
  // 更新时间取最近一次角色提交时间而不是当前时间：内容不变时 md 保持稳定，不会每次落盘都重写
  const lastRunAt = Math.max(
    0,
    ...ROLE_ORDER.flatMap((id) => (pipeline.roles?.[id]?.runs || []).map((run) => Number(run?.at) || 0)),
  )
  lines.push(`- 更新时间：${fmt(lastRunAt) || '—'}`)
  lines.push('')
  // 项目经理指派记录：按时间顺序列出每次指派对象、理由与失败原因
  const pmRuns = (pipeline.roles?.pm?.runs || []).filter((run) => run?.assignment)
  if (pmRuns.length) {
    lines.push('## 项目经理指派记录', '')
    pmRuns.forEach((run, index) => {
      const assignment = run.assignment
      const target = assignment.finalRoleId || assignment.recommendedRoleId
      lines.push(`### 第 ${index + 1} 次 · ${fmt(run.at) || '—'}`)
      if (assignment.completed) lines.push('- 结论：本轮需求已完成（可以发布）')
      else if (target) lines.push(`- 指派给：${roleById.get(target)?.name || target}`)
      else lines.push(`- 指派失败：${assignment.failureCode || '未解析到有效指派'}`)
      if (assignment.reason) lines.push(`- 理由：${assignment.reason}`)
      lines.push('')
    })
  }
  // 各角色汇报：每个角色按提交顺序列出交接单字段，作为项目经理与下游角色共享的进度底稿
  for (const roleId of ROLE_ORDER) {
    if (roleId === 'pm') continue
    const runs = (pipeline.roles?.[roleId]?.runs || []).filter((run) => run && (run.handoff?.found || run.turnId))
    if (!runs.length) continue
    lines.push(`## ${roleById.get(roleId)?.name || roleId}`, '')
    runs.forEach((run, index) => {
      const handoff = run.handoff
      lines.push(`### 第 ${index + 1} 次汇报 · ${fmt(run.at) || '—'}`)
      if (handoff?.found) {
        if (handoff.kind) lines.push(`- 类型：${handoff.kind === 'question' ? '纯提问' : '需求'}`)
        if (handoff.artifacts?.length) lines.push(`- 本轮产物：${handoff.artifacts.join('、')}`)
        if (handoff.unresolved) lines.push(`- 未解决 / 待确认：${handoff.unresolved}`)
        if (handoff.hints) lines.push(`- 给下一角色的提示：${handoff.hints}`)
      } else {
        lines.push('- 交接单：未解析到「## 交接单」段落')
      }
      lines.push('')
    })
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * 同步任务汇报 md：内容变化时整份交给本地服务落盘，并把服务端返回的绝对路径写回流水线。
 * 只有 markdown 真的变了才发请求，persistPipeline 高频调用也不会刷盘。
 *
 * @param {string} threadId 会话 id
 * @param {object} pipeline 当前会话流水线
 */
function syncTaskReport(threadId, pipeline) {
  if (!threadId || !pipeline || pipeline.cycle <= 0) return
  const markdown = buildTaskReportMarkdown(pipeline, threadId)
  if (!markdown || markdown === pipeline.reportMd) return
  pipeline.reportMd = markdown
  client
    .saveTaskReport(threadId, pipeline.cycle, markdown)
    .then((result) => {
      if (!result?.path || pipeline.reportPath === result.path) return
      pipeline.reportPath = result.path
      client.savePipeline(threadId, pipeline)
    })
    .catch(() => {})
}

// 记下「当前角色的在途回合 id」：turn/start 拿到 turnId 后调用。
// turn/completed 通知的 items 可能只是摘要（itemsView=summary，不含用户消息），
// 不能靠 items 里有没有角色契约来判断是不是角色回合，必须以这个 turnId 为准。
function recordActivePipelineTurn(turnId) {
  const pipeline = currentPipeline()
  if (!pipeline || !turnId) return
  pipeline.activeTurnId = turnId
  persistPipeline()
}

// 启动时从服务端拉回全部会话流水线：合并进内存 Map，并刷新当前界面
function applyPipelinesFromServer(pipelines) {
  if (!pipelines || typeof pipelines !== 'object' || Array.isArray(pipelines)) return
  for (const [threadId, raw] of Object.entries(pipelines)) {
    const pipeline = normalizePipeline(raw)
    if (pipeline) {
      state.pipelineByThread.set(threadId, pipeline)
      // 旧数据首次识别出兼容态时立即落盘，保证只浏览历史或刷新页面也不会丢失旧审批语义
      if (pipeline.pmApprovalLegacy && !raw?.pmApprovalLegacy) persistPipeline(threadId)
    }
  }
  if (state.threadId) {
    ensurePipeline(state.threadId)
    refreshPipelineUi()
  }
  renderRecentList()
}

// 其它窗口保存了某个会话的流水线：本窗口同步并刷新当前界面
function applyPipelineFromServer(threadId, raw) {
  if (!threadId) return
  if (!raw) {
    state.pipelineByThread.delete(threadId)
    if (threadId === state.threadId) {
      ensurePipeline(threadId)
      refreshPipelineUi()
    }
    return
  }
  const pipeline = normalizePipeline(raw)
  if (!pipeline) return
  const existing = state.pipelineByThread.get(threadId)
  // 本轮运行中若另一窗口试图改写模式，以本窗口已锁定的模式为准，避免跨窗口绕过锁定
  if (existing && isPipelineModeLocked(existing) && isPipelineModeLocked(pipeline)) {
    Object.assign(pipeline, pipelineModeFlags(existing.mode))
  }
  if (existing && JSON.stringify(existing) === JSON.stringify(pipeline)) return
  state.pipelineByThread.set(threadId, pipeline)
  if (pipeline.pmApprovalLegacy && !raw.pmApprovalLegacy) persistPipeline(threadId)
  if (threadId === state.threadId) refreshPipelineUi()
  renderRecentList()
}

// 角色在步骤条 / 面板上的状态文案：待开始只出现在「通过后等手动开始」的那一刻
function pipelineRoleStatus(pipeline, roleId) {
  const status = pipeline?.roles?.[roleId]?.status || 'pending'
  if (pipeline?.status === 'awaiting_start' && pipeline.currentRole === roleId) return 'awaiting_start'
  return status
}

/** 判断流水线是否运行在快速模式 */
function isFastModePipeline(pipeline) {
  return pipeline?.fastMode === true
}

/**
 * 计算角色在步骤条上的展示状态。
 * 快速模式仅保留运行中、失败两种可见状态，其余阶段统一收敛为无状态的 pending。
 */
function pipelineRoleDisplayStatus(pipeline, roleId) {
  const status = pipelineRoleStatus(pipeline, roleId)
  if (!isFastModePipeline(pipeline)) return status
  // 仅旧会话兼容的首次指派待审批保留项目经理待审批状态，新流程不再进入该状态
  if (roleId === 'pm' && status === 'waiting_review') return status
  return status === 'working' || status === 'failed' ? status : 'pending'
}

/** 计算角色状态文案；快速模式下非运行中/失败角色返回空串，表示无状态 */
function pipelineRoleDisplayLabel(pipeline, roleId) {
  const status = pipelineRoleStatus(pipeline, roleId)
  if (isFastModePipeline(pipeline)) {
    if (roleId === 'pm' && status === 'waiting_review') return ROLE_STATUS_LABEL.waiting_review
    return FAST_ROLE_STATUS_LABEL[status] || ''
  }
  return ROLE_STATUS_LABEL[status] || '未开始'
}

// 右侧最近记录的角色徽标：如「开发 · 待审批」；流水线还没开始时返回 null，回落到被动识别的阶段
function pipelineThreadBadge(threadId) {
  const pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline || pipeline.cycle <= 0 || pipeline.status === 'idle') return null
  if (pipeline.status === 'done') return { text: '需求已完成', title: `第 ${pipeline.cycle} 轮需求已完成` }
  // 项目经理已判定可发布，等用户点【完成】关闭卡片：最近记录提前提示待确认完成
  if (pipeline.status === 'awaiting_finish') {
    return { text: '待确认完成', title: `第 ${pipeline.cycle} 轮需求待确认完成` }
  }
  if (pipeline.status === 'terminated') return { text: '需求已终止', title: `第 ${pipeline.cycle} 轮需求已终止` }
  if (pipeline.awaitingUserAssign) {
    return { text: '待指派', title: `第 ${pipeline.cycle} 轮需求待用户指派` }
  }
  const role = roleById.get(pipeline.currentRole)
  if (!role) return null
  const status = pipelineRoleStatus(pipeline, pipeline.currentRole)
  const label = isFastModePipeline(pipeline)
    ? pipeline.currentRole === 'pm' && status === 'waiting_review'
      ? ROLE_STATUS_LABEL.waiting_review
      : FAST_ROLE_STATUS_LABEL[status] || ''
    : ROLE_STATUS_LABEL[status] || PIPELINE_STATUS_LABEL[pipeline.status] || ''
  return {
    text: label ? `${role.short || role.name} · ${label}` : role.short || role.name,
    title: `${role.name}${label ? ` · ${label}` : ''}（第 ${pipeline.cycle} 轮需求）`,
  }
}

function stageRoleId(stageId) {
  const role = workflowStageById.get(stageId)?.role
  return roleById.has(role) ? role : null
}

// 当前活跃角色：流水线已启动时以状态机为准，否则按被动识别的阶段反查所属角色。
// 极速模式不经过角色流程，不标任何角色为活跃，也不回落到被动阶段识别。
function activeRoleId() {
  const pipeline = currentPipeline()
  if (pipeline && pipeline.mode === 'turbo' && pipeline.cycle === 0) return null
  if (pipeline && pipeline.cycle > 0 && pipeline.status !== 'idle') return pipeline.currentRole || null
  return stageRoleId(workflowActiveId)
}

// 角色对应的展开阶段：该角色有多个阶段时优先用当前被动识别到的那个
function stageForRole(roleId) {
  const role = roleById.get(roleId)
  if (!role) return null
  if (stageRoleId(workflowActiveId) === roleId) return workflowActiveId
  return role.stages?.[0] || null
}

function nextRoleAfter(roleId) {
  const index = ROLE_ORDER.indexOf(roleId)
  return index >= 0 ? ROLE_ORDER[index + 1] || null : null
}

/**
 * 计算步骤条展示所需的角色状态和当前会话流水线。
 *
 * 已启动轮次时以流水线状态机为准；没有轮次或尚未开始时按对话内容被动识别角色状态。
 * 无论流水线是否已有轮次，都把真实流水线返回给渲染层，避免模式 radio 错读新会话草稿值，
 * 导致点击模式后状态已落盘但界面仍显示旧模式。
 *
 * @returns {{states: Record<string, string>, pipeline: object|null}} 角色展示状态与当前会话流水线
 */
function workflowRoleStatesForRender() {
  const pipeline = currentPipeline()
  const states = {}
  // 极速模式不经过角色流程：所有角色一律无状态，也不走被动阶段识别
  if (pipeline && pipeline.mode === 'turbo' && pipeline.cycle === 0) {
    for (const role of roleList) states[role.id] = 'pending'
    return { states, pipeline }
  }
  const hasPipelineState = Boolean(pipeline && pipeline.cycle > 0 && pipeline.status !== 'idle')
  if (hasPipelineState) {
    for (const role of roleList) states[role.id] = pipelineRoleStatus(pipeline, role.id)
    return { states, pipeline }
  }
  // 尚无轮次时角色状态仍按对话识别，但流程模式必须继续取自当前会话自己的流水线
  const activeId = stageRoleId(workflowActiveId)
  const activeIndex = activeId ? ROLE_ORDER.indexOf(activeId) : -1
  for (const role of roleList) {
    const index = ROLE_ORDER.indexOf(role.id)
    // 项目经理不在九阶段里，被动识别时始终保持未开始，避免被误标成已通过
    states[role.id] =
      role.id === 'pm' || activeIndex === -1
        ? 'pending'
        : index < activeIndex
          ? 'approved'
          : index === activeIndex
            ? 'working'
            : 'pending'
  }
  return { states, pipeline }
}

// ---------- 需求入口识别：禅道链接 / 本地需求文档路径 / 手动文本 ----------
// 浏览器端没有 node:path：用字符串规则按会话工作目录把相对路径解析成绝对路径
function resolveCwdPath(cwd, rawPath) {
  const text = String(rawPath || '').trim()
  if (!text) return ''
  if (text.startsWith('/')) return text.replace(/\/{2,}/g, '/')
  const base = String(cwd || '').replace(/\/+$/, '')
  if (!base) return text
  const parts = base.split('/').filter(Boolean)
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') parts.pop()
    else parts.push(segment)
  }
  return `/${parts.join('/')}`
}

// 去掉整条路径外层的反引号 / 引号：用户常把路径包起来，但路径本身不含空白字符
function stripDocPathQuotes(text) {
  return String(text || '').trim().replace(/^[`'"]+|[`'"]+$/g, '')
}

function looksLikeDocPath(text) {
  const bare = stripDocPathQuotes(text)
  if (!bare || bare.includes('\n') || /^[a-z][a-z0-9+.-]*:\/\//i.test(bare)) return false
  // 整条消息必须像一个路径：含空白时视为普通句子，避免「需求文档在 a/b.md」被误判成本地文档
  if (/\s/.test(bare)) return false
  if (/^(\.{1,2}\/|\/)/.test(bare)) return true
  return bare.includes('/') && /\.(md|markdown|txt|docx|pdf)$/i.test(bare)
}

// 第一条需求消息进来时判定入口类型；识别错了用户可以在步骤条「来源」下拉里纠正
function classifyIntake(text) {
  const raw = String(text || '').trim()
  if (/https?:\/\/\S+/i.test(raw) && /task-view-\d+/i.test(raw)) {
    return { kind: 'zentao', source: raw.split(/\s+/)[0] }
  }
  if (looksLikeDocPath(raw)) {
    const pathText = stripDocPathQuotes(raw)
    return { kind: 'file', source: pathText, resolvedPath: resolveCwdPath(state.cwd, pathText) }
  }
  return { kind: 'text', source: raw }
}

// ---------- 角色契约隐藏块：拼在发给模型的消息最前，界面展示时剥掉 ----------
// 项目经理契约里写死的可指派范围（roles.json 中的「可选范围」「六选一」），按人员页当前启用状态动态替换
function applyPmAssignableContract(line) {
  const names = enabledRoleList().map((role) => role.name)
  const range = names.length ? names.join('、') : '暂无启用角色'
  const choice = names.length ? `<员工名称，${names.length}选一：${names.join(' / ')}>` : '<员工名称，暂无启用角色>'
  return String(line)
    .replace(/（可选范围：[^）]*）/, `（可选范围：${range}）`)
    .replace(/<员工名称，[^>]*>/, choice)
}

function buildRoleWireText(roleId, visibleText, { round = 1, kind = '', fastMode = false, freshCycle = false } = {}) {
  const role = roleById.get(roleId)
  if (!role) return visibleText
  const pipeline = currentPipeline()
  const lines = [`${ROLE_CONTRACT_START}:${role.id}:r${round}⟧`]
  // 本回合由主线程直接以当前角色身份执行（不再派生 subagent）：先把身份说清楚，避免模型纠结「我是不是子 agent」
  lines.push(`【本轮执行角色｜你直接以「${role.name}」的身份完成本轮工作】`)
  lines.push('本轮由你亲自完成，不派生子 agent，也不要调用 spawn_agent / send_input / wait_agent / close_agent 等协作工具。')
  lines.push('按下面的角色契约完成本轮任务：结束时在最后一条回复末尾输出约定格式（项目经理输出「## 指派结论」，其它角色输出「## 交接单」），不要自行进入下一角色。')
  lines.push('')
  lines.push('【角色契约】')
  // contract 里写死的「必须加载的技能：…」由人员页绑定关系动态生成，避免固定引用失效
  const contractLines = (role.contract || []).filter((line) => !/^\s*必须加载的技能/.test(line))
  lines.push(...(roleId === 'pm' ? contractLines.map(applyPmAssignableContract) : contractLines))
  lines.push(...buildRoleSkillContractLines(role))
  if (kind) lines.push(`本轮需求入口类型：${INTAKE_KIND_LABEL[kind] || kind}`)
  // 快速模式约束放在角色契约块内，既传给模型又不污染对话流中展示给用户的消息
  if (fastMode) {
    lines.push('【快速模式约束】用户发送需求后先由项目经理自动指派员工，首次指派自动流转、不再交用户审批；后续任一员工完成后由项目经理自行决定下一角色并自动流转，不再进入手动审批；命令执行、文件写入、权限申请等工具级审批仍按原规则执行。')
    lines.push('快速模式本轮交付物仅包含代码改动与 CHANGE_LOG/{project}/{需求目录}/todo-tree.md，需求文档、开发文档等过程文档不作为本轮交付物。')
    if (roleId === 'qa') {
      lines.push('写入 todo-tree.md 前先读取已有文件；文件已存在时必须保留仍有效的条目并原地更新，禁止整文件覆盖。')
      lines.push('自动联动浏览器测试必须审批：启动浏览器 / cua / playwright 等自动化操作前，先调用 request_user_input 或触发工具级审批取得用户批准，未批准不得打开浏览器。')
    }
  }
  // 任务汇报 md：本轮所有角色的汇报汇总成一份，已落盘时只给文件路径与读取约定
  // （同会话历史已在上下文里，再内联全文既重复 token，又可能和历史原话形成两个版本）
  const reportMd = freshCycle ? '' : pipeline?.reportMd || (pipeline ? buildTaskReportMarkdown(pipeline) : '')
  if (reportMd && pipeline?.reportPath) {
    lines.push('')
    lines.push('【任务汇报 md｜本轮所有角色共享，指派时自动带入，不要改写本文件】')
    lines.push(`文件路径：${pipeline.reportPath}`)
    lines.push('文件内容为本轮项目经理指派记录与各角色交接单汇总；需要核对底稿时读取该文件，各角色最新产物 / 交接提示 / 待确认项见本轮开场指令。')
  } else if (reportMd) {
    // 首次写盘是异步的，文件路径还没回来后先内联兜底，保证下一角色不丢底稿；超长截断避免撑爆本轮 prompt
    lines.push('')
    lines.push('【任务汇报 md｜本轮所有角色共享，指派时自动带入，直接阅读即可，不要改写本文件】')
    lines.push(reportMd.length > 8000 ? `${reportMd.slice(0, 8000)}\n…（已截断，完整内容见任务汇报 md 文件）` : reportMd.trimEnd())
  }
  lines.push(ROLE_CONTRACT_END)
  return `${lines.join('\n')}\n\n${visibleText}`.trimEnd() + '\n'
}

// 展示用户消息（实时气泡与历史回放）时剥掉开头的角色契约块，只留用户/系统真正要看的文字
function stripRoleContract(text) {
  const raw = String(text || '')
  if (!raw.startsWith(ROLE_CONTRACT_START)) return raw
  const end = raw.indexOf(ROLE_CONTRACT_END)
  // 服务端生成的线程预览可能把契约从中间截断：没有结束标记时无法还原业务内容，返回空串交给调用方兜底
  if (end === -1) return ''
  return raw.slice(end + ROLE_CONTRACT_END.length).replace(/^\s*\n?/, '').trimEnd()
}

// 线程标题 / 预览兜底：首条消息可能是带角色契约的 wire 文本，展示前先剥掉
function threadPreviewText(value) {
  return stripRoleContract(String(value || '')).trim()
}

// ---------- 交接单解析 ----------
// 员工在最后一条回复末尾输出「## 交接单」段落；解析结果用于审批卡片展示与下一角色开场指令
function parseHandoff(agentText) {
  const empty = { found: false, raw: '', role: '', kind: '', artifacts: [], unresolved: '', hints: '' }
  const raw = String(agentText || '')
  if (!raw) return empty
  const lines = raw.split(/\r?\n/)
  const startIndex = lines.findIndex((line) => /^\s{0,3}#{1,6}\s*交接单\s*$/.test(line))
  if (startIndex === -1) return empty
  const bodyLines = []
  for (let i = startIndex + 1; i < lines.length; i++) {
    // 遇到下一个标题就认为交接单结束
    if (/^\s{0,3}#{1,6}\s+\S/.test(lines[i])) break
    bodyLines.push(lines[i])
  }
  const fields = []
  for (const line of bodyLines) {
    const match = /^\s*[-*]\s*([^：:]+)[：:]\s*(.*)$/.exec(line)
    if (match) fields.push([match[1].trim().replace(/\s+/g, ''), match[2].trim()])
  }
  const pick = (...keys) => {
    for (const key of keys) {
      // 先精确匹配字段名，避免「角色」误命中「给下一角色的提示」这类包含同字的字段
      const exact = fields.find(([field]) => field === key)
      if (exact) return exact[1]
      const partial = fields.find(([field]) => field.includes(key))
      if (partial) return partial[1]
    }
    return ''
  }
  const artifactText = pick('本轮产物', '产物')
  const artifacts = artifactText
    .split(/[、,，;；\n]/)
    .map((item) => item.trim().replace(/^`|`$/g, ''))
    .filter(Boolean)
  const kindText = pick('类型')
  // 模型照抄模板（同时出现「需求 | 纯提问」）时判为未填，避免把占位文案当成「纯提问」
  const kindAnswer =
    kindText.includes('纯提问') && !kindText.includes('需求')
      ? 'question'
      : kindText.includes('需求') && !kindText.includes('纯提问')
        ? 'requirement'
        : ''
  return {
    found: true,
    raw: [lines[startIndex], ...bodyLines].join('\n').trim(),
    role: pick('角色'),
    kind: kindAnswer,
    artifacts,
    unresolved: pick('未解决', '待确认'),
    hints: pick('给下一角色', '提示'),
  }
}

// ---------- 项目经理指派结论解析 ----------
// 角色显示名之外的常见叫法（用户口述 / 模型写法不完全一致时兜底），匹配时取最长命中，避免「产品经理」误命中项目经理
const ROLE_ALIASES = {
  pm: ['项目经理'],
  req: ['产品经理', '需求整理员工', '需求整理'],
  doc: ['文档对接助理', '文档对接员工', '文档对接员', '文档对接'],
  uidesign: ['UI设计师', 'UI 设计师', 'UI设计', 'UI 设计', '界面设计师', '视觉设计师'],
  dev: ['程序员', '开发程序员', '开发'],
  qa: ['测试工程师', '测试员工', '测试人员', '测试'],
  growth: ['微信引流运营', '微信运营', '微信引流', '引流运营'],
}

/**
 * 把指派文案（角色名称 / 简称 / id / 别名）反查成角色 id。
 *
 * @param {string} text 指派目标文案，如「产品经理」「文档对接员」
 * @returns {string|null} 命中的角色 id，匹配不到返回 null（不猜测）
 */
function resolveRoleIdFromText(text) {
  const value = String(text || '').toLowerCase()
  if (!value) return null
  // 在所有角色的候选叫法里取最长命中，保证「产品经理」不会被「经理」类短词抢走
  let best = null
  let bestLength = 0
  // 只在当前启用的角色里匹配：被禁用的角色即使模型写出名字也按非法指派对象处理
  for (const role of enabledRoleList()) {
    const candidates = [role.id, role.name, role.short, ...(ROLE_ALIASES[role.id] || [])]
    for (const candidate of candidates) {
      const word = String(candidate || '').toLowerCase()
      if (!word || !value.includes(word)) continue
      if (word.length > bestLength) {
        best = role.id
        bestLength = word.length
      }
    }
  }
  return best
}

/**
 * 从项目经理回复里截取「## 指派结论」段落；没有标题时返回空串，交给调用方按全文做宽松识别。
 *
 * @param {string} raw 项目经理回合回复全文
 * @returns {string} 指派结论段落；截到下一个 Markdown 标题之前
 */
function extractAssignmentBlock(raw) {
  const heading = /^\s*#{1,6}\s*指派结论(?:\s|$).*$/m.exec(raw)
  if (!heading) return ''
  const rest = raw.slice(heading.index + heading[0].length)
  const nextHeading = /^\s*#{1,6}\s+\S.*$/m.exec(rest)
  return `${heading[0]}\n${nextHeading ? rest.slice(0, nextHeading.index) : rest}`.trim()
}

/**
 * 解析项目经理回复里的「## 指派结论」。
 * 整个结论块都参与目标识别：重复同一员工不算冲突，多个不同员工或存在非法目标时明确返回失败码，不猜测首选。
 *
 * @param {string} agentText 项目经理回合的回复全文
 * @returns {{found: boolean, completed: boolean, raw: string, targetRoleId: string|null, targetText: string, reason: string, failureCode: string|null}}
 */
function parseAssignment(agentText) {
  const empty = {
    found: false,
    completed: false,
    raw: '',
    targetRoleId: null,
    targetText: '',
    reason: '',
    failureCode: null,
  }
  const raw = String(agentText || '')
  if (!raw) return { ...empty, failureCode: 'unparsable' }

  // 先锁定「## 指派结论」段落；历史消息没有标题时继续扫描全文里的目标字段，保持旧格式兼容
  const block = extractAssignmentBlock(raw)
  const scanText = block || raw
  // 目标行只允许「同一行内空白」：冒号后的空白若用 \s* 会跨行吞掉下一行（如「- 理由：测试空目标」），导致空目标被误判成员工别名
  const targetLines = [
    ...scanText.matchAll(
      /^[ \t]*[-*]?[ \t]*(?:\*\*)?(?:指派给|指派角色|目标角色)(?:\*\*)?[：:][ \t]*(.*)$/gm,
    ),
  ]

  // 没有目标字段时只识别合法完成结论；有指派结论段落却没目标属于非法对象，而不是解析不到结论
  if (!targetLines.length) {
    const completedMatch = /^\s*[-*]?\s*(?:\*\*)?(?:结论|状态)(?:\*\*)?[：:]\s*(.+)$/m.exec(raw)
    const conclusionText = completedMatch?.[1] || ''
    // 明确出现「无法 / 暂不 / 未完成」等否定语义时不得误判为可发布，否则会跳过指派失败停止规则
    const negatedConclusion =
      /(?:无法|不能|暂不|不可|尚不能|还不能|暂未|尚未)(?:发布|完成)|未完成/.test(conclusionText) ||
      /(?:无法|不能|暂不|不可|尚不能|还不能|暂未|尚未)(?:发布|完成)|未完成/.test(raw)
    const completedByLine = Boolean(
      completedMatch &&
        /已完成|全部完成|结束|可发布|可以发布/.test(conclusionText) &&
        !negatedConclusion,
    )
    const completedByText = Boolean(
      /本轮需求已完成|本轮已完成|任务已全部完成|可以发布|可发布/.test(raw) && !negatedConclusion,
    )
    const completed = Boolean(
      completedByLine || completedByText,
    )
    if (completed) return { ...empty, completed: true, raw: completedMatch?.[0] || '' }
    return block ? { ...empty, raw: block, failureCode: 'invalid-target' } : { ...empty, failureCode: 'unparsable' }
  }

  // 逐行解析目标字段；同一员工的不同别名归一到同一 id，不把重复写两遍误判成冲突
  const targets = targetLines.map((match) => {
    const targetText = match[1].replace(/[`*]/g, '').trim()
    return { raw: match[0], targetText, targetRoleId: resolveRoleIdFromText(targetText) }
  })
  const nonEmptyTargets = targets.filter((target) => target.targetText)
  const targetIdentities = new Set(
    nonEmptyTargets.map((target) =>
      target.targetRoleId ? `role:${target.targetRoleId}` : `invalid:${target.targetText.toLowerCase()}`,
    ),
  )
  const hasEmptyTarget = targets.some((target) => !target.targetText)

  // 理由字段可缺省，有则一并带给下一角色开场指令
  // 理由行同样只允许行内空白，避免冒号后为空时把下一行内容误当成理由
  const reasonMatch =
    /^[ \t]*[-*]?[ \t]*(?:\*\*)?(?:指派理由|理由|原因)(?:\*\*)?[：:][ \t]*(.+)$/m.exec(scanText)
  const reason = reasonMatch ? reasonMatch[1].replace(/[`*]/g, '').trim() : ''
  const rawSummary = [...targets.map((target) => target.raw), reasonMatch?.[0]].filter(Boolean).join('\n').trim()

  // 空目标优先判非法对象：目标行明确为空时直接失败，不能再落到下一行理由或员工关键字上
  if (hasEmptyTarget) {
    return {
      ...empty,
      raw: rawSummary,
      targetText: nonEmptyTargets.map((target) => target.targetText).join('、'),
      reason,
      failureCode: 'invalid-target',
    }
  }
  // 多个不同目标判冲突，避免从歧义结论里任选第一个；目标文案无法归一时统一判非法对象
  if (targetIdentities.size > 1) {
    return {
      ...empty,
      raw: rawSummary,
      targetText: nonEmptyTargets.map((target) => target.targetText).join('、'),
      reason,
      failureCode: 'multiple-targets',
    }
  }
  if (!nonEmptyTargets.length || !nonEmptyTargets.every((target) => target.targetRoleId)) {
    return {
      ...empty,
      raw: rawSummary,
      targetText: nonEmptyTargets.map((target) => target.targetText).join('、'),
      reason,
      failureCode: 'invalid-target',
    }
  }

  const resolvedTarget = nonEmptyTargets[0]
  return {
    found: true,
    completed: false,
    raw: rawSummary,
    targetRoleId: resolvedTarget.targetRoleId,
    targetText: resolvedTarget.targetText,
    reason,
    failureCode: null,
  }
}

/**
 * 取本轮回复的候选文本：优先父线程最后一条回复，父线程只做调度时再用 wait 结果里的子 agent 回复兜底。
 *
 * @param {Array<object>} items turn/completed 里的条目列表
 * @returns {string[]} 按优先级排列的候选回复文本
 */
function collectPipelineReplyTexts(items) {
  const list = Array.isArray(items) ? items : []
  const texts = []
  const lastAgent = [...list].reverse().find((item) => item?.type === 'agentMessage')
  if (lastAgent?.text) texts.push(lastAgent.text)
  // 子 agent 的最终回复在 collabAgentToolCall（wait 完成）的 agentsStates[threadId].message 里
  const waitMessages = []
  for (const item of list) {
    if (item?.type !== 'collabAgentToolCall' || item.status !== 'completed') continue
    for (const agentState of Object.values(item.agentsStates || {})) {
      if (typeof agentState?.message === 'string' && agentState.message) waitMessages.push(agentState.message)
    }
  }
  texts.push(...waitMessages.reverse())
  return texts
}

/** 从候选回复里解析交接单：优先父线程回复，找不到再用子 agent 回复兜底 */
function parseHandoffFromReplies(replyTexts) {
  for (const text of replyTexts || []) {
    const parsed = parseHandoff(text)
    if (parsed.found) return parsed
  }
  return parseHandoff('')
}

/**
 * 从候选回复里解析项目经理指派结论：优先取带目标角色的指派，其次取「已完成 / 可发布」的完成结论。
 * 完成结论的 found 为 false，必须单独兜底保留，否则会被后面的空结果覆盖成解析失败。
 *
 * @param {string[]} replyTexts 候选回复文本，按优先级排列
 * @returns {object} parseAssignment 的解析结果
 */
function parseAssignmentFromReplies(replyTexts) {
  let completedResult = null
  let failureResult = null
  for (const text of replyTexts || []) {
    const parsed = parseAssignment(text)
    if (parsed.found) return parsed
    // 完成结论没有目标角色（found=false），先记下来，继续往后找是否还有更明确的指派
    if (parsed.completed && !completedResult) completedResult = parsed
    // 没有可派发目标时保留第一份明确失败码，避免最终回落到 unparsable 而丢掉非法目标 / 冲突原因
    if (parsed.failureCode && !failureResult) failureResult = parsed
  }
  return completedResult || failureResult || parseAssignment('')
}

// ---------- 发送前决定角色 & 发送后落状态 ----------
// 发送前只做“读”判定：属于开启新一轮需求，还是接在当前角色后面继续干
function buildPipelineSendContext(text) {
  // commit / 回复测试 这类辅助快捷命令不归任何角色：不包角色契约，也不改流水线状态
  if (isAuxQuickCommand(text)) return null
  const pipeline = currentPipeline()
  // 极速模式：不经过角色流程，消息直接交给 AI 对话（不注入角色契约，也不标任何角色状态）
  const selectedMode = pipeline ? pipeline.mode : state.pipelineModeDraft
  if (selectedMode === 'turbo') return null
  // 审批模式卡片等待用户指派时再次发送消息，按重新提交需求处理，避免绕过指派卡片把消息发给项目经理
  if (pipeline?.awaitingUserAssign) {
    return { mode: 'new-cycle', roleId: 'pm', round: 1, intake: classifyIntake(text) }
  }
  if (
    !pipeline ||
    pipeline.status === 'idle' ||
    pipeline.status === 'done' ||
    pipeline.status === 'failed' ||
    pipeline.status === 'terminated' ||
    pipeline.cycle === 0
  ) {
    return { mode: 'new-cycle', roleId: 'pm', round: 1, intake: classifyIntake(text) }
  }
  const roleId = pipeline.currentRole || ROLE_ORDER[0]
  const round = (pipeline.roles[roleId]?.runs?.length || 0) + 1
  return {
    mode: pipeline.status === 'waiting_review' || pipeline.status === 'awaiting_start' ? 'resume-role' : 'continue',
    roleId,
    round,
    kind: pipeline.intake?.kind || '',
  }
}

/**
 * 判断本次角色发送是否应注入快速模式约束。
 * 新一轮取当前会话已选模式或新会话草稿；后续角色直接取本轮锁定模式。
 */
function isPipelineCtxFastMode(ctx) {
  if (!ctx) return false
  const pipeline = currentPipeline()
  if (ctx.mode === 'new-cycle') {
    if (pipeline && pipeline.cycle > 0) return isFastModePipeline(pipeline)
    return (pipeline ? pipeline.mode : state.pipelineModeDraft) === 'fast'
  }
  return isFastModePipeline(pipeline)
}

// threadId 确定后真正落状态：新需求重置全部角色并先进入项目经理；待审批时插话则回到进行中
function commitPipelineSendStart(ctx) {
  const threadId = state.threadId
  if (!threadId || !ctx) return null
  const pipeline = ensurePipeline(threadId)
  if (ctx.mode === 'new-cycle') {
    const hadCycle = pipeline.cycle > 0
    // 失败或未归档轮次在新消息到来前先快照，保证旧轮次的指派留痕与失败提示刷新后仍可恢复
    if (hadCycle) archiveCurrentCycleSnapshot(pipeline)
    // 上一轮需求完成时已归档进 cycles，这里只递增轮次并重置全部角色
    pipeline.cycle = hadCycle ? pipeline.cycle + 1 : 1
    // 只有全新会话才取顶部流程模式草稿值；同一会话后续轮次沿用用户在本轮结束后的选择
    if (!hadCycle) {
      Object.assign(pipeline, pipelineModeFlags(pipeline.mode))
    }
    pipeline.intake = ctx.intake
    pipeline.roles = freshRoleStates()
    // 新轮次重置：上一轮的汇报 md 归零，由新一轮重新建立
    pipeline.reportMd = ''
    pipeline.reportPath = ''
    // 新轮次重新启用免审批自动流转，旧会话兼容标记只作用于它原来的待审批轮次
    pipeline.pmApprovalLegacy = false
    // 审批模式先展示用户指派卡片；快速模式仍由项目经理自动判断指派
    pipeline.awaitingUserAssign = pipeline.mode === 'approval'
    if (pipeline.awaitingUserAssign) {
      pipeline.currentRole = null
      pipeline.status = 'waiting_review'
    } else {
      pipeline.currentRole = 'pm'
      pipeline.status = 'working'
      pipeline.roles.pm.status = 'working'
    }
  } else {
    pipeline.awaitingUserAssign = false
    pipeline.currentRole = ctx.roleId
    pipeline.status = 'working'
    const roleState = pipeline.roles[ctx.roleId] || (pipeline.roles[ctx.roleId] = { status: 'pending', runs: [] })
    roleState.status = 'working'
  }
  persistPipeline(threadId)
  refreshPipelineUi()
  return pipeline
}

/**
 * 快速模式失败收尾：标记当前角色失败并停止本轮自动流转。
 *
 * @param {string} threadId 失败回合所属会话
 * @returns {boolean} true 表示已由快速模式接管
 */
function markFastPipelineFailed(threadId) {
  const pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline || !isFastModePipeline(pipeline) || pipeline.status !== 'working') return false
  const roleState = pipeline.roles[pipeline.currentRole]
  if (!roleState) return false
  roleState.status = 'failed'
  pipeline.status = 'failed'
  pipeline.activeTurnId = null
  persistPipeline(threadId)
  if (threadId === state.threadId) refreshPipelineUi()
  else renderRecentList()
  return true
}

/**
 * 一轮角色回合结束后推进流水线。
 * 项目经理回合：解析「## 指派结论」，有效指派免审批自动流转，无效指派直接失败；
 * 仅旧会话兼容待审批轮次继续展示员工 radio-group；其它角色回合记录交接单后交给项目经理。
 * 极速模式不经过角色流水线，回合结束不改流水线状态。
 *
 * @param {string} threadId 回合所属会话
 * @param {object} turn turn/completed 事件里的 turn 对象
 */
function handlePipelineTurnCompleted(threadId, turn) {
  if (!threadId || !turn) return
  const pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline || pipeline.status !== 'working' || pipeline.cycle === 0) return
  // 上下文超限自动压缩产生的轮次不算角色交付，真正重试的那一轮才会带入用户消息
  if (contextRecovery.compactTurnId && turn.id === contextRecovery.compactTurnId) return
  const roleId = pipeline.currentRole
  const roleState = pipeline.roles[roleId]
  if (!roleState) return
  if (roleState.runs?.some((run) => run.turnId && run.turnId === turn.id)) return
  const items = Array.isArray(turn.items) ? turn.items : []
  // 只有压缩条目的轮次同样跳过，避免把上下文压缩当成一轮提交
  if (items.length && items.every((item) => item?.type === 'contextCompaction')) return
  // 只有属于角色提交的回合才处理。turn/completed 的 items 可能只是摘要（不含用户消息），
  // 所以优先认启动流水线回合时记下的 activeTurnId；旧数据 / 竞态时再用带角色契约的用户消息兜底，
  // commit / 回复测试等辅助轮次不带契约，也不会被当成角色提交。
  const hasRoleContract = items.some(
    (item) =>
      item?.type === 'userMessage' &&
      (item.content || []).some(
        (part) => part?.type === 'text' && String(part.text || '').includes(ROLE_CONTRACT_START),
      ),
  )
  const lastRequestMatches =
    state.lastTurnRequest &&
    state.lastTurnRequest.threadId === threadId &&
    (!state.lastTurnRequest.turnId || state.lastTurnRequest.turnId === turn.id) &&
    (state.lastTurnRequest.input || []).some(
      (part) => part?.type === 'text' && String(part.text || '').includes(ROLE_CONTRACT_START),
    )
  const isPipelineTurn =
    (pipeline.activeTurnId && pipeline.activeTurnId === turn.id) ||
    hasRoleContract ||
    lastRequestMatches ||
    // 兼容旧数据 / 刷新后丢了 activeTurnId 的在途回合：只要不是已知的辅助回合，就按角色回合处理
    (!pipeline.activeTurnId && !auxTurnIds.has(turn.id))
  if (!isPipelineTurn) return

  // 用户按 Esc / 停止按钮强终止本轮：当前角色标记已终止并归档结束本轮，
  // 否则 pipeline.status 会停在 working，导致【模式选择】继续被锁定不可点击
  if (turn.status === 'interrupted') {
    roleState.status = 'terminated'
    archiveAndFinishPipeline('已终止本轮需求，发送新消息可开始下一轮。', threadId, 'terminated')
    return
  }
  // 快速模式执行失败：只标记当前角色失败并停止流转，不自动重试、回退或弹出审批卡片
  if (turn.status && turn.status !== 'completed') {
    if (isFastModePipeline(pipeline) && turn.status === 'failed') {
      markFastPipelineFailed(threadId)
    }
    return
  }
  // 取本轮候选回复：父线程最后一条回复优先，子 agent 的 wait 结果兜底
  const replyTexts = collectPipelineReplyTexts(items)

  // 项目经理回合：不解析交接单，只解析指派结论
  if (roleId === 'pm') {
    const assignment = parseAssignmentFromReplies(replyTexts)
    // 只有本规则上线前已停在首次指派待审批的旧轮次继续走人工确认；补充重答期间沿用该兼容语义
    const previousPmRun = roleState.runs?.[roleState.runs.length - 1]
    const legacyApproval = Boolean(
      pipeline.pmApprovalLegacy || previousPmRun?.assignment?.legacyApprovalCompat,
    )
    const assignmentRecord = {
      cycle: pipeline.cycle,
      recommendedRoleId: assignment.targetRoleId || null,
      finalRoleId: null,
      reason: assignment.reason || '',
      raw: assignment.raw || '',
      // 模型写错的指派对象原文：失败卡片要回显给用户，否则只剩「未找到合法指派对象」这种无法核对的通用文案
      targetText: assignment.targetText || '',
      // 手动接管标记：项目经理判定失败后由用户在失败卡片里手动指定员工继续时置真
      manualTakeover: false,
      completed: Boolean(assignment.completed),
      // 新流程有效指派会自动回写 confirmedAt 并置为 false；这里先保留旧会话兼容待审批语义
      needsApproval: legacyApproval && !assignment.completed,
      confirmedAt: null,
      failureCode: null,
      failedAt: null,
      legacyApprovalCompat: legacyApproval,
    }
    roleState.runs = [
      ...(roleState.runs || []),
      { turnId: turn.id || '', at: Date.now(), assignment: assignmentRecord, decision: null, comment: '' },
    ].slice(-50)
    // 这一轮已结算：清掉在途 turnId，后续 commit 等辅助回合不会命中
    pipeline.activeTurnId = null
    // 项目经理判定本轮需求已完成、可以发布（包括首次项目经理回合）：
    // 不弹审批卡片（首次指派审批也不弹），进入待完成态并展示完成提示卡片，用户点【完成】后才关闭卡片并归档结束任务
    if (assignment.completed) {
      roleState.status = 'approved'
      pipeline.status = 'awaiting_finish'
      pipeline.pmApprovalLegacy = legacyApproval
      persistPipeline(threadId)
      if (threadId === state.threadId) refreshPipelineUi()
      else renderRecentList()
      return
    }
    // 旧会话兼容：即使项目经理补充重答，也继续展示原人工确认卡片，直到人工流转、终止或进入新轮次
    if (legacyApproval) {
      roleState.status = 'waiting_review'
      pipeline.status = 'waiting_review'
      pipeline.pmApprovalLegacy = true
      persistPipeline(threadId)
      if (threadId === state.threadId) refreshPipelineUi()
      else renderRecentList()
      return
    }
    // 新流程无效指派：不重试、不猜测、不回退单选，直接停止本轮并持久化失败原因
    if (!assignment.targetRoleId) {
      assignmentRecord.needsApproval = false
      assignmentRecord.failureCode = assignment.failureCode || 'unparsable'
      assignmentRecord.failedAt = Date.now()
      roleState.status = 'failed'
      pipeline.status = 'failed'
      pipeline.currentRole = 'pm'
      pipeline.pmApprovalLegacy = false
      persistPipeline(threadId)
      if (threadId === state.threadId) refreshPipelineUi()
      else renderRecentList()
      return
    }
    // 有效指派（包含首次与后续、以及目标为项目经理本人）：直接启动目标角色，不再等待用户确认
    activateRoleAfterPmAssignment(threadId, assignment.targetRoleId, assignment.reason, { viaApproval: false })
    return
  }

  // 其它员工：解析交接单并记录本轮提交
  const handoff = parseHandoffFromReplies(replyTexts)
  roleState.runs = [
    ...(roleState.runs || []),
    { turnId: turn.id || '', at: Date.now(), handoff, decision: null, comment: '' },
  ].slice(-50)
  // 这一轮已结算：清掉在途 turnId，后续 commit 等辅助回合不会命中
  pipeline.activeTurnId = null

  // 审批模式保留员工完成后的审批卡片；快速模式直接交回项目经理继续流转
  if (!isFastModePipeline(pipeline)) {
    pipeline.awaitingUserAssign = false
    roleState.status = 'waiting_review'
    pipeline.status = 'waiting_review'
    persistPipeline(threadId)
    if (threadId === state.threadId) refreshPipelineUi()
    else renderRecentList()
    return
  }

  // 快速模式不等待人工审批：直接交由项目经理检查并决定下一角色
  pipeline.awaitingUserAssign = false
  roleState.status = 'approved'
  pipeline.currentRole = 'pm'
  pipeline.status = 'working'
  const pmState = pipeline.roles.pm || (pipeline.roles.pm = { status: 'pending', runs: [] })
  // 后台会话先保留待启动状态，切回该会话后再继续发送，避免误把下一角色发到当前会话
  pmState.status = threadId === state.threadId ? 'working' : 'pending'
  persistPipeline(threadId)
  if (threadId === state.threadId) {
    refreshPipelineUi()
    appendSystem(`「${roleById.get(roleId)?.name || roleId}」已完成，交由项目经理决定下一角色`)
    send(buildNextRolePrompt('pm'), { pipeline: true })
  } else {
    renderRecentList()
  }
}

/**
 * 项目经理指派确定后启动目标角色：记录最终指派结果并发送下一角色开场指令。
 * 目标角色可以是任意角色（包括项目经理本人），不依赖固定角色顺序。
 *
 * @param {string} threadId 会话 id
 * @param {string} targetRoleId 最终指派的角色 id
 * @param {string} reason 项目经理给出的指派理由
 * @param {{viaApproval?: boolean, manualTakeover?: boolean}} options viaApproval=true 仅用于旧会话兼容卡片的人工【流转】；
 *   manualTakeover=true 表示失败卡片里的手动接管，此时保留 failureCode/failedAt 作为失败留痕
 */
function activateRoleAfterPmAssignment(
  threadId,
  targetRoleId,
  reason = '',
  { viaApproval = false, manualTakeover = false } = {},
) {
  const pipeline = state.pipelineByThread.get(threadId)
  if (!pipeline || !roleById.has(targetRoleId) || !isRoleEnabled(targetRoleId)) return
  // 回写最终指派结果：推荐角色保持不动，补上最终角色、是否审批与确认时间
  const pmState = pipeline.roles.pm || (pipeline.roles.pm = { status: 'pending', runs: [] })
  const lastRun = pmState.runs?.[pmState.runs.length - 1]
  if (lastRun?.assignment) {
    lastRun.assignment.finalRoleId = targetRoleId
    lastRun.assignment.needsApproval = viaApproval
    lastRun.assignment.confirmedAt = Date.now()
    // 手动接管保留失败码：失败留痕卡片要原位变成「已手动接管」并继续显示失败原因
    if (manualTakeover) {
      lastRun.assignment.manualTakeover = true
    } else {
      lastRun.assignment.failureCode = null
      lastRun.assignment.failedAt = null
    }
    // 人工流转旧兼容卡片后立即消费兼容语义，后续项目经理指派恢复自动流转
    lastRun.assignment.legacyApprovalCompat = false
    lastRun.decision = viaApproval ? 'approved' : 'auto'
  }
  pipeline.pmApprovalLegacy = false
  pmState.status = 'approved'
  // 目标角色开始执行；若目标就是项目经理本人，则重新回到 working，后续回合按「后续指派」处理
  const targetState = pipeline.roles[targetRoleId] || (pipeline.roles[targetRoleId] = { status: 'pending', runs: [] })
  targetState.status = threadId === state.threadId ? 'working' : 'pending'
  pipeline.currentRole = targetRoleId
  pipeline.status = 'working'
  pipeline.activeTurnId = null
  persistPipeline(threadId)
  if (threadId === state.threadId) {
    refreshPipelineUi()
    // 免审批自动流转由只读「项目经理指派结论」留痕，不再额外追加内容重复的系统消息
    // 手动接管由失败留痕卡片原位提示，同样不追加系统消息
    if (viaApproval && !manualTakeover) {
      appendSystem(
        `项目经理指派「${roleById.get(targetRoleId)?.name || targetRoleId}」${reason ? `：${reason}` : ''}`,
      )
    }
    send(buildNextRolePrompt(targetRoleId), { pipeline: true })
  } else {
    renderRecentList()
  }
}

/**
 * 旧会话兼容的首次指派审批卡片上点击【流转】：把用户最终选择的员工落盘并启动该角色。
 * 用户可以在项目经理推荐之外改选任意员工（含项目经理本人）。
 *
 * @param {string} selectedRoleId 用户最终选中的员工角色 id
 */
function confirmPmAssignment(selectedRoleId) {
  const pipeline = currentPipeline()
  if (!pipeline || !isPmAssignmentWaiting(pipeline)) return
  if (!roleById.has(selectedRoleId) || !isRoleEnabled(selectedRoleId)) return
  const pmState = pipeline.roles.pm
  const lastRun = pmState?.runs?.[pmState.runs.length - 1]
  if (!lastRun?.assignment) return
  lastRun.decision = 'approved'
  lastRun.decidedAt = Date.now()
  activateRoleAfterPmAssignment(state.threadId, selectedRoleId, lastRun.assignment.reason || '', { viaApproval: true })
}

/**
 * 审批模式首张「待指派」卡片点击【确认指派】：按用户所选执行人员启动该角色。
 * 不经过项目经理，也不产生项目经理指派留痕。
 *
 * @param {string} selectedRoleId 用户选中的执行员工角色 id
 */
function confirmUserAssignment(selectedRoleId) {
  const pipeline = currentPipeline()
  if (!pipeline || !isUserAssignWaiting(pipeline)) return
  if (!USER_ASSIGNABLE_ROLE_IDS.includes(selectedRoleId) || !isRoleEnabled(selectedRoleId)) return
  const roleState =
    pipeline.roles[selectedRoleId] || (pipeline.roles[selectedRoleId] = { status: 'pending', runs: [] })
  pipeline.awaitingUserAssign = false
  pipeline.currentRole = selectedRoleId
  pipeline.status = 'working'
  roleState.status = 'working'
  persistPipeline()
  refreshPipelineUi()
  appendSystem(`已指派「${roleById.get(selectedRoleId)?.name || selectedRoleId}」执行本轮需求`)
  send(buildNextRolePrompt(selectedRoleId), { pipeline: true })
}

// 组装下一角色的开场指令：不依赖固定角色顺序，汇总各角色最新产物、交接提示与项目经理指派理由
function buildNextRolePrompt(roleId) {
  const pipeline = currentPipeline()
  if (!pipeline) return ''
  const role = roleById.get(roleId)
  const isPm = roleId === 'pm'
  const lines = [
    isPm
      ? `请以「项目经理」身份检查上一名员工的产物，并判断本次任务下一步指派给哪一名员工（可选：${enabledRoleList().map((item) => item.name).join('、') || '暂无启用角色'}）。`
      : `请开始「${role?.name || roleId}」的工作。`,
  ]
  if (pipeline.intake) {
    const intakeLabel = INTAKE_KIND_LABEL[pipeline.intake.kind] || pipeline.intake.kind || '手动文本'
    const source = pipeline.intake.resolvedPath || pipeline.intake.source || ''
    lines.push(`需求来源：${intakeLabel}${source ? `（${source}）` : ''}`)
  }
  // 遍历所有角色（跳过目标角色自身），各取最近一次有效记录：其它角色取交接单，项目经理取指派理由
  for (const otherId of ROLE_ORDER) {
    if (otherId === roleId) continue
    const otherRole = roleById.get(otherId)
    const runs = [...(pipeline.roles[otherId]?.runs || [])].reverse()
    if (otherId === 'pm') {
      const pmRun = runs.find((run) => run.assignment?.reason)
      if (pmRun?.assignment?.reason) lines.push(`项目经理指派理由：${pmRun.assignment.reason}`)
      continue
    }
    const handoffRun = runs.find((run) => run.handoff?.found)
    if (!handoffRun) continue
    const handoff = handoffRun.handoff
    if (handoff.artifacts?.length) {
      lines.push(`「${otherRole?.name || otherId}」产物：${handoff.artifacts.join('、')}`)
    }
    if (handoff.hints) lines.push(`「${otherRole?.name || otherId}」交接提示：${handoff.hints}`)
    if (handoff.unresolved && handoff.unresolved !== '无') {
      lines.push(`「${otherRole?.name || otherId}」待确认：${handoff.unresolved}`)
    }
  }
  lines.push(
    isPm
      ? '请按你的角色契约完成指派判断，在最后一条回复末尾输出「## 指派结论」（包含「指派给」目标员工与理由）；如果判断本轮需求已完成、可以发布，输出「- 结论：本轮需求已完成（可以发布）」，不要输出「## 交接单」。'
      : '请按你的角色契约完成本轮工作，结束时在最后一条回复末尾输出交接单。',
  )
  return lines.join('\n')
}

/**
 * 恢复后台会话停在「待启动」的下一角色。
 * 角色回合在非当前会话结束时只推进状态机，不跨会话调用 send；切回后在这里补发。
 */
function resumeFastPipelineIfNeeded() {
  const pipeline = currentPipeline()
  if (
    !pipeline ||
    pipeline.status !== 'working' ||
    !pipeline.currentRole ||
    state.turnActive
  ) {
    return
  }
  const roleState = pipeline.roles[pipeline.currentRole]
  if (!roleState || roleState.status !== 'pending') return
  roleState.status = 'working'
  persistPipeline()
  refreshPipelineUi()
  send(buildNextRolePrompt(pipeline.currentRole), { pipeline: true })
}

function buildRejectPrompt(roleId, comment) {
  const role = roleById.get(roleId)
  // 打回时把上一轮产物路径带上，同一角色才知道去哪里改
  const runs = currentPipeline()?.roles?.[roleId]?.runs || []
  const lastRun = runs[runs.length - 1]
  const artifacts = lastRun?.handoff?.artifacts || []
  const lines = [
    `「${role?.name || roleId}」的提交未通过审批，请按下面的审批意见修订，完成后在最后一条回复末尾重新输出交接单。`,
  ]
  if (artifacts.length) lines.push(`上一轮产物：${artifacts.join('、')}`)
  lines.push(`审批意见：${comment}`)
  return lines.join('\n')
}

/**
 * 把当前轮次快照到 cycles；同一 cycle 已归档时跳过，避免完成 / 终止后重复写入。
 *
 * @param {object} pipeline 当前会话流水线
 */
function archiveCurrentCycleSnapshot(pipeline) {
  if (!pipeline || pipeline.cycle <= 0) return
  if ((pipeline.cycles || []).some((item) => item.cycle === pipeline.cycle)) return
  pipeline.cycles = [
    ...(pipeline.cycles || []),
    {
      cycle: pipeline.cycle,
      intake: pipeline.intake,
      roles: JSON.parse(JSON.stringify(pipeline.roles)),
      finishedAt: Date.now(),
    },
  ].slice(-20)
}

// 归档本轮角色记录并结束本轮需求（旧数据审批通过 / 纯提问答疑 / 用户终止共用）
function archiveAndFinishPipeline(systemNote, threadId = state.threadId, finalStatus = 'done') {
  const pipeline = threadId ? state.pipelineByThread.get(threadId) : currentPipeline()
  if (!pipeline) return
  archiveCurrentCycleSnapshot(pipeline)
  pipeline.status = finalStatus
  pipeline.currentRole = null
  pipeline.activeTurnId = null
  // 旧会话兼容只属于当前待审批轮次，终止或完成当前轮次后，新消息必须按免审批规则重新开始
  pipeline.pmApprovalLegacy = false
  pipeline.awaitingUserAssign = false
  persistPipeline(threadId)
  if (threadId === state.threadId) {
    refreshPipelineUi()
    if (systemNote) appendSystem(systemNote)
  } else {
    renderRecentList()
  }
}

/**
 * 完成卡片上点击【完成】：关闭完成卡片并结束本轮任务。
 * 项目经理判定可发布时只进入 awaiting_finish 待完成态，用户确认后才归档进 cycles、流水线置为 done，
 * 卡片随状态刷新隐藏，顶部步骤条显示「本轮需求已完成」。
 */
function finishCompletedCycle() {
  const pipeline = currentPipeline()
  if (!pipeline || !isPmFinishWaiting(pipeline)) return
  const pmState = pipeline.roles.pm
  const lastRun = pmState?.runs?.[pmState.runs.length - 1]
  if (lastRun) {
    lastRun.decision = 'approved'
    lastRun.decidedAt = Date.now()
  }
  if (pmState) pmState.status = 'approved'
  archiveAndFinishPipeline('本轮需求已完成。发送新需求可开始下一轮。')
}

// 纯提问：需求整理员工答疑完，用户点「结束本轮（仅答疑）」直接结束，不必为了走流程硬开文档对接
function finishQuestionCycle() {
  const pipeline = currentPipeline()
  if (!pipeline || isFastModePipeline(pipeline) || pipeline.status !== 'waiting_review') return
  const roleState = pipeline.roles[pipeline.currentRole]
  const lastRun = roleState?.runs?.[roleState.runs.length - 1]
  if (lastRun) {
    lastRun.decision = 'approved'
    lastRun.decidedAt = Date.now()
  }
  if (roleState) roleState.status = 'approved'
  archiveAndFinishPipeline('纯提问已答疑完毕，本轮结束。发送新需求可开始下一轮。')
}

// 终止本轮需求：在审批卡片上点「终止」时放弃当前角色与后续流转，归档本轮记录并回到可开始新一轮的状态
function terminateCurrentCycle() {
  const pipeline = currentPipeline()
  // 快速模式没有审批卡片，只有首次项目经理指派卡片允许终止
  if (!pipeline || (isFastModePipeline(pipeline) && !isPmAssignmentWaiting(pipeline))) return
  if (pipeline.status !== 'waiting_review' && pipeline.status !== 'awaiting_start') return
  const roleState = pipeline.roles[pipeline.currentRole]
  if (roleState) roleState.status = 'terminated'
  // 卡片出现时通常已无在途回合；若状态残留仍在运行，先打断避免终止后模型继续执行
  if (state.turnActive) stop()
  archiveAndFinishPipeline('已终止本轮需求，发送新消息可开始下一轮。', state.threadId, 'terminated')
}

// ---------- 审批操作 ----------
/**
 * 审批通过当前执行人员的提交，并按审批卡片里选中的执行人员启动下一棒。
 * 审批模式由用户直接选择下一执行人员，不再调用项目经理做指派。
 *
 * @param {string} selectedRoleId 用户在「指派人员」radio-group 中选中的下一执行员工
 */
function approveCurrentRole(selectedRoleId) {
  const pipeline = currentPipeline()
  if (!pipeline || isFastModePipeline(pipeline) || pipeline.status !== 'waiting_review') return
  if (isUserAssignWaiting(pipeline)) return
  const roleId = pipeline.currentRole
  // 项目经理待审批走指派卡片（员工 radio-group + 【流转】），不走旧的交接单通过逻辑
  if (!roleId || roleId === 'pm') return
  if (!USER_ASSIGNABLE_ROLE_IDS.includes(selectedRoleId) || !isRoleEnabled(selectedRoleId)) return
  const roleState = pipeline.roles[roleId]
  if (!roleState) return
  const lastRun = roleState.runs?.[roleState.runs.length - 1]
  if (lastRun) {
    lastRun.decision = 'approved'
    lastRun.decidedAt = Date.now()
  }
  roleState.status = 'approved'
  // 用户通过后直接按 radio-group 选中的执行人员开始下一棒，不经过项目经理
  const nextRoleState =
    pipeline.roles[selectedRoleId] || (pipeline.roles[selectedRoleId] = { status: 'pending', runs: [] })
  pipeline.awaitingUserAssign = false
  pipeline.currentRole = selectedRoleId
  pipeline.status = 'working'
  nextRoleState.status = 'working'
  persistPipeline()
  refreshPipelineUi()
  appendSystem(
    `已通过「${roleById.get(roleId)?.name}」，指派「${roleById.get(selectedRoleId)?.name || selectedRoleId}」继续执行`,
  )
  send(buildNextRolePrompt(selectedRoleId), { pipeline: true })
}

// 审批卡片点击【完成】：把当前执行人员的提交标记为已通过并结束本轮需求，卡片随状态刷新关闭
function finishApprovalCycle() {
  const pipeline = currentPipeline()
  if (
    !pipeline ||
    isFastModePipeline(pipeline) ||
    pipeline.status !== 'waiting_review' ||
    isUserAssignWaiting(pipeline)
  ) {
    return
  }
  const roleId = pipeline.currentRole
  if (!roleId || roleId === 'pm') return
  const roleState = pipeline.roles[roleId]
  if (!roleState) return
  const lastRun = roleState.runs?.[roleState.runs.length - 1]
  if (lastRun) {
    lastRun.decision = 'approved'
    lastRun.decidedAt = Date.now()
  }
  roleState.status = 'approved'
  archiveAndFinishPipeline('本轮需求已完成。发送新需求可开始下一轮。')
}

// 旧数据停留在待开始状态时，用户手动点击开始当前待开始角色
function startCurrentRole() {
  const pipeline = currentPipeline()
  if (
    !pipeline ||
    isFastModePipeline(pipeline) ||
    pipeline.status !== 'awaiting_start' ||
    !pipeline.currentRole
  ) {
    return
  }
  const roleId = pipeline.currentRole
  pipeline.status = 'working'
  const roleState = pipeline.roles[roleId] || (pipeline.roles[roleId] = { status: 'pending', runs: [] })
  roleState.status = 'working'
  persistPipeline()
  refreshPipelineUi()
  send(buildNextRolePrompt(roleId), { pipeline: true })
}

// 打回当前角色：意见必填；同一角色重新开一轮，历史提交与打回意见都留在 runs 里
function rejectCurrentRole(comment) {
  const text = String(comment || '').trim()
  if (!text) return false
  const pipeline = currentPipeline()
  if (!pipeline || isFastModePipeline(pipeline) || pipeline.status !== 'waiting_review') return false
  const roleId = pipeline.currentRole
  const roleState = pipeline.roles[roleId]
  if (!roleState) return false
  const lastRun = roleState.runs?.[roleState.runs.length - 1]
  if (lastRun) {
    lastRun.decision = 'rejected'
    lastRun.comment = text
    lastRun.decidedAt = Date.now()
  }
  roleState.status = 'working'
  pipeline.status = 'working'
  persistPipeline()
  refreshPipelineUi()
  send(buildRejectPrompt(roleId, text), { pipeline: true })
  return true
}

// 任何流水线状态变化后统一刷新：步骤条、面板、审批卡片、最近记录
function refreshPipelineUi() {
  workflowSig = ''
  workflowPanelSig = ''
  renderWorkflowStepper()
  renderWorkflowPanel()
  renderPipelineCard()
  // 对话流留痕由持久化流水线重建；打开会话的历史渲染期间跳过，避免消息尚未挂载就追加到末尾
  if (state.threadId && !threadRendering) renderPipelineConversationTraces({ scroll: true })
  renderRecentList()
}

function toggleWorkflowRole(roleId) {
  const stageId = stageForRole(roleId)
  if (!stageId) return
  const opening = workflowExpandedId !== stageId
  workflowExpandedId = opening ? stageId : null
  // 展开当前活跃角色时恢复跟随；展开其它角色时固定在当前角色
  workflowFollowActive = opening && roleId === activeRoleId()
  renderWorkflowStepper()
  renderWorkflowPanel()
}

// 步骤条右侧元信息：来源下拉（有流水线时）+ 三选一流程模式 radio（审批模式 / 快速模式 / 极速模式）
function renderWorkflowMeta(pipeline) {
  if (!workflowMetaEl) return
  const hasCycle = Boolean(pipeline && pipeline.cycle > 0)
  const mode = pipeline ? pipeline.mode : state.pipelineModeDraft
  const locked = isPipelineModeLocked(pipeline)
  const intake = hasCycle ? pipeline.intake : null
  const parts = []
  if (intake) {
    parts.push(`<label class="workflow-meta-item" title="需求入口来源（识别有误可在这里纠正）">
      <span class="workflow-meta-label">来源</span>
      <select class="workflow-meta-select" data-pipeline-intake aria-label="需求入口来源">
        ${Object.entries(INTAKE_KIND_LABEL)
          .map(
            ([kind, label]) =>
              `<option value="${kind}"${intake.kind === kind ? ' selected' : ''}>${escapeHtml(label)}</option>`,
          )
          .join('')}
      </select>
    </label>`)
  }
  if (pipeline && pipeline.status === 'done') {
    parts.push('<span class="workflow-meta-done">本轮需求已完成</span>')
  } else if (pipeline && pipeline.status === 'failed') {
    parts.push('<span class="workflow-meta-done failed">本轮执行失败</span>')
  } else if (pipeline && pipeline.status === 'terminated') {
    parts.push('<span class="workflow-meta-done failed">本轮需求已终止</span>')
  }
  const disabled = locked ? ' disabled' : ''
  // 三选一 radio：同一时刻只能选中一项；运行中整组 disabled，点击也不改变当前模式
  const options = PIPELINE_MODE_OPTIONS.map((option) => {
    const checked = mode === option.value ? ' checked' : ''
    // 无障碍名称带上模式说明，读屏切换选项时不必只听到模式名
    const ariaLabel = `${escapeHtml(option.label)}：${escapeHtml(option.description)}`
    return `<label class="workflow-mode-option${mode === option.value ? ' checked' : ''}${locked ? ' disabled' : ''}">
      <input type="radio" name="pipeline-mode" value="${option.value}" data-pipeline-mode-radio aria-label="${ariaLabel}"${checked}${disabled}>
      <span>${escapeHtml(option.label)}</span>
    </label>`
  }).join('')
  // 模式说明与切换原则共用同一浮层：悬停 / 聚焦时显示，运行中追加锁定提示，避免用户误以为可以中途切换
  const modeDescriptionItems = PIPELINE_MODE_OPTIONS.map(
    (option) =>
      `<li><strong>${escapeHtml(option.label)}</strong>：${escapeHtml(option.description)}</li>`,
  ).join('')
  const lockedTip = locked
    ? '<span class="workflow-mode-tooltip-lock">当前本轮运行中，模式已锁定，结束后自动解锁。</span>'
    : ''
  const modeTooltip = `<div class="workflow-mode-tooltip" id="workflow-mode-tooltip" role="tooltip">
    <div class="workflow-mode-tooltip-title">流程模式说明</div>
    <ul class="workflow-mode-tooltip-list">${modeDescriptionItems}</ul>
    <div class="workflow-mode-tooltip-rule">
      <strong>切换原则</strong>：${escapeHtml(PIPELINE_MODE_SWITCH_RULE)}${lockedTip}
    </div>
  </div>`
  // 说明按钮让不熟悉悬停的用户也能发现 tooltip；锁定态下按钮仍可聚焦查看原因
  parts.push(`<div class="workflow-mode-switch">
    <div class="workflow-mode-radio" role="radiogroup" aria-label="流程模式" aria-describedby="workflow-mode-tooltip">${options}</div>
    <button class="workflow-mode-help" type="button" aria-label="查看流程模式说明与切换原则" aria-describedby="workflow-mode-tooltip">?</button>
    ${modeTooltip}
  </div>`)
  workflowMetaEl.hidden = false
  workflowMetaEl.innerHTML = parts.join('')
}

// 渲染步骤条：普通模式保留审批状态；快速模式只显示运行中 / 失败，其余角色无状态
function renderWorkflowStepper() {
  if (!workflowTrackEl) return
  const { states, pipeline } = workflowRoleStatesForRender()
  const expandedRole = stageRoleId(workflowExpandedId)
  // Cmd/Ctrl + S 只切换当前活跃角色，提示与无障碍信息也只在对应卡片上展示
  const shortcutRoleId = activeRoleId()
  const hasCycle = Boolean(pipeline && pipeline.cycle > 0)
  const mode = pipeline ? pipeline.mode : state.pipelineModeDraft
  const metaSig = [
    `${mode}:${isPipelineModeLocked(pipeline) ? 'locked' : 'open'}`,
    hasCycle ? `${pipeline.intake?.kind || ''}:${pipeline.status}` : 'draft',
  ].join(':')
  const sig = [
    // 步骤条只展示启用角色：人员页禁用后该角色直接不出现
    enabledRoleList()
      .map(
        (role) =>
          `${role.id}:${hasCycle ? pipelineRoleDisplayStatus(pipeline, role.id) : states[role.id]}:${expandedRole === role.id ? 'o' : ''}`,
      )
      .join('|'),
    metaSig,
  ].join('§')
  if (sig === workflowSig) return
  workflowSig = sig
  workflowTrackEl.innerHTML = enabledRoleList()
    .map((role) => {
      const rawStatus = states[role.id]
      const status = hasCycle ? pipelineRoleDisplayStatus(pipeline, role.id) : rawStatus
      const statusClass =
        status === 'approved'
          ? ' done'
          : status === 'working'
            ? ' active'
            : status === 'failed' || status === 'terminated'
              ? ' failed'
              : status === 'waiting_review' || status === 'awaiting_start' || status === 'blocked'
                ? ' waiting'
                : ''
      const open = expandedRole === role.id
      const statusLabel = hasCycle
        ? pipelineRoleDisplayLabel(pipeline, role.id)
        : ROLE_STATUS_LABEL[status] || '未开始'
      const active = status === 'working'
      const shortcutTarget = role.id === shortcutRoleId
      const tip = [
        `${statusLabel ? `${role.name} · ${statusLabel}` : role.name}`,
        shortcutTarget ? `⌘/Ctrl + S ${open ? '收起' : '展开'}详情` : `${open ? '收起' : '展开'}详情`,
      ]
        .filter(Boolean)
        .join(' · ')
      let badgeLabel = ''
      let badgeClass = ''
      // 快速模式显式展示「运行中」「失败」；普通模式保留待审批、待开始徽标
      if (isFastModePipeline(pipeline)) {
        if (status === 'working') {
          badgeLabel = '运行中'
          badgeClass = ' running'
        } else if (status === 'failed') {
          badgeLabel = '失败'
          badgeClass = ' failed'
        } else if (role.id === 'pm' && status === 'waiting_review') {
          // 仅旧会话兼容待审批轮次保留项目经理待审批徽标
          badgeLabel = '待审批'
        }
      } else if (status === 'waiting_review') {
        badgeLabel = '待审批'
      } else if (status === 'awaiting_start') {
        badgeLabel = '待开始'
      } else if (status === 'failed') {
        badgeLabel = '失败'
        badgeClass = ' failed'
      } else if (status === 'terminated') {
        badgeLabel = '已终止'
        badgeClass = ' failed'
      }
      const badge = badgeLabel
        ? `<span class="workflow-step-badge${badgeClass}">${badgeLabel}</span>`
        : ''
      return `<button class="workflow-step${statusClass}${open ? ' open' : ''}" type="button" role="tab"
        aria-selected="${active}" data-workflow-role="${escapeHtml(role.id)}" title="${escapeHtml(tip)}"${shortcutTarget ? ' aria-keyshortcuts="Meta+S Control+S"' : ''}>
        <span class="workflow-step-icon" aria-hidden="true">${WORKFLOW_ICONS[ROLE_STAGE_ICON[role.id]] || ''}</span>
        <span class="workflow-step-label">${escapeHtml(role.name)}</span>${badge}
      </button>`
    })
    .join('')
  renderWorkflowMeta(pipeline)
}

/** 当前流水线是否停在旧会话兼容的项目经理「首次指派待审批」状态 */
function isPmAssignmentWaiting(pipeline) {
  return Boolean(
    pipeline &&
      pipeline.status === 'waiting_review' &&
      pipeline.currentRole === 'pm' &&
      pipeline.roles?.pm?.runs?.length,
  )
}

/** 当前流水线是否停在审批模式的新一轮「等待用户自行指派」卡片 */
function isUserAssignWaiting(pipeline) {
  return Boolean(pipeline && pipeline.awaitingUserAssign && pipeline.status === 'waiting_review')
}

/** 当前流水线是否停在项目经理「已判定可发布、待用户点【完成】」状态 */
function isPmFinishWaiting(pipeline) {
  return Boolean(pipeline && pipeline.status === 'awaiting_finish' && pipeline.currentRole === 'pm')
}

/**
 * 渲染项目经理判定可发布后的完成提示卡片：只提示完成并给出【完成】按钮。
 * 与审批卡片区分：不出现员工 radio-group、交接单、打回或终止控件；点击【完成】关闭卡片并结束任务。
 *
 * @param {object} pipeline 当前会话流水线
 * @returns {string} 卡片 HTML
 */
function buildPmFinishCardHtml(pipeline) {
  const runs = pipeline.roles.pm?.runs || []
  const lastRun = runs[runs.length - 1]
  // 结论文案优先取项目经理本次「结论：…」原文（去掉列表符与「结论：」前缀），缺失时回落到固定提示
  const conclusion = lastRun?.assignment?.raw
    ? escapeHtml(
        lastRun.assignment.raw
          .replace(/^[-*\s]+/, '')
          .replace(/^(?:\*\*)?(?:结论|状态)(?:\*\*)?[：:]\s*/, ''),
      )
    : ''
  return `
    <div class="pipeline-card-head">
      <span class="pipeline-card-role">项目经理</span>
      <span class="pipeline-card-badge done">已完成 · 可发布</span>
    </div>
    <div class="pipeline-card-body">
      <p class="pm-finish-note">${conclusion ? `项目经理判定：${conclusion}。` : '项目经理已判定本轮需求已完成、可以发布。'}点击【完成】关闭卡片并结束本轮任务。</p>
    </div>
    <div class="pipeline-card-actions">
      <button class="pipeline-btn primary" type="button" data-pipeline-finish>完成</button>
    </div>`
}

/**
 * 生成审批模式「指派人员」radio-group 选项；只列六名执行员工，不含负责分派的项目经理。
 *
 * @param {string} name radio 原生 name
 * @param {string} dataAttr 供事件监听识别的 data 属性名
 * @returns {string} 选项 HTML
 */
function buildUserAssignRadioOptions(name, dataAttr) {
  // 只列出当前启用的执行员工，人员页禁用后这里随之减少
  return enabledUserAssignableRoleIds().map((id) => {
    const role = roleById.get(id)
    return `<label class="pm-assign-option">
      <input type="radio" name="${name}" value="${escapeHtml(id)}" ${dataAttr}>
      <span>${escapeHtml(role?.name || id)}</span>
    </label>`
  }).join('')
}

/**
 * 渲染审批模式新一轮的「待指派」卡片：用户自行选择执行人员并点击【确认指派】。
 * 卡片不预选角色；未选择前按钮保持禁用，避免默认替用户做分派决定。
 *
 * @returns {string} 卡片 HTML
 */
function buildUserAssignCardHtml() {
  const radioOptions = buildUserAssignRadioOptions('pipeline-user-assign-role', 'data-pipeline-user-assign-role')
  return `
    <div class="pipeline-card-head">
      <span class="pipeline-card-role">审批模式</span>
      <span class="pipeline-card-badge waiting">待指派</span>
    </div>
    <div class="pipeline-card-body">
      <p class="pm-assign-conclusion">请选择本次任务指派给谁。</p>
      <div class="pm-assign-group" role="radiogroup" aria-label="指派人员">${radioOptions}</div>
    </div>
    <div class="pipeline-card-actions">
      <button class="pipeline-btn primary" type="button" data-pipeline-user-assign-confirm disabled>确认指派</button>
      <button class="pipeline-btn danger" type="button" data-pipeline-terminate title="终止本轮需求，不再继续后续角色">终止</button>
    </div>`
}

/**
 * 渲染旧会话兼容的项目经理首次指派审批卡片：结论 + 全部员工 radio-group + 【流转】/【终止】。
 * 卡片不展示「交接单」区块；项目经理没给出可解析结论时不预选，必须由用户手动选择。
 *
 * @param {object} pipeline 当前会话流水线
 * @returns {string} 卡片 HTML
 */
function buildPmAssignmentCardHtml(pipeline) {
  const runs = pipeline.roles.pm?.runs || []
  const assignment = runs[runs.length - 1]?.assignment || {}
  const recommendedId =
    roleById.has(assignment.recommendedRoleId) && isRoleEnabled(assignment.recommendedRoleId)
      ? assignment.recommendedRoleId
      : ''
  const recommendedRole = recommendedId ? roleById.get(recommendedId) : null
  // 指派结论：推荐角色 + 理由；解析失败时提示用户手动选择，不自行猜测
  const conclusion = recommendedRole
    ? `项目经理建议指派给「${escapeHtml(recommendedRole.name)}」${assignment.reason ? `：${escapeHtml(assignment.reason)}` : ''}`
    : '项目经理未给出可解析的指派结论，请手动选择要流转的员工。'
  // 全部员工 radio-group：默认选中项目经理的推荐目标，用户可改选任意员工（含项目经理本人）
  const radioOptions = enabledRoleList()
    .map(
      (role) => `<label class="pm-assign-option">
        <input type="radio" name="pm-assign-role" value="${escapeHtml(role.id)}" data-pm-assign-role${role.id === recommendedId ? ' checked' : ''}>
        <span>${escapeHtml(role.name)}</span>
      </label>`,
    )
    .join('')
  return `
    <div class="pipeline-card-head">
      <span class="pipeline-card-role">项目经理</span>
      <span class="pipeline-card-badge waiting">首次指派 · 待审批</span>
    </div>
    <div class="pipeline-card-body">
      <p class="pm-assign-conclusion">${conclusion}</p>
      <div class="pm-assign-group" role="radiogroup" aria-label="选择本次任务指派给谁">${radioOptions}</div>
    </div>
    <div class="pipeline-card-actions">
      <button class="pipeline-btn primary" type="button" data-pipeline-assign-confirm${recommendedId ? '' : ' disabled'}>流转</button>
      <button class="pipeline-btn danger" type="button" data-pipeline-terminate title="终止本轮需求，不再继续后续角色">终止</button>
    </div>`
}

// 项目经理指派失败码到用户文案的固定映射；界面与持久化都只认这三种失败语义
const PM_ASSIGNMENT_FAILURE_LABEL = {
  unparsable: '未找到可解析的指派结论',
  'invalid-target': '未找到合法指派对象',
  'multiple-targets': '识别到多个不同指派对象',
}

/**
 * 从当前流水线和归档 cycles 收集需要在对话流恢复的项目经理只读留痕。
 * 有效自动流转必须同时满足 auto / 免审批 / 合法目标 / 已确认；失败记录必须带有效失败码与失败时间。
 *
 * @param {object} pipeline 会话级流水线
 * @returns {Array<{key: string, cycle: number, turnId: string, type: 'auto'|'failed', targetRoleId: string, reason: string, failureCode: string}>}
 */
function collectPipelineTraceRecords(pipeline) {
  if (!pipeline) return []
  const records = []
  const seenKeys = new Set()

  // 同一 cycle 可能同时存在于当前 roles 与 cycles 快照，用稳定 key 去重，避免刷新后重复节点
  const addScopeRecords = (cycle, roles) => {
    for (const run of roles?.pm?.runs || []) {
      const assignment = run?.assignment
      if (!assignment) continue
      const key = `${cycle}:${run.turnId || run.at || 'unknown'}`
      if (seenKeys.has(key)) continue
      const isAutoRecord = Boolean(
        run.decision === 'auto' &&
          assignment.needsApproval === false &&
          roleById.has(assignment.finalRoleId) &&
          assignment.confirmedAt,
      )
      const isFailureRecord = Boolean(
        PM_ASSIGNMENT_FAILURE_LABEL[assignment.failureCode] &&
          assignment.finalRoleId == null &&
          assignment.confirmedAt == null &&
          assignment.failedAt,
      )
      // 手动接管：项目经理判定失败后由用户在失败卡片里指定员工继续，留痕要原位变成「已手动接管」而不是消失
      const isManualRecord = Boolean(
        assignment.manualTakeover === true &&
          roleById.has(assignment.finalRoleId) &&
          assignment.confirmedAt,
      )
      if (!isAutoRecord && !isFailureRecord && !isManualRecord) continue
      seenKeys.add(key)
      records.push({
        key,
        cycle,
        turnId: run.turnId || '',
        type: isAutoRecord ? 'auto' : isManualRecord ? 'manual' : 'failed',
        targetRoleId: isAutoRecord || isManualRecord ? assignment.finalRoleId : '',
        reason: assignment.reason || '',
        failureCode: isAutoRecord ? '' : assignment.failureCode || '',
        // 失败回显：模型写错的指派对象原文与原始结论，供用户在卡片里核对到底错在哪
        targetText: assignment.targetText || '',
        raw: assignment.raw || '',
        // 只有当前轮次的失败卡片可操作；归档轮次（cycles 快照）保持纯只读，避免点了历史卡片却作用于当前轮次
        actionable: Boolean(isFailureRecord && cycle === pipeline.cycle && pipeline.status === 'failed'),
      })
    }
  }

  for (const archived of pipeline.cycles || []) {
    addScopeRecords(archived?.cycle, archived?.roles)
  }
  addScopeRecords(pipeline.cycle, pipeline.roles)
  return records
}

/**
 * 生成项目经理留痕卡片 HTML：自动流转与手动接管只读，指派失败在当前轮次可操作（重新判断 / 手动指定员工）。
 *
 * @param {object} record collectPipelineTraceRecords 返回的记录
 * @returns {string} 对话流信息卡 HTML
 */
function buildPipelineTraceHtml(record) {
  if (record.type === 'auto') {
    const roleName = roleById.get(record.targetRoleId)?.name || record.targetRoleId
    return `
      <div class="pipeline-trace-head">
        <span class="pipeline-trace-title">项目经理指派结论</span>
        <span class="pipeline-trace-badge auto">已自动流转</span>
      </div>
      <div class="pipeline-trace-body">
        <p class="pipeline-trace-line">已指派给「${escapeHtml(roleName)}」</p>
        ${record.reason ? `<p class="pipeline-trace-line">理由：${escapeHtml(record.reason)}</p>` : ''}
        <p class="pipeline-trace-method">免审批自动流转</p>
      </div>`
  }
  // 失败信息区：失败原因 + 模型写错的指派对象 + 原始结论折叠；手动接管后仍保留，方便回溯失败经过
  const failureLabel = PM_ASSIGNMENT_FAILURE_LABEL[record.failureCode] || PM_ASSIGNMENT_FAILURE_LABEL.unparsable
  const targetText = String(record.targetText || '').trim()
  const raw = String(record.raw || '').trim()
  const quoteLine =
    targetText && record.failureCode !== 'unparsable'
      ? `<p class="pipeline-trace-quote">项目经理写的是：<code>${escapeHtml(targetText)}</code></p>`
      : ''
  // 既没有目标原文也没有原始结论时（典型 unparsable），给一句能说清「缺什么」的说明，不留空白折叠
  const emptyConclusionLine =
    !targetText && !raw
      ? '<p class="pipeline-trace-quote">项目经理的回复里没有出现「指派给：xxx」这样的结论。</p>'
      : ''
  const rawBlock = raw
    ? `<details class="pipeline-trace-raw"><summary>查看项目经理的原始结论</summary><pre>${escapeHtml(raw)}</pre></details>`
    : ''

  // 手动接管：徽章转绿、行动区换成一行结果说明，卡片原位从「已停止」变成「已手动接管」
  if (record.type === 'manual') {
    const roleName = roleById.get(record.targetRoleId)?.name || record.targetRoleId
    return `
      <div class="pipeline-trace-head">
        <span class="pipeline-trace-title">项目经理指派失败</span>
        <span class="pipeline-trace-badge auto">已手动接管</span>
      </div>
      <div class="pipeline-trace-body">
        <p class="pipeline-trace-line">原因：${escapeHtml(failureLabel)}</p>
        ${quoteLine}
        ${rawBlock}
        <p class="pipeline-trace-line">已由你手动指派给「${escapeHtml(roleName)}」，本轮已继续流转。</p>
      </div>`
  }

  // 失败态：只有当前轮次渲染行动区；重试中按钮置灰并写明正在做什么，避免连点重复发起回合
  const retrying = traceUi.retryingKey === record.key
  const pickerOpen = record.actionable && traceUi.pickerKey === record.key
  const actions = record.actionable
    ? `<div class="pipeline-trace-actions">
        <button class="pipeline-btn primary" type="button" data-trace-retry${
          retrying ? ' disabled aria-busy="true"' : ''
        }>${retrying ? '正在重新判断…' : '让项目经理重新判断'}</button>
        <button class="pipeline-btn" type="button" data-trace-pick aria-expanded="${pickerOpen ? 'true' : 'false'}">手动指定员工</button>
      </div>
      ${pickerOpen ? buildTraceRolePickerHtml() : ''}`
    : ''
  return `
    <div class="pipeline-trace-head">
      <span class="pipeline-trace-title">项目经理指派失败</span>
      <span class="pipeline-trace-badge failed">已停止</span>
    </div>
    <div class="pipeline-trace-body">
      <p class="pipeline-trace-line">原因：${escapeHtml(failureLabel)}</p>
      ${quoteLine}
      ${emptyConclusionLine}
      ${rawBlock}
      <p class="pipeline-trace-hint">本轮已停止，没有员工开始工作。你可以让项目经理重新判断一次，或直接指定一名员工继续。</p>
    </div>
    ${actions}`
}

/**
 * 失败留痕卡片里的手动选人区：复用审批卡片的 .pm-assign-group / .pm-assign-option 样式。
 * 默认不预选任何员工——失败意味着没有可信推荐，预选等于替用户猜。
 *
 * @returns {string} 选人区 HTML
 */
function buildTraceRolePickerHtml() {
  // 重绘回填：展开期间若卡片因其它状态变化重绘，已选中的员工与【确认指派】的可用态要按 traceUi 还原，不能退回初始态
  const selectedRoleId = traceUi.selectedRoleId
  const options = enabledRoleList()
    .map(
      (role) => `<label class="pm-assign-option">
        <input type="radio" name="pipeline-trace-assign-role" value="${escapeHtml(role.id)}" data-trace-assign-role${
          selectedRoleId === role.id ? ' checked' : ''
        }>
        <span>${escapeHtml(role.name)}</span>
      </label>`,
    )
    .join('')
  return `
    <div class="pipeline-trace-picker">
      <p class="pipeline-trace-line">选择接下来由谁继续</p>
      <div class="pm-assign-group" role="radiogroup" aria-label="选择接下来由谁继续">${options}</div>
      <div class="pipeline-trace-actions">
        <button class="pipeline-btn primary" type="button" data-trace-assign-confirm${
          selectedRoleId ? '' : ' disabled'
        }>确认指派</button>
        <button class="pipeline-btn" type="button" data-trace-assign-cancel>取消</button>
      </div>
    </div>`
}

/**
 * 重绘后把键盘焦点还给失败卡片上的【手动指定员工】按钮。
 * 展开 / 收起手动选人区会整块替换卡片 innerHTML，原按钮被移除后焦点会掉回页面顶部，
 * 键盘用户得从头 Tab 一遍才能进入员工单选项，这里按卡片 key 把焦点还原回去。
 *
 * @param {string} key 失败留痕卡片的 key
 */
function focusTracePickButton(key) {
  const card = [...conversation.querySelectorAll('[data-pipeline-trace-key]')].find(
    (node) => node.dataset.pipelineTraceKey === key,
  )
  const btn = card?.querySelector('[data-trace-pick]')
  // preventScroll：还原焦点时不把用户刚看到的卡片位置滚走
  if (btn) btn.focus({ preventScroll: true })
}

/**
 * 清空失败留痕卡片的临时交互态：切会话或重建对话流时调用，避免上一会话的展开态串到新会话。
 */
function resetTraceUi() {
  traceUi.pickerKey = ''
  traceUi.selectedRoleId = ''
  traceUi.retryingKey = ''
}

/**
 * 计算失败留痕卡片的渲染指纹：只有指纹变化才重建 innerHTML，
 * 避免流式输出期间反复重绘卡片造成闪烁或丢失键盘焦点。
 *
 * @param {object} record collectPipelineTraceRecords 返回的记录
 * @returns {string} 指纹
 */
function pipelineTraceSignature(record) {
  return [
    record.type,
    record.actionable ? '1' : '0',
    record.targetRoleId || '',
    record.failureCode || '',
    record.targetText || '',
    record.raw || '',
    record.reason || '',
    traceUi.pickerKey === record.key ? '1' : '0',
    traceUi.retryingKey === record.key ? '1' : '0',
  ].join('§')
}

/**
 * 取当前会话最近一条用户需求原文（剥掉角色契约隐藏块），供「让项目经理重新判断」原样重发。
 *
 * @returns {string} 需求原文；找不到时返回空串
 */
function lastUserRequirementText() {
  const entries = [...state.items.values()]
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]?.item
    if (!item || item.type !== 'userMessage') continue
    const text = (item.content || [])
      .filter((part) => part?.type === 'text')
      .map((part) => stripRoleContract(part.text))
      .join('\n')
      .trim()
    if (text) return text
  }
  return ''
}

/**
 * 重试失败的项目经理指派：把上一轮用户需求原文重新发给项目经理。
 * pipeline.status === 'failed' 时 buildPipelineSendContext 会走 new-cycle，旧失败卡片随之归档为只读历史。
 *
 * @param {string} key 失败留痕卡片的 key，用于标记「正在重新判断…」状态
 */
async function retryPmAssignmentFromTrace(key) {
  const pipeline = currentPipeline()
  if (!pipeline || pipeline.status !== 'failed' || traceUi.retryingKey) return
  const text = lastUserRequirementText()
  if (!text) {
    appendSystem('没有找到上一轮的需求原文，请在输入框重新描述需求后发送。')
    return
  }
  traceUi.retryingKey = key
  traceUi.pickerKey = ''
  traceUi.selectedRoleId = ''
  renderPipelineConversationTraces({ scroll: false })
  await send(text)
  traceUi.retryingKey = ''
  renderPipelineConversationTraces({ scroll: false })
}

/**
 * 失败后由用户手动指定员工继续本轮：回写本轮指派结果并启动该角色，卡片原位变成「已手动接管」。
 *
 * @param {string} key 失败留痕卡片的 key
 * @param {string} roleId 用户选中的员工 id
 */
function manualAssignFromTrace(key, roleId) {
  const pipeline = currentPipeline()
  if (!pipeline || pipeline.status !== 'failed' || !roleById.has(roleId) || !isRoleEnabled(roleId)) return
  traceUi.pickerKey = ''
  traceUi.selectedRoleId = ''
  activateRoleAfterPmAssignment(state.threadId, roleId, '', { viaApproval: true, manualTakeover: true })
  renderPipelineConversationTraces({ scroll: false })
}

/**
 * 把只读留痕插到对应项目经理回合最后一个条目之后；找不到回合时退回对话流末尾，避免刷新后消失。
 *
 * @param {HTMLElement} node 待插入的留痕节点
 * @param {string} turnId 项目经理回复所属 turnId
 */
function insertPipelineTraceAfterTurn(node, turnId) {
  if (turnId) {
    let anchor = null
    for (const entry of state.items.values()) {
      if (entry.turnId !== turnId || !entry.el?.isConnected) continue
      // 工具条目位于 tool-grid 内，向上找到 conversation 的直接子节点作为稳定锚点
      let topNode = entry.el
      while (topNode.parentElement && topNode.parentElement !== conversation) {
        topNode = topNode.parentElement
      }
      if (topNode.parentElement !== conversation) continue
      if (
        !anchor ||
        (anchor.compareDocumentPosition(topNode) & Node.DOCUMENT_POSITION_FOLLOWING)
      ) {
        anchor = topNode
      }
    }
    if (anchor) {
      let next = anchor.nextSibling
      // 同一回合若已有多条留痕，继续排在它们之后；再插入本轮结束分割线之前
      while (
        next?.nodeType === Node.ELEMENT_NODE &&
        next.classList.contains('pipeline-trace') &&
        next.dataset.pipelineTraceTurn === turnId
      ) {
        next = next.nextSibling
      }
      conversation.insertBefore(node, next)
      return
    }
  }
  conversation.appendChild(node)
}

/**
 * 按持久化流水线重建当前会话的只读留痕。
 * 使用 cycle + turnId 去重，并在重绘、跨窗口同步后只补缺失节点，不重复插入。
 *
 * @param {{scroll?: boolean}} [options] scroll=true 时新增后滚动到底部
 */
function renderPipelineConversationTraces({ scroll = false } = {}) {
  const pipeline = currentPipeline()
  if (!pipeline || pipeline.cycle <= 0) return
  let inserted = false
  for (const record of collectPipelineTraceRecords(pipeline)) {
    const sig = pipelineTraceSignature(record)
    const exists = [...conversation.querySelectorAll('[data-pipeline-trace-key]')].find(
      (node) => node.dataset.pipelineTraceKey === record.key,
    )
    if (exists) {
      renderedPipelineTraceKeys.add(record.key)
      // 已有节点只在状态指纹变化时重绘：失败 -> 重试中 -> 手动接管 / 归档只读都靠这里原地切换
      if (exists.dataset.pipelineTraceSig === sig) continue
      exists.innerHTML = buildPipelineTraceHtml(record)
      exists.dataset.pipelineTraceSig = sig
      inserted = true
      continue
    }
    const node = el(`<div class="pipeline-trace">${buildPipelineTraceHtml(record)}</div>`)
    node.dataset.pipelineTraceKey = record.key
    node.dataset.pipelineTraceTurn = record.turnId
    node.dataset.pipelineTraceSig = sig
    insertPipelineTraceAfterTurn(node, record.turnId)
    renderedPipelineTraceKeys.add(record.key)
    inserted = true
  }
  if (inserted && scroll) maybeScroll()
}

// 失败留痕卡片交互：重新判断 / 展开手动选人 / 确认手动指派 / 取消
conversation.addEventListener('click', (e) => {
  const card = e.target.closest('.pipeline-trace')
  if (!card) return
  const key = card.dataset.pipelineTraceKey || ''
  if (e.target.closest('[data-trace-retry]')) {
    retryPmAssignmentFromTrace(key)
    return
  }
  if (e.target.closest('[data-trace-pick]')) {
    // 再次点击 = 收起；展开时清掉上一次的选择，保持默认不预选
    traceUi.pickerKey = traceUi.pickerKey === key ? '' : key
    traceUi.selectedRoleId = ''
    renderPipelineConversationTraces({ scroll: false })
    // 重绘会移除刚点过的按钮，焦点需要按卡片 key 还原，否则键盘焦点掉回页面顶部
    focusTracePickButton(key)
    return
  }
  if (e.target.closest('[data-trace-assign-cancel]')) {
    traceUi.pickerKey = ''
    traceUi.selectedRoleId = ''
    renderPipelineConversationTraces({ scroll: false })
    // 【取消】按钮随手动选人区一起消失，焦点回到同一张卡片的【手动指定员工】
    focusTracePickButton(key)
    return
  }
  if (e.target.closest('[data-trace-assign-confirm]')) {
    if (traceUi.selectedRoleId) manualAssignFromTrace(key, traceUi.selectedRoleId)
  }
})

// 手动选人区：选中员工后只解除【确认指派】禁用态，不重绘卡片，避免键盘焦点丢失
conversation.addEventListener('change', (e) => {
  const radio = e.target.closest('[data-trace-assign-role]')
  if (!radio) return
  traceUi.selectedRoleId = radio.value
  const btn = radio.closest('.pipeline-trace')?.querySelector('[data-trace-assign-confirm]')
  if (btn) btn.disabled = false
})

// 审批卡片：项目经理首次指派展示「指派结论 + 员工 radio-group + 流转 / 终止」；
// 旧数据角色待审批仍展示交接单与「通过 / 打回（意见必填）/ 终止」；待开始时展示「开始 / 终止」按钮
function renderPipelineCard() {
  if (!pipelineCardEl) return
  const pipeline = currentPipeline()
  const userAssign = isUserAssignWaiting(pipeline)
  const pmAssignment = isPmAssignmentWaiting(pipeline)
  const pmFinish = isPmFinishWaiting(pipeline)
  if (
    !pipeline ||
    pipeline.cycle <= 0 ||
    (isFastModePipeline(pipeline) && !pmAssignment && !pmFinish) ||
    (pipeline.status !== 'waiting_review' && pipeline.status !== 'awaiting_start' && !pmFinish)
  ) {
    if (pipelineCardHtmlCache !== '') {
      pipelineCardHtmlCache = ''
      pipelineCardEl.hidden = true
      pipelineCardEl.innerHTML = ''
    }
    return
  }
  const roleId = pipeline.currentRole
  const role = roleById.get(roleId)
  const roleState = pipeline.roles[roleId]
  const runs = roleState?.runs || []
  const lastRun = runs[runs.length - 1]

  let html
  if (userAssign) {
    html = buildUserAssignCardHtml()
  } else if (pmAssignment) {
    html = buildPmAssignmentCardHtml(pipeline)
  } else if (pmFinish) {
    html = buildPmFinishCardHtml(pipeline)
  } else if (pipeline.status === 'awaiting_start') {
    html = `
      <div class="pipeline-card-head">
        <span class="pipeline-card-role">${escapeHtml(role?.name || roleId)}</span>
        <span class="pipeline-card-badge waiting">待开始</span>
      </div>
      <div class="pipeline-card-body">
        <p class="pipeline-card-note">上一角色已通过，「${escapeHtml(role?.name || roleId)}」尚未开始。</p>
      </div>
      <div class="pipeline-card-actions">
        <button class="pipeline-btn primary" type="button" data-pipeline-start>开始「${escapeHtml(role?.name || roleId)}」</button>
        <button class="pipeline-btn danger" type="button" data-pipeline-terminate title="终止本轮需求，不再继续后续角色">终止</button>
      </div>`
  } else {
    const handoff = lastRun?.handoff
    let handoffHtml = '<p class="handoff-missing">员工回复里没有找到「交接单」，请先看对话内容再决定通过或打回。</p>'
    if (handoff?.found) {
      const rows = []
      if (handoff.role) rows.push(`<li><span class="handoff-key">角色</span><span>${escapeHtml(handoff.role)}</span></li>`)
      if (handoff.kind) {
        rows.push(
          `<li><span class="handoff-key">类型</span><span>${handoff.kind === 'question' ? '纯提问' : '需求'}</span></li>`,
        )
      }
      if (handoff.artifacts?.length) {
        rows.push(`<li><span class="handoff-key">本轮产物</span><span class="handoff-artifacts">${handoff.artifacts
          .map(
            (item) =>
              `<button class="handoff-file" type="button" data-workflow-file="${escapeHtml(item)}" title="在 VS Code 中打开">📄 ${escapeHtml(item)}</button>`,
          )
          .join('')}</span></li>`)
      }
      if (handoff.unresolved) {
        rows.push(`<li><span class="handoff-key">未解决 / 待确认</span><span>${escapeHtml(handoff.unresolved)}</span></li>`)
      }
      if (handoff.hints) {
        rows.push(`<li><span class="handoff-key">给下一角色的提示</span><span>${escapeHtml(handoff.hints)}</span></li>`)
      }
      handoffHtml = `<ul class="handoff-list">${rows.join('')}</ul>`
    }
    // 历史打回 / 审批记录只保留人工 approved / rejected 与既有「已补充」，显式排除免审批 auto
    const historyRuns = runs
      .slice(0, -1)
      .filter(
        (run) =>
          run.decision !== 'auto' &&
          (run.decision === 'approved' ||
            run.decision === 'rejected' ||
            (!run.decision && Boolean(run.comment))),
      )
    const historyHtml = historyRuns.length
      ? `<div class="pipeline-history"><div class="pipeline-history-title">历史审批记录</div>${historyRuns
          .map((run, index) => {
            const decisionLabel =
              run.decision === 'rejected' ? '已打回' : run.decision === 'approved' ? '已通过' : '已补充'
            const decisionClass = run.decision === 'rejected' ? 'rejected' : 'approved'
            return `<div class="pipeline-history-item">
              <span class="pipeline-history-index">第 ${index + 1} 轮</span>
              <span class="pipeline-history-decision ${decisionClass}">${decisionLabel}</span>
              <span class="pipeline-history-comment">${escapeHtml(run.comment || '')}</span>
            </div>`
          })
          .join('')}</div>`
      : ''
    const isQuestion = lastRun?.handoff?.kind === 'question'
    const approveLabel = isQuestion ? '仍按需求继续并指派所选人员' : '通过，指派所选人员'
    const assignRadioOptions = buildUserAssignRadioOptions(
      'pipeline-approve-role',
      'data-pipeline-approve-role',
    )
    const approveButtons = isQuestion
      ? `<button class="pipeline-btn primary" type="button" data-pipeline-finish-question>结束本轮（仅答疑）</button>
         <button class="pipeline-btn" type="button" data-pipeline-approve disabled>${escapeHtml(approveLabel)}</button>`
      : `<button class="pipeline-btn primary" type="button" data-pipeline-approve disabled>${escapeHtml(approveLabel)}</button>`
    html = `
      <div class="pipeline-card-head">
        <span class="pipeline-card-role">${escapeHtml(role?.name || roleId)}</span>
        <span class="pipeline-card-badge waiting">待审批 · 第 ${runs.length || 1} 轮提交</span>
        ${isQuestion ? '<span class="pipeline-card-badge info">纯提问</span>' : ''}
      </div>
      <div class="pipeline-card-body">
        ${handoffHtml}
        ${historyHtml}
        <p class="pm-assign-conclusion">指派人员</p>
        <div class="pm-assign-group" role="radiogroup" aria-label="指派人员">${assignRadioOptions}</div>
      </div>
      <div class="pipeline-card-actions">
        ${approveButtons}
        <button class="pipeline-btn primary" type="button" data-pipeline-approve-finish>完成</button>
        <div class="pipeline-reject">
          <textarea class="pipeline-reject-comment" data-pipeline-reject-comment rows="1"
            placeholder="打回意见（必填）：告诉员工要改什么" aria-label="打回意见"></textarea>
          <button class="pipeline-btn danger" type="button" data-pipeline-reject disabled>打回修改</button>
        </div>
        <button class="pipeline-btn danger" type="button" data-pipeline-terminate title="终止本轮需求，不再继续后续角色">终止</button>
      </div>`
  }
  if (html === pipelineCardHtmlCache) return
  pipelineCardHtmlCache = html
  pipelineCardEl.hidden = false
  pipelineCardEl.innerHTML = html
}

// 审批卡片事件：通过 / 打回（意见必填）/ 终止 / 开始 / 打开产物文件
pipelineCardEl?.addEventListener('click', (e) => {
  // 首次指派卡片：【流转】按钮读取用户最终选中的员工并启动该角色
  if (e.target.closest('[data-pipeline-assign-confirm]')) {
    const checked = pipelineCardEl.querySelector('[data-pm-assign-role]:checked')
    if (checked) confirmPmAssignment(checked.value)
    return
  }
  // 审批模式待指派卡片：【确认指派】按钮读取用户选择并启动对应执行员工
  if (e.target.closest('[data-pipeline-user-assign-confirm]')) {
    const checked = pipelineCardEl.querySelector('[data-pipeline-user-assign-role]:checked')
    if (checked) confirmUserAssignment(checked.value)
    return
  }
  if (e.target.closest('[data-pipeline-approve]')) {
    const checked = pipelineCardEl.querySelector('[data-pipeline-approve-role]:checked')
    if (checked) approveCurrentRole(checked.value)
    return
  }
  // 审批卡片【完成】：确认当前提交并结束本轮需求
  if (e.target.closest('[data-pipeline-approve-finish]')) {
    finishApprovalCycle()
    return
  }
  // 完成卡片：【完成】关闭卡片并结束本轮任务
  if (e.target.closest('[data-pipeline-finish]')) {
    finishCompletedCycle()
    return
  }
  if (e.target.closest('[data-pipeline-finish-question]')) {
    finishQuestionCycle()
    return
  }
  if (e.target.closest('[data-pipeline-terminate]')) {
    terminateCurrentCycle()
    return
  }
  if (e.target.closest('[data-pipeline-start]')) {
    startCurrentRole()
    return
  }
  if (e.target.closest('[data-pipeline-reject]')) {
    const box = pipelineCardEl.querySelector('[data-pipeline-reject-comment]')
    if (!rejectCurrentRole(box?.value || '')) box?.focus()
    return
  }
  const fileBtn = e.target.closest('[data-workflow-file]')
  if (fileBtn) openWorkflowFileInVsCode(fileBtn.dataset.workflowFile)
})

pipelineCardEl?.addEventListener('input', (e) => {
  const box = e.target.closest('[data-pipeline-reject-comment]')
  if (!box) return
  const btn = pipelineCardEl.querySelector('[data-pipeline-reject]')
  if (btn) btn.disabled = !box.value.trim()
})

// 首次指派卡片：用户改选员工后解除【流转】按钮的禁用态
pipelineCardEl?.addEventListener('change', (e) => {
  if (e.target.closest('[data-pm-assign-role]')) {
    const btn = pipelineCardEl.querySelector('[data-pipeline-assign-confirm]')
    if (btn) btn.disabled = false
    return
  }
  // 审批模式待指派卡片：选择执行人员后解除【确认指派】禁用态
  if (e.target.closest('[data-pipeline-user-assign-role]')) {
    const btn = pipelineCardEl.querySelector('[data-pipeline-user-assign-confirm]')
    if (btn) btn.disabled = false
    return
  }
  // 审批卡片：选择下一执行人员后解除【通过，指派所选人员】禁用态
  if (e.target.closest('[data-pipeline-approve-role]')) {
    const btn = pipelineCardEl.querySelector('[data-pipeline-approve]')
    if (btn) btn.disabled = false
  }
})

// 步骤条右侧元信息：三选一流程模式 radio（审批模式 / 快速模式 / 极速模式）与来源纠正
workflowMetaEl?.addEventListener('change', (e) => {
  const modeRadio = e.target.closest('[data-pipeline-mode-radio]')
  if (modeRadio) {
    const pipeline = currentPipeline()
    // 本轮运行中时即使 DOM 被改写，也拒绝切换模式并重新渲染锁定态
    if (isPipelineModeLocked(pipeline)) {
      workflowSig = ''
      renderWorkflowStepper()
      return
    }
    // radio 的 value 即三种合法模式之一，同一时刻只有被选中的一项生效
    const mode = normalizePipelineMode(modeRadio.value)
    if (pipeline) {
      // 已有会话（含尚未开始第一轮的新建线程）：写入该会话自己的流水线并持久化
      Object.assign(pipeline, pipelineModeFlags(mode))
      persistPipeline()
    } else {
      // 新会话尚未创建线程：只更新草稿值，发送时再写入流水线
      state.pipelineModeDraft = mode
    }
    workflowSig = ''
    renderWorkflowStepper()
    renderPipelineCard()
    return
  }
  const kind = e.target.closest('[data-pipeline-intake]')
  if (kind) {
    const pipeline = currentPipeline()
    if (pipeline?.intake) {
      pipeline.intake.kind = kind.value
      persistPipeline()
      workflowSig = ''
      renderWorkflowStepper()
    }
  }
})

/**
 * 同步对话流顶部的「步骤面板让位」高度。
 *
 * 面板是绝对定位悬浮在对话流上的毛玻璃卡片，短对话（尤其新会话只有一轮消息）内容高度
 * 不足以滚动，会被面板直接盖住。这里把面板实际占用的高度写入 --workflow-panel-offset，
 * 交给 .conversation 的 padding-top 让位；面板收起或高度变化时按差额补偿 scrollTop，
 * 保证当前阅读位置不跳动。
 */
function syncWorkflowPanelOffset() {
  if (!workflowPanelEl) return
  const panelGap = 12 // 面板底边与首条消息之间保留的呼吸间距（px）
  // 面板隐藏时让位归零；可见时按面板实际底边到对话区顶边的距离计算
  let next = 0
  if (!workflowPanelEl.hidden) {
    const panelBottom = workflowPanelEl.getBoundingClientRect().bottom
    const conversationTop = conversation.getBoundingClientRect().top
    next = Math.max(0, Math.ceil(panelBottom - conversationTop + panelGap))
  }
  if (next === workflowPanelOffset) return
  // 先算差额再改 padding：让位增加多少，scrollTop 就同步加多少，屏幕上的消息位置保持不动
  const delta = next - workflowPanelOffset
  workflowPanelOffset = next
  conversation.style.setProperty('--workflow-panel-offset', `${next}px`)
  if (delta && conversation.scrollHeight > conversation.clientHeight) {
    // 走统一写入入口，避免这次让位补偿触发的 scroll 被当成用户滚动而关掉自动跟随
    writeConversationScrollTop(Math.max(0, conversation.scrollTop + delta))
  }
}

// 渲染展开面板：左列阶段信息、中列动作、右列结果；签名不变时跳过重建，避免流式输出期间反复闪烁
function renderWorkflowPanel() {
  if (!workflowPanelEl || !workflowPanelIsland) return
  const stage = workflowStageById.get(workflowExpandedId)
  if (!stage) {
    // 展开阶段被清空时必须真正隐藏面板：不能只看签名，签名可能已被调用方提前置空
    workflowPanelSig = ''
    workflowPanelEl.hidden = true
    workflowPanelIsland.setContent('')
    // 面板收起后撤销对话流顶部的让位留白
    syncWorkflowPanelOffset()
    return
  }
  const activeOrder = workflowStageById.get(workflowActiveId)?.order ?? 0
  const evidence = collectWorkflowEvidence()
  const actions = (stage.actions || []).map((action) => ({
    text: action,
    done: workflowActionDone(stage, action, activeOrder, evidence),
  }))
  const results = workflowPanelResults(stage, evidence)
  const isActive = stage.id === workflowActiveId
  // 角色流水线状态行：展开阶段所属角色在流水线里的进度（没有流水线时为空）
  const pipeline = currentPipeline()
  const panelRoleId = stageRoleId(stage.id)
  const panelRole = panelRoleId ? roleById.get(panelRoleId) : null
  // 第一栏 skill chips：阶段自带 skill 列表为空时（如 UI设计师）改用该角色当前绑定的 skill，
  // 这样人员页增删绑定后卡片随之变化，不把角色框死在单个 skill 上
  const stageSkills = stage.skills?.length ? stage.skills : panelRole ? roleSkillIds(panelRole) : []
  // 命中态：从整段会话证据计算，非 active 阶段展开时同样保留高亮
  const skillHits = workflowSkillHits(stage, stageSkills)
  // 只有当前活跃角色的卡片受 Cmd/Ctrl + S 控制，避免在其它角色面板上提示无法生效的快捷键
  const panelShortcutTarget = Boolean(panelRoleId && panelRoleId === activeRoleId())
  const panelStatusLabel =
    pipeline && pipeline.cycle > 0 && panelRoleId ? pipelineRoleDisplayLabel(pipeline, panelRoleId) : ''
  const pipelineLine =
    pipeline && pipeline.cycle > 0 && panelRoleId
      ? `角色流水线：${panelRole?.name || panelRoleId}${panelStatusLabel ? ` · ${panelStatusLabel}` : ''}（第 ${pipeline.cycle} 轮需求）`
      : ''
  const sig = [
    stage.id,
    workflowActiveId,
    workflowActiveHit,
    stageSkills.join(','),
    [...skillHits].join(','),
    pipelineLine,
    actions.map((action) => (action.done ? '1' : '0')).join(''),
    results.map((result) => `${result.found ? '1' : '0'}${result.path || result.label}`).join('|'),
  ].join('§')
  if (sig === workflowPanelSig) return
  workflowPanelSig = sig

  const reason = isActive
    ? `自动识别：对话命中「${workflowActiveHit || stage.short}」`
    : activeOrder && stage.order < activeOrder
      ? '已完成（后面的阶段已被对话命中）'
      : '尚未在本次对话中命中'

  workflowPanelEl.hidden = false
  workflowPanelIsland.setContent(`
    <div class="workflow-panel-info">
      <div class="workflow-panel-head">
        <span class="workflow-panel-title">${escapeHtml(stage.title)}</span>
        ${panelShortcutTarget ? '<span class="workflow-panel-shortcut" aria-hidden="true"><kbd>⌘/Ctrl</kbd><span>+</span><kbd>S</kbd></span>' : ''}
        <button class="workflow-panel-close" type="button" data-workflow-close title="${panelShortcutTarget ? '收起面板（⌘/Ctrl + S）' : '收起面板'}" aria-label="收起面板"${panelShortcutTarget ? ' aria-keyshortcuts="Meta+S Control+S"' : ''}>×</button>
      </div>
      <p class="workflow-panel-summary">${escapeHtml(stage.summary || '')}</p>
      <p class="workflow-panel-reason${isActive ? ' active' : ''}">${escapeHtml(reason)}</p>
      ${pipelineLine ? `<p class="workflow-panel-pipeline">${escapeHtml(pipelineLine)}</p>` : ''}
      <div class="workflow-chips">${
        stageSkills.length
          ? stageSkills
              .map((skill) => {
                const hit = skillHits.has(skill)
                return `<span class="workflow-chip${hit ? ' active' : ''}"${hit ? ' title="本轮对话已命中该 skill"' : ''}>${escapeHtml(skill)}</span>`
              })
              .join('')
          : '<span class="workflow-chip" title="在【人员】页给该角色绑定 skill 后会显示在这里">未绑定 skill</span>'
      }</div>
      <div class="workflow-panel-buttons">
        <button class="workflow-mini-btn" type="button" data-workflow-copy-prompt>复制 prompt</button>
      </div>
      ${stage.promptExample ? `<div class="workflow-example" title="${escapeHtml(stage.promptExample)}">${escapeHtml(stage.promptExample)}</div>` : ''}
    </div>
    <div class="workflow-col">
      <div class="workflow-col-title">动作</div>
      ${actions
        .map(
          (action, index) => `
        <div class="workflow-action${action.done ? ' done' : ''}">
          <span class="workflow-check">${action.done ? '✓' : ''}</span>
          <span class="workflow-action-text">${escapeHtml(action.text)}</span>
          ${action.done ? '' : `<button class="workflow-send-btn" type="button" data-workflow-send="${index}" title="把这条动作填进输入框">发送 →</button>`}
        </div>`,
        )
        .join('')}
    </div>
    <div class="workflow-col">
      <div class="workflow-col-title">结果${results.some((result) => result.path) ? '（点击文件用 VS Code 打开）' : ''}</div>
      ${results
        .map((result) => {
          const cls = `workflow-result${result.found ? ' found' : ' dim'}`
          const badge = result.action === 'changes' ? '右侧查看' : result.path ? 'VS Code' : result.found ? '已出现' : '未出现'
          const inner = `
          <span class="workflow-result-name">${result.action === 'changes' ? '📁 ' : result.found ? '📄 ' : ''}${escapeHtml(result.label)}</span>
          <span class="workflow-result-badge">${badge}</span>`
          if (result.action === 'changes') {
            return `<button class="${cls}" type="button" data-workflow-changes title="展开右侧「本次文件变更」栏查看改动">${inner}</button>`
          }
          if (result.path) {
            return `<button class="${cls}" type="button" data-workflow-file="${escapeHtml(result.path)}" title="在 VS Code 中打开">${inner}</button>`
          }
          return `<div class="${cls}"${result.found ? '' : ' aria-disabled="true"'}>${inner}</div>`
        })
        .join('')}
    </div>
  `)
  // React 孤岛渲染完成后面板高度才会稳定，ResizeObserver 会补一次同步；这里先按当前尺寸让位，避免闪一下
  syncWorkflowPanelOffset()
}

// 执行过程中 active 阶段变化时：仅「跟随 active」模式同步切到新 active；
// 用户手动展开其它步骤时保持原内容，直到点回 active 步骤才恢复跟随
function followWorkflowActiveOnChange(prevActiveId) {
  if (!workflowFollowActive || workflowActiveId === prevActiveId) return
  // 流水线已启动时面板跟随当前角色（而不是被动识别的阶段）
  const roleId = activeRoleId()
  if (roleId) {
    // 项目经理没有九阶段面板，展开为空，避免回落显示成被动识别的其它阶段
    workflowExpandedId = stageForRole(roleId) || null
    return
  }
  workflowExpandedId = workflowActiveId || null
}

// 重新识别当前会话的 active 阶段并刷新步骤条与面板
function refreshWorkflowFromConversation() {
  const prevActiveId = workflowActiveId
  const prevActiveHit = workflowActiveHit
  // 只拿最新一轮对话来判定（最后一条用户消息之后的条目），更早的轮次不再干扰当前步骤
  let detected = detectWorkflowFromEntries(latestTurnEntries())
  if (!detected && !workflowActiveId) {
    // 最新一轮没有任何命中、该会话又没有历史步骤时，才回退整段对话兜底（首次打开旧会话的场景）
    detected = detectWorkflowFromEntries(state.items.values())
  }
  // 最新一轮没有命中时保持该会话上一次的步骤（闲聊不清空进度）
  if (detected) {
    workflowActiveId = detected.id
    workflowActiveHit = detected.hit
  }
  // 清空会话（无条目）时回到未命中状态
  if (!state.items.size) {
    workflowActiveId = null
    workflowActiveHit = ''
  }
  followWorkflowActiveOnChange(prevActiveId)
  const activeChanged = workflowActiveId !== prevActiveId || workflowActiveHit !== prevActiveHit
  // 写回当前会话自己的状态：每个会话的对话流各记各的，切走再切回不会串
  if (state.threadId) {
    state.workflowByThread.set(state.threadId, { activeId: workflowActiveId, activeHit: workflowActiveHit })
  }
  renderWorkflowStepper()
  renderWorkflowPanel()
  // 最近记录只在当前步骤变化时重绘；流式正文刷新期间步骤未变就不重复构建同一份列表 HTML
  if (activeChanged) renderRecentList()
  // 关键词结果先上屏，安静 900ms 后再让 AI 判定复核（每轮对话一次）
  scheduleWorkflowAiJudge()
}

// 流式输出期间节流刷新：150ms 内多次条目变化只识别一次
function scheduleWorkflowRefresh() {
  if (workflowTimer) return
  workflowTimer = setTimeout(() => {
    workflowTimer = 0
    refreshWorkflowFromConversation()
  }, 150)
}

// 后台会话（非当前 active 会话）的条目变化：只更新它自己那一条工作流状态，不动当前显示的步骤条
const cachedWorkflowTimers = new Map()
function scheduleCachedWorkflowRefresh(threadId) {
  if (!threadId || threadId === state.threadId) return
  if (cachedWorkflowTimers.has(threadId)) return
  const timer = setTimeout(() => {
    cachedWorkflowTimers.delete(threadId)
    if (threadId === state.threadId) return
    const session = getCachedThreadSession(threadId)
    if (!session) return
    const detected = detectWorkflowFromEntries(session.items.values())
    state.workflowByThread.set(threadId, {
      activeId: detected?.id ?? null,
      activeHit: detected?.hit ?? '',
    })
    // 后台会话识别出步骤后同步最近记录的「当前步骤」列
    renderRecentList()
  }, 200)
  cachedWorkflowTimers.set(threadId, timer)
}

// 新建/清空会话时回到全部未命中的状态，并收起面板
function resetWorkflowForThread() {
  if (workflowTimer) clearTimeout(workflowTimer)
  workflowTimer = 0
  workflowActiveId = null
  workflowActiveHit = ''
  workflowExpandedId = null
  // 新会话回到默认的「跟随 active」模式，后续识别出步骤时默认展开
  workflowFollowActive = true
  workflowSig = ''
  workflowPanelSig = ''
  renderWorkflowStepper()
  renderWorkflowPanel()
  renderPipelineCard()
}

// 点击任意步骤：展开/收起该步骤；展开 active 步骤时进入跟随模式，展开其它步骤时固定在当前步骤
function toggleWorkflowStage(stageId) {
  if (!stageId) return
  const opening = workflowExpandedId !== stageId
  workflowExpandedId = opening ? stageId : null
  workflowFollowActive = opening && stageId === workflowActiveId
  renderWorkflowStepper()
  renderWorkflowPanel()
}

// 切换当前 active 步骤折叠面板的展开/收起（点击 active 步骤与 Cmd/Ctrl + S 共用）
function toggleWorkflowPanelForActive() {
  const roleId = activeRoleId()
  if (roleId) {
    toggleWorkflowRole(roleId)
    return
  }
  if (!workflowActiveId) return
  toggleWorkflowStage(workflowActiveId)
}

// 步骤条点击：任意角色段都可以点一下展开、再点一下收起
workflowTrackEl?.addEventListener('click', (e) => {
  const roleBtn = e.target.closest('[data-workflow-role]')
  if (roleBtn) {
    toggleWorkflowRole(roleBtn.dataset.workflowRole)
    return
  }
  const btn = e.target.closest('[data-workflow-stage]')
  if (!btn) return
  toggleWorkflowStage(btn.dataset.workflowStage)
})

// 面板点击：收起、发送动作到输入框、复制 prompt、点击结果定位文件
workflowPanelEl?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-workflow-close]')) {
    workflowExpandedId = null
    workflowFollowActive = false
    renderWorkflowStepper()
    renderWorkflowPanel()
    return
  }
  const sendBtn = e.target.closest('[data-workflow-send]')
  if (sendBtn) {
    const stage = workflowStageById.get(workflowExpandedId)
    const action = stage?.actions?.[Number(sendBtn.dataset.workflowSend)]
    if (action) fillWorkflowPrompt(action)
    return
  }
  const copyBtn = e.target.closest('[data-workflow-copy-prompt]')
  if (copyBtn) {
    const stage = workflowStageById.get(workflowExpandedId)
    const textToCopy = stage?.promptExample || stage?.title || ''
    if (!textToCopy) return
    let copied = false
    try {
      await navigator.clipboard.writeText(textToCopy)
      copied = true
    } catch {
      // 剪贴板权限不可用时退回把 prompt 填进输入框，用户可直接发送
      fillWorkflowPrompt(textToCopy)
    }
    if (copied && copyBtn.isConnected) {
      copyBtn.textContent = '已复制 ✓'
      clearTimeout(copyBtn._copyTimer)
      copyBtn._copyTimer = setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = '复制 prompt'
      }, 1500)
    }
    return
  }
  const changesBtn = e.target.closest('[data-workflow-changes]')
  if (changesBtn) {
    openWorkflowChanges()
    return
  }
  const fileBtn = e.target.closest('[data-workflow-file]')
  if (fileBtn) {
    const filePath = fileBtn.dataset.workflowFile
    if (filePath) await openWorkflowFileInVsCode(filePath)
  }
})

// 首屏先画出步骤条（全部未命中），后续由对话条目驱动 active
renderWorkflowStepper()

// ---------- 工作流阶段 AI 判定 ----------
// 关键词判定很快但不够准；每轮对话结束后再让一个 ephemeral 判定会话（不落历史、不进侧边栏）复核：
// developerInstructions 用 workflow-stage-judge skill 的规则，turn/start 用 outputSchema 强制输出 JSON，
// 只有 confidence >= 0.6 才覆盖关键词结果；判定失败就保持关键词结果，不影响主流程。
const WORKFLOW_JUDGE_SKILL = 'workflow-stage-judge'
const WORKFLOW_JUDGE_MIN_CONFIDENCE = 0.6
const WORKFLOW_JUDGE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    stage: { type: 'string', enum: [...workflowStages.map((stage) => stage.id), 'none'] },
    confidence: { type: 'number' },
    reason: { type: 'string' },
  },
  required: ['stage', 'confidence'],
  additionalProperties: false,
}

const workflowJudge = {
  threadId: null, // 复用的临时判定线程 id
  skill: '', // workflow-stage-judge 的 skill 正文（读到后缓存）
  timer: 0, // 防抖定时器
  running: false, // 是否正在发起判定
  queued: false, // 运行期间又有新对话，结束后补跑一次
  turnPending: false, // 判定线程上是否有一轮还没跑完（同一线程不能并发 turn/start）
  turnTimer: 0, // 判定超时兜底定时器
  judgedThreadId: null, // 本次判定针对的会话 id：切走会话后结果作废
  lastKey: '', // 上一次判定用的「会话 + 输入」指纹，避免相同内容重复调用
}

// 组装给判定用的「最新一轮」摘要：用户消息 + 助手回复（截断）+ 文件变更 + 命令
function buildWorkflowJudgeInput() {
  const entries = latestTurnEntries()
  const userTexts = []
  const agentTexts = []
  const files = []
  const commands = []
  for (const entry of entries) {
    const item = entry?.item
    if (!item) continue
    if (item.type === 'userMessage') {
      const text = (item.content || [])
        .filter((part) => part?.type === 'text')
        .map((part) => stripRoleContract(part.text))
        .join('\n')
        .trim()
      if (text) userTexts.push(text)
    } else if (item.type === 'agentMessage') {
      const text = (entry.text || item.text || '').trim()
      if (text) agentTexts.push(text)
    } else if (item.type === 'fileChange') {
      for (const change of item.changes || []) if (change?.path) files.push(change.path)
    } else if (item.type === 'commandExecution') {
      if (item.command) commands.push(item.command)
    }
  }
  // 最新一轮没有用户消息（欢迎屏 / 空白会话）不判
  if (!userTexts.length) return ''
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…（截断）` : text)
  const lines = ['请判断下面这轮对话对应的工作流阶段，只输出 JSON。', '']
  lines.push('【用户消息】', clip(userTexts.join('\n---\n'), 1200))
  if (agentTexts.length) lines.push('', '【助手回复】', clip(agentTexts.join('\n---\n'), 800))
  if (files.length) lines.push('', '【文件变更】', [...new Set(files)].slice(0, 40).join('\n'))
  if (commands.length) lines.push('', '【执行命令】', commands.slice(0, 20).map((cmd) => clip(cmd, 160)).join('\n'))
  return lines.join('\n')
}

// 复用同一个 ephemeral 判定线程：首次创建时把 skill 正文作为 developerInstructions 注入
async function ensureWorkflowJudgeThread() {
  if (workflowJudge.threadId) return workflowJudge.threadId
  if (!workflowJudge.skill) {
    try {
      workflowJudge.skill = await client.skillContent(WORKFLOW_JUDGE_SKILL)
    } catch {
      workflowJudge.skill = ''
    }
  }
  // 读不到 skill 就放弃 AI 判定，保持关键词结果
  if (!workflowJudge.skill) return null
  const started = await client.request('thread/start', {
    ephemeral: true,
    cwd: state.cwd || undefined,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    developerInstructions: workflowJudge.skill,
  })
  workflowJudge.threadId = started?.thread?.id || null
  return workflowJudge.threadId
}

// 从判定输出里解析 JSON（兼容被 ```json 包裹或带前后缀文字的情况）
function parseWorkflowJudgeResult(text) {
  const raw = String(text || '').trim()
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const data = JSON.parse(match[0])
    return {
      stage: typeof data.stage === 'string' ? data.stage : 'none',
      confidence: Number.isFinite(Number(data.confidence)) ? Number(data.confidence) : 0,
      reason: typeof data.reason === 'string' ? data.reason : '',
    }
  } catch {
    return null
  }
}

// 判定线程的通知：只关心 turn/completed，取 agentMessage 里的 JSON 结果
function handleWorkflowJudgeNotify(method, params) {
  if (method !== 'turn/completed') return
  workflowJudge.turnPending = false
  clearTimeout(workflowJudge.turnTimer)
  // 判定期间又来了新对话：等这轮结束后再补判一次
  if (workflowJudge.queued) {
    workflowJudge.queued = false
    scheduleWorkflowAiJudge()
  }
  const items = params?.turn?.items || []
  const agentText = [...items].reverse().find((item) => item?.type === 'agentMessage')?.text || ''
  const parsed = parseWorkflowJudgeResult(agentText)
  if (!parsed) return
  // 切走会话后旧判定作废，避免把 A 会话的结果套到 B 上
  if (workflowJudge.judgedThreadId !== state.threadId) return
  const { stage, confidence, reason } = parsed
  // 置信度不足、判定为 none 或非法阶段时保持关键词结果
  if (stage === 'none' || confidence < WORKFLOW_JUDGE_MIN_CONFIDENCE || !workflowStageById.has(stage)) return
  const prevActiveId = workflowActiveId
  workflowActiveId = stage
  workflowActiveHit = `AI：${(reason || stage).slice(0, 48)}`
  followWorkflowActiveOnChange(prevActiveId)
  if (state.threadId) {
    state.workflowByThread.set(state.threadId, { activeId: workflowActiveId, activeHit: workflowActiveHit })
  }
  renderWorkflowStepper()
  renderWorkflowPanel()
  renderRecentList()
}

// 防抖调度：流式输出期间反复刷新只会在安静 900ms 后判一次
function scheduleWorkflowAiJudge() {
  clearTimeout(workflowJudge.timer)
  workflowJudge.timer = setTimeout(() => {
    runWorkflowAiJudge()
  }, 900)
}

async function runWorkflowAiJudge() {
  if (workflowJudge.running || workflowJudge.turnPending) {
    workflowJudge.queued = true
    return
  }
  if (!state.threadId) return
  const input = buildWorkflowJudgeInput()
  if (!input) return
  // 同一会话、同一份输入不重复调用
  const key = `${state.threadId}§${input}`
  if (key === workflowJudge.lastKey) return
  workflowJudge.running = true
  workflowJudge.judgedThreadId = state.threadId
  try {
    const threadId = await ensureWorkflowJudgeThread()
    if (!threadId) return
    workflowJudge.lastKey = key
    workflowJudge.turnPending = true
    // 兜底：判定一轮超过 30s 没回音就释放占用，避免卡死后续判定
    clearTimeout(workflowJudge.turnTimer)
    workflowJudge.turnTimer = setTimeout(() => {
      workflowJudge.turnPending = false
    }, 30000)
    await client.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: input, text_elements: [] }],
      outputSchema: WORKFLOW_JUDGE_OUTPUT_SCHEMA,
    })
  } catch (error) {
    // 临时判定线程可能已失效：丢弃，下次判定重新创建
    workflowJudge.turnPending = false
    clearTimeout(workflowJudge.turnTimer)
    workflowJudge.threadId = null
    workflowJudge.lastKey = ''
    console.warn('[codex] 工作流 AI 判定调用失败：', error)
  } finally {
    workflowJudge.running = false
    if (workflowJudge.queued) {
      workflowJudge.queued = false
      scheduleWorkflowAiJudge()
    }
  }
}

// ---------- item 渲染 ----------
// 按服务端 item id 或发送时生成的 clientId 查找条目：乐观插入的用户气泡由后者与服务端事件对齐
function findItemEntry(item) {
  if (!item) return null
  return state.items.get(item.id) || (item.clientId ? state.items.get(item.clientId) : null)
}

function renderItem(item, { scroll = true, syncChanges = true, animate = true } = {}) {
  // 白名单之外的条目（reasoning、协议新增类型等）不创建任何 DOM，也不进入 state.items
  if (!item || !SUPPORTED_ITEM_TYPES.has(item.type)) return null
  if (findItemEntry(item)) return updateItem(item)
  const entry = { item, turnId: null, el: null, text: '', parts: [], output: '', raf: 0 }
  state.items.set(item.id, entry)

  switch (item.type) {
    case 'userMessage':
      entry.el = renderUserItem(item)
      break
    case 'agentMessage':
      entry.el = renderAgentItem(item)
      break
    case 'commandExecution':
      // 命令卡片从运行中到结束始终保留、原地更新状态，避免卡片出现后又消失把下方内容顶动
      entry.el = renderCommandItem(item)
      break
    case 'fileChange':
      entry.el = renderFileChangeItem(item)
      break
    case 'mcpToolCall':
      entry.el = renderMcpItem(item)
      break
    case 'collabAgentToolCall':
      entry.el = renderCollabItem(item)
      break
    case 'webSearch':
      entry.el = el(`<div class="msg-system">🔎 执行网页搜索</div>`)
      break
    case 'plan':
      entry.el = renderPlanItem(item)
      break
    case 'contextCompaction':
      entry.el = el(`<div class="msg-system">上下文已压缩（compaction）</div>`)
      break
    default:
      entry.el = null
  }

  if (entry.el) {
    // 仅实时插入的工具卡片播放入场动画；历史与缓存回放关闭，避免整屏卡片同时闪动
    if (animate && entry.el.classList.contains('tool-card')) entry.el.classList.add('enter')
    // 命令执行、文件变更与 MCP 工具调用卡片放进同一个网格容器，从左到右排列并自动换行
    if (
      item.type === 'commandExecution' ||
      item.type === 'fileChange' ||
      item.type === 'mcpToolCall' ||
      item.type === 'collabAgentToolCall'
    ) {
      appendToToolGrid(entry.el)
    } else {
      conversation.appendChild(entry.el)
    }
    if (scroll) maybeScroll()
  }
  // 文件变更条目会改变当前会话的变更汇总，实时与历史回放都同步到右侧栏
  // 批量回放历史时由调用方在全部条目渲染完后统一刷新，避免逐条重绘右侧栏
  if (item.type === 'fileChange' && syncChanges) renderFileChanges()
  return entry
}

// 工具小卡片容器（命令执行 / 文件变更 / MCP 调用）：紧跟在对话流末尾时复用，遇到其他消息后重新开一组
function appendToToolGrid(node) {
  let grid = conversation.lastElementChild
  if (!grid?.classList.contains('tool-grid')) {
    grid = el('<div class="tool-grid"></div>')
    conversation.appendChild(grid)
  }
  grid.appendChild(node)
}

/**
 * 渲染用户消息气泡：文本 + 图片。
 * content 与发送给 app-server 的 UserInput 数组同构，历史回放与实时通知共用同一套渲染。
 */
function renderUserItem(item) {
  const node = el(`<div class="msg-user"></div>`)
  fillUserMessage(node, item.content || [])
  return node
}

/**
 * 按 UserInput 数组重建用户气泡内容。
 * image 项（本页粘贴）用 data URL 直接展示；localImage 项（终端 TUI 粘贴）浏览器读不到本机文件，只展示路径。
 */
function fillUserMessage(node, content) {
  // 内容未变化时跳过重建，避免 item/completed 重复触发气泡闪动
  const signature = userContentSignature(content)
  if (node._userContentSignature === signature) return
  node._userContentSignature = signature
  // 清空后重建，供 updateItem 在 item/completed 携带完整内容时复用
  node.innerHTML = ''

  // 文本项合并为一段展示，保持与原先纯文本气泡一致的排版
  // 历史回放的消息里可能带着角色契约隐藏块，展示前剥掉，只留业务指令
  const text = content
    .filter((c) => c.type === 'text')
    .map((c) => stripRoleContract(c.text))
    .join('\n')
  if (text) {
    const textEl = el(`<span class="msg-text"></span>`)
    textEl.textContent = text
    node.appendChild(textEl)
  }

  // 图片项单独成组：优先展示缩略图，无法读取的本地路径退化为占位标签
  const images = content.filter((c) => c.type === 'image' || c.type === 'localImage')
  if (images.length) {
    const imagesEl = el(`<div class="msg-images"></div>`)
    for (const image of images) {
      if (image.type === 'image' && image.url) {
        const img = el(`<img class="msg-image" alt="用户图片" draggable="false" />`)
        // 用属性赋值而非拼 HTML，避免 url 里的引号破坏结构
        img.src = image.url
        imagesEl.appendChild(img)
      } else if (image.type === 'localImage' && image.path) {
        const chip = el(`<span class="msg-image-path"></span>`)
        chip.textContent = `🖼 ${image.path}`
        chip.title = image.path
        imagesEl.appendChild(chip)
      }
    }
    if (imagesEl.children.length) node.appendChild(imagesEl)
  }
  // 隐藏块整段剥掉后没有任何可见内容时隐藏整个气泡，避免露出空气泡
  node.style.display = node.childElementCount ? '' : 'none'
}

// 生成用户消息内容指纹：图片只取 URL 长度与首尾片段，避免反复拼接超长 data URL
function userContentSignature(content) {
  return (content || [])
    .map((part) => {
      if (!part) return ''
      if (part.type === 'text') return `text:${part.text ?? ''}`
      if (part.type === 'image') {
        const url = part.url || ''
        return `image:${url.length}:${url.slice(0, 32)}:${url.slice(-32)}`
      }
      if (part.type === 'localImage') return `localImage:${part.path ?? ''}`
      return `${part.type || 'unknown'}:${part.text ?? part.path ?? ''}`
    })
    .join('\u0000')
}

function renderAgentItem(item) {
  const node = el(`
    <div class="msg-final">
      <span class="final-label">${item.phase === 'commentary' ? 'commentary' : 'final'}</span>
      <div class="markdown"></div>
    </div>`)
  const entry = state.items.get(item.id)
  entry.text = item.text || ''
  entry.md = node.querySelector('.markdown')
  // 流式光标统一由 markActiveTurnStreaming 根据当前 turnId 和完成状态挂载
  scheduleMarkdown(entry)
  return node
}

function renderCommandItem(item) {
  const node = el(`
    <div class="tool-card cmd-card">
      <div class="tool-head">
        <span class="tool-icon exec">$</span>
        <span class="tool-name"></span>
        <span class="tool-status"></span>
      </div>
      <pre class="tool-output"></pre>
    </div>`)
  const entry = state.items.get(item.id)
  // 先挂到 entry 上，后续状态更新才能查到节点；原始命令只留作悬停提示，不在对话流里展示 /bin/zsh ...
  entry.el = node
  entry.nameEl = node.querySelector('.tool-name')
  entry.nameEl.title = item.command || ''
  entry.outputEl = node.querySelector('.tool-output')
  entry.output = item.aggregatedOutput || ''
  initOutputNode(entry)
  node.querySelector('.tool-head').addEventListener('click', () => {
    if (node.classList.toggle('open')) scrollOutputToBottom(entry.outputEl)
  })
  updateCommandStatus(entry)
  return node
}

function renderFileChangeItem(item) {
  const node = el(`
    <div class="tool-card">
      <div class="tool-head">
        <span class="tool-icon patch">±</span>
        <span class="tool-name">文件变更</span>
        <span class="tool-status"></span>
      </div>
      <div class="file-list"></div>
      <pre class="tool-output"></pre>
    </div>`)
  const entry = state.items.get(item.id)
  entry.el = node
  entry.fileList = node.querySelector('.file-list')
  entry.outputEl = node.querySelector('.tool-output')
  entry.output = ''
  initOutputNode(entry)
  node.querySelector('.tool-head').addEventListener('click', () => {
    if (node.classList.toggle('open')) scrollOutputToBottom(entry.outputEl)
  })
  // 文件行用事件委托绑定一次；列表结构不变时只更新节点，点击时始终读取最新 changes
  entry.fileList.addEventListener('click', (e) => {
    const row = e.target.closest('.file-row')
    if (!row || !entry.fileList.contains(row)) return
    const path = row.dataset.path
    // 点击文件路径或 VS Code 按钮：直接跳编辑器查看，不触发展开/收起 diff
    if (e.target.closest('[data-open-vscode], .file-path')) {
      openWorkflowFileInVsCode(path)
      return
    }
    const diffEl = row.nextElementSibling
    const isOpen = row.classList.contains('open')
    row.classList.toggle('open', !isOpen)
    if (diffEl) diffEl.classList.toggle('open', !isOpen)
    if (isOpen) {
      entry.expanded.delete(path)
      return
    }
    entry.expanded.add(path)
    const changes = entry.item.changes || []
    const index = Number(row.dataset.index)
    const change = changes[index]?.path === path ? changes[index] : changes.find((item) => item.path === path)
    if (diffEl && change) renderDiffInto(diffEl, change.diff)
  })
  renderFileList(entry)
  updateFileStatus(entry)
  return node
}

function renderMcpItem(item) {
  const node = el(`
    <div class="tool-card">
      <div class="tool-head">
        <span class="tool-icon read">⚙</span>
        <span class="tool-name"></span>
        <span class="tool-status"></span>
      </div>
      <pre class="tool-output"></pre>
    </div>`)
  const entry = state.items.get(item.id)
  entry.el = node
  node.querySelector('.tool-name').textContent = `${item.server} · ${item.tool}`
  entry.outputEl = node.querySelector('.tool-output')
  entry.output = item.result?.content?.map((c) => c.text ?? '').join('\n') ?? ''
  initOutputNode(entry)
  node.querySelector('.tool-head').addEventListener('click', () => {
    if (node.classList.toggle('open')) scrollOutputToBottom(entry.outputEl)
  })
  updateMcpStatus(entry)
  return node
}

// ---------- Codex multi-agent 协作卡片：父线程派生 / 等待子 agent ----------
// 角色流水线用子 agent 实现四个员工：父线程的 collabAgentToolCall 条目（spawnAgent / wait / …）渲染成工具卡片
const COLLAB_TOOL_LABEL = {
  spawnAgent: '派生 subagent',
  sendInput: '向 subagent 追加指令',
  resumeAgent: '恢复 subagent',
  wait: '等待 subagent',
  closeAgent: '关闭 subagent',
}

// 卡片展开后的输出：子 agent 的 prompt + 各子 agent 的当前状态与最终回复
function collabItemOutput(item) {
  const parts = []
  if (item?.prompt) parts.push(item.prompt)
  for (const [threadId, agentState] of Object.entries(item?.agentsStates || {})) {
    const status = agentState?.status ? `（${agentState.status}）` : ''
    const message = agentState?.message ? `\n${agentState.message}` : ''
    parts.push(`· ${threadId}${status}${message}`)
  }
  return parts.join('\n')
}

function renderCollabItem(item) {
  const node = el(`
    <div class="tool-card">
      <div class="tool-head">
        <span class="tool-icon read">◈</span>
        <span class="tool-name"></span>
        <span class="tool-status"></span>
      </div>
      <pre class="tool-output"></pre>
    </div>`)
  const entry = state.items.get(item.id)
  entry.el = node
  entry.nameEl = node.querySelector('.tool-name')
  entry.outputEl = node.querySelector('.tool-output')
  entry.output = collabItemOutput(item)
  initOutputNode(entry)
  node.querySelector('.tool-head').addEventListener('click', () => {
    if (node.classList.toggle('open')) scrollOutputToBottom(entry.outputEl)
  })
  updateCollabStatus(entry)
  return node
}

// 子 agent 工具调用的状态：运行中红点动画、完成打勾、失败打叉；名字带上目标子 agent 数量
function updateCollabStatus(entry) {
  const item = entry.item || {}
  const toolLabel = COLLAB_TOOL_LABEL[item.tool] || 'subagent 协作'
  const count = item.receiverThreadIds?.length ? ` · ${item.receiverThreadIds.length}` : ''
  const name = `${toolLabel}${count}`
  if (entry.nameEl && entry.nameEl.textContent !== name) entry.nameEl.textContent = name
  if (item.status === 'inProgress') setToolStatus(entry, 'running', '进行中')
  else if (item.status === 'completed') setToolStatus(entry, 'done', '✓')
  else setToolStatus(entry, 'err', '✗')
  if (entry.outputEl) setOutput(entry, collabItemOutput(item))
}

function renderPlanItem(item) {
  const node = el(`
    <details class="thinking plan" open>
      <summary><span class="chevron">▸</span>Plan</summary>
      <div class="thinking-body markdown"></div>
    </details>`)
  const entry = state.items.get(item.id)
  entry.text = item.text || ''
  entry.md = node.querySelector('.markdown')
  scheduleMarkdown(entry)
  return node
}

// ---------- 增量更新 ----------
// 流式更新统一合并到 rAF 刷新，避免每个 token 都触发解析、布局与滚动
const MARKDOWN_MIN_INTERVAL = 100
// 长消息每轮 Markdown 解析和 DOM 同步成本更高，降低刷新频率给滚动留出主线程时间
const MARKDOWN_LONG_TEXT = 20_000
const MARKDOWN_LONG_INTERVAL = 180
const STREAM_PLAIN_TEXT_LIMIT = 60_000
const MAX_MARKDOWN_CHARS = 200_000
const MAX_RENDERED_OUTPUT = 200_000
const FRAME_BUDGET_MS = 10
const dirtyMarkdown = new Set()
const dirtyOutput = new Set()
const dirtyFileLists = new Set()
let fileChangesDirty = false
let changesListSignature = null
let flushRaf = 0
let scrollAfterFlush = false
// 待追加的本轮结束分割线：turn/completed 时先记下，等本帧 UI 刷新和滚动完成后再插入
let pendingDividerTurnId = null

function scheduleFlush() {
  if (flushRaf) return
  flushRaf = requestAnimationFrame(flushUi)
}

// 切换会话时丢弃上一会话尚未刷新的流式任务，避免继续渲染已脱离文档的旧节点
function resetPendingRender() {
  stopAutoScroll()
  pendingDividerTurnId = null
  dirtyMarkdown.clear()
  dirtyOutput.clear()
  dirtyFileLists.clear()
  fileChangesDirty = false
  scrollAfterFlush = false
  if (flushRaf) {
    cancelAnimationFrame(flushRaf)
    flushRaf = 0
  }
}

function formatOutput(text, omitted) {
  if (!omitted) return text
  return `…（已省略前 ${omitted} 个字符）\n${text}`
}

// 命令输出只保留一个文本节点，后续增量用 appendData 追加，避免每个 delta 重建整段文本
function initOutputNode(entry) {
  entry.pendingOutput = ''
  const full = entry.output || ''
  entry.outputOmitted = Math.max(0, full.length - MAX_RENDERED_OUTPUT)
  entry.output = entry.outputOmitted ? full.slice(-MAX_RENDERED_OUTPUT) : full
  entry.outputNode = document.createTextNode('')
  entry.outputEl.replaceChildren(entry.outputNode)
  entry.outputNode.data = formatOutput(entry.output, entry.outputOmitted)
}

// 用已经截断好的输出和省略字数刷新节点，供实时全量输出与缓存恢复共用
function restoreOutput(entry, output, omitted) {
  entry.output = output || ''
  entry.outputOmitted = omitted || 0
  entry.pendingOutput = ''
  if (!entry.outputEl) return
  if (!entry.outputNode) {
    entry.outputNode = document.createTextNode('')
    entry.outputEl.replaceChildren(entry.outputNode)
  }
  const next = formatOutput(entry.output, entry.outputOmitted)
  if (entry.outputNode.data !== next) entry.outputNode.data = next
  scrollOutputToBottom(entry.outputEl)
}

function setOutput(entry, text) {
  const full = text || ''
  const omitted = Math.max(0, full.length - MAX_RENDERED_OUTPUT)
  dirtyOutput.delete(entry)
  restoreOutput(entry, omitted ? full.slice(-MAX_RENDERED_OUTPUT) : full, omitted)
}

// 单帧内按时间预算逐个渲染 Markdown，历史长会话回放时不会把整屏消息挤在同一帧里
function flushUi() {
  flushRaf = 0
  const frameStart = performance.now()
  let changed = scrollAfterFlush
  scrollAfterFlush = false

  // 1. 命令 / MCP 输出：追加增量后统一滚到底部
  const scrolledOutputs = []
  for (const entry of dirtyOutput) {
    dirtyOutput.delete(entry)
    if (!entry.outputEl || !entry.outputNode) continue
    // 所有工具卡片的展开都由用户点击控制，输出到达时不再自动展开，避免高度突然变化
    if (!entry.pendingOutput) continue
    const next = entry.output + entry.pendingOutput
    if (next.length > MAX_RENDERED_OUTPUT) {
      const overflow = next.length - MAX_RENDERED_OUTPUT
      entry.outputOmitted = (entry.outputOmitted || 0) + overflow
      entry.output = next.slice(-MAX_RENDERED_OUTPUT)
      entry.outputNode.data = formatOutput(entry.output, entry.outputOmitted)
    } else {
      entry.output = next
      entry.outputNode.appendData(entry.pendingOutput)
    }
    entry.pendingOutput = ''
    scrolledOutputs.push(entry)
    changed = true
  }

  // 2. Markdown：普通消息流式期间限频到 100ms，长消息放宽到 180ms，并限制单帧渲染数量
  const now = performance.now()
  let renderedMarkdown = 0
  for (const entry of dirtyMarkdown) {
    if (!entry.md || !entry.md.isConnected) {
      dirtyMarkdown.delete(entry)
      continue
    }
    const streaming = entry.md.classList.contains('streaming')
    const force = entry.markdownImmediate
    const minInterval = entry.text.length > MARKDOWN_LONG_TEXT ? MARKDOWN_LONG_INTERVAL : MARKDOWN_MIN_INTERVAL
    if (!force && now - entry.lastMarkdownAt < minInterval) continue
    if (renderedMarkdown && performance.now() - frameStart > FRAME_BUDGET_MS) break

    entry.markdownImmediate = false
    entry.lastMarkdownAt = now
    dirtyMarkdown.delete(entry)
    // 文本与流式状态都没变时不重复解析；即使输入变了，最终 HTML 相同也不重写 DOM
    if (entry.lastMarkdownText === entry.text && entry.lastMarkdownStreaming === streaming) {
      renderedMarkdown++
      continue
    }
    const plain =
      entry.text.length > MAX_MARKDOWN_CHARS || (streaming && entry.text.length > STREAM_PLAIN_TEXT_LIMIT)
    if (plain) {
      // 超长内容降级为纯文本，至少保证界面还能滚动、点击和输入
      if (entry.lastMarkdownPlain !== entry.text) {
        entry.md.textContent = entry.text
        entry.lastMarkdownPlain = entry.text
        entry.lastMarkdownOutput = null
        changed = true
      }
    } else {
      const nextHtml = renderMarkdown(entry.text, { highlight: !streaming, streaming })
      if (entry.lastMarkdownOutput !== nextHtml) {
        // 增量同步 Markdown 节点：文本只变长时原地更新文本节点，避免整块重建造成滚动和排版跳动
        syncHtmlInto(entry.md, nextHtml)
        entry.lastMarkdownOutput = nextHtml
        entry.lastMarkdownPlain = null
        changed = true
      }
    }
    entry.lastMarkdownText = entry.text
    entry.lastMarkdownStreaming = streaming
    renderedMarkdown++
  }

  // 3. 文件变更：patchUpdated 高频到达时每帧只重绘一次，且只渲染已展开的 diff
  if (dirtyFileLists.size) {
    let fileListChanged = false
    for (const entry of dirtyFileLists) {
      if (renderFileList(entry)) fileListChanged = true
    }
    dirtyFileLists.clear()
    if (fileListChanged) changed = true
  }
  if (fileChangesDirty) {
    fileChangesDirty = false
    renderFileChanges()
  }

  // 4. 所有 DOM 写入完成后再统一滚动，避免每个 delta 都强制同步布局
  for (const entry of scrolledOutputs) {
    scrollOutputToBottom(entry.outputEl)
  }
  if (changed) maybeScroll()

  if (dirtyOutput.size || dirtyMarkdown.size || dirtyFileLists.size || fileChangesDirty) {
    scheduleFlush()
  } else {
    // 所有流式内容刷新完成后再插入本轮结束栏，并跟随自动滚动状态展示到底部
    flushPendingTurnDivider()
  }
}

function scheduleMarkdown(entry, immediate = false) {
  if (!entry?.md) return
  if (immediate) entry.markdownImmediate = true
  dirtyMarkdown.add(entry)
  scheduleFlush()
}

function appendDelta(entry, delta, { markdown = false } = {}) {
  if (!entry) return
  entry.text += delta
  if (markdown) {
    scheduleMarkdown(entry)
  } else if (entry.body) {
    entry.body.textContent = entry.text
    scrollAfterFlush = true
    scheduleFlush()
  }
}

function appendOutput(entry, delta) {
  if (!entry?.outputEl) return
  entry.pendingOutput += delta
  // 有实时输出时只追加文本，展开与否由用户点击卡片头部决定
  dirtyOutput.add(entry)
  scheduleFlush()
}

function updateItem(item, turnId = null, { completed = false } = {}) {
  if (!item || !SUPPORTED_ITEM_TYPES.has(item.type)) return null
  const entry = findItemEntry(item)
  if (!entry) {
    const created = renderItem(item)
    if (created) {
      if (turnId) created.turnId = turnId
      if (state.turnActive && !state.turnId && turnId) state.turnId = turnId
      if (completed) {
        created.completed = true
        if (item.type === 'agentMessage') setEntryStreaming(created, false)
      }
      if (state.turnActive) markActiveTurnStreaming()
    }
    // 首次由 updateItem 补渲染的用户消息（如 turn/completed 才带回完整 items）也要补上书签刻度
    if (item.type === 'userMessage') refreshTurnRail()
    return created
  }
  entry.item = item
  if (turnId) entry.turnId = turnId
  if (state.turnActive && !state.turnId && turnId) state.turnId = turnId
  if (completed) entry.completed = true

  switch (item.type) {
    case 'userMessage':
      // 用户消息可能在 item/completed 才带齐图片内容，这里同步重建气泡
      if (entry.el) fillUserMessage(entry.el, item.content || [])
      // 内容变化后刷新书签预览文案（若该消息由 updateItem 首次渲染，也会在这里补上刻度）
      refreshTurnRail()
      break
    case 'agentMessage': {
      entry.text = item.text || entry.text
      // commentary / final 阶段可能随完成事件变化，只同步标签文案，不重建回答节点
      const labelEl = entry.el?.querySelector('.final-label')
      if (labelEl) {
        const label = item.phase === 'commentary' ? 'commentary' : 'final'
        if (labelEl.textContent !== label) labelEl.textContent = label
      }
      // 只有真正完成时才收起光标，重复的 item/started 不应把运行中的光标闪掉
      if (completed) setEntryStreaming(entry, false)
      scheduleMarkdown(entry, true)
      if (state.turnActive) markActiveTurnStreaming()
      break
    }
    case 'commandExecution':
      // 命令卡片始终保留，成功/失败都只原地更新状态与输出，不删除节点造成高度回缩
      if (item.aggregatedOutput) setOutput(entry, item.aggregatedOutput)
      else if (entry.pendingOutput) {
        dirtyOutput.add(entry)
        scheduleFlush()
      }
      updateCommandStatus(entry)
      break
    case 'fileChange':
      renderFileList(entry)
      updateFileStatus(entry)
      renderFileChanges()
      // 文件落盘后重新读取 git 状态，新增文件可能还未进入未提交列表
      scheduleGitRefresh()
      break
    case 'mcpToolCall':
      updateMcpStatus(entry)
      break
    case 'collabAgentToolCall':
      updateCollabStatus(entry)
      break
    case 'plan':
      entry.text = item.text || entry.text
      scheduleMarkdown(entry, true)
      break
  }
  // 命令/文件/MCP 等非 Markdown 条目更新后高度会变化，统一补一次跟随滚动（autoFollow 关闭时内部忽略）
  maybeScroll()
}

// ---------- 状态展示 ----------
function setToolStatus(entry, cls, text) {
  const statusEl = entry.el?.querySelector('.tool-status')
  if (!statusEl) return
  const signature = `${cls}\u0000${text}`
  if (statusEl._statusSignature === signature) return
  statusEl._statusSignature = signature
  const nextClass = `tool-status ${cls}`
  if (statusEl.className !== nextClass) statusEl.className = nextClass
  // 文本未变时不重写 innerHTML，避免里面的 spinner 动画每次从头播放
  if (statusEl.innerHTML !== text) statusEl.innerHTML = text
}

function updateCommandStatus(entry) {
  const { status, exitCode, durationMs } = entry.item
  const duration = durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : ''
  updateCommandName(entry)
  if (status === 'inProgress') {
    // 左侧名称区已有“正在运行”动画，右侧不再重复显示 running
    setToolStatus(entry, 'running', '')
  } else if (status === 'completed' && (exitCode ?? 0) === 0) {
    setToolStatus(entry, 'done', `✓ exit 0${duration}`)
  } else if (status === 'completed' || status === 'failed') {
    setToolStatus(entry, 'err', `✗ exit ${exitCode ?? 1}${duration}`)
  } else {
    setToolStatus(entry, 'err', `已拒绝${duration}`)
  }
}

// 命令条目不展示 /bin/zsh ... 原始命令：运行中用动画表示执行中，结束后回落到通用标签
function updateCommandName(entry) {
  const nameEl = entry.nameEl
  if (!nameEl) return
  if (entry.item.status === 'inProgress') {
    // 已经显示运行动画时不重建节点，避免动画每次更新都从头开始
    if (nameEl.querySelector('.cmd-activity')) return
    nameEl.innerHTML =
      '<span class="cmd-activity" role="status" aria-label="命令运行中"><i></i><i></i><i></i><span class="cmd-activity-text">正在运行</span></span>'
  } else if (nameEl.textContent !== '命令执行') {
    nameEl.textContent = '命令执行'
  }
}

function updateFileStatus(entry) {
  const map = {
    inProgress: ['running', '<span class="spinner"></span>applying'],
    completed: ['done', '✓ applied'],
    failed: ['err', '✗ failed'],
    declined: ['err', '已拒绝'],
  }
  const [cls, text] = map[entry.item.status] || ['done', '']
  setToolStatus(entry, cls, text)
}

function updateMcpStatus(entry) {
  const map = {
    inProgress: ['running', '<span class="spinner"></span>running'],
    completed: ['done', '✓ done'],
    failed: ['err', '✗ failed'],
  }
  const [cls, text] = map[entry.item.status] || ['done', '']
  setToolStatus(entry, cls, text)
}

// 生成文件列表的结构指纹：只有文件顺序或类型变化时才重建节点，diff 增量只更新已展开项
function fileStructureSignature(changes) {
  return (changes || [])
    .map((change) => `${change.kind?.type ?? change.kind ?? 'update'}\u0000${change.path ?? ''}`)
    .join('\u0001')
}

// 文件行右侧「在 VS Code 中打开」小按钮，对话流与右侧文件变更栏共用同一份结构
function vscodeOpenButtonHtml(path) {
  return `<button class="file-vscode-btn" type="button" data-open-vscode="${escapeHtml(path)}" title="在 VS Code 中打开" aria-label="在 VS Code 中打开">
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.5 3.5h-3a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M9.2 2.6h4.2v4.2M13.1 2.9 7.5 8.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  </button>`
}

// 复用已存在的 .file-row / .file-diff，只同步展开状态、索引和已展开的 diff
function syncFileRows(container, changes, expanded) {
  let changed = false
  for (let index = 0; index < changes.length; index++) {
    const change = changes[index]
    const row = container.children[index * 2]
    const diffEl = container.children[index * 2 + 1]
    if (!row || !diffEl) continue
    const shouldOpen = expanded.has(change.path)
    if (row.classList.contains('open') !== shouldOpen) {
      setClassFlag(row, 'open', shouldOpen)
      changed = true
    }
    if (diffEl.classList.contains('open') !== shouldOpen) {
      setClassFlag(diffEl, 'open', shouldOpen)
      changed = true
    }
    const indexText = String(index)
    if (row.dataset.index !== indexText) {
      row.dataset.index = indexText
      changed = true
    }
    if (diffEl.dataset.index !== indexText) {
      diffEl.dataset.index = indexText
      changed = true
    }
    if (shouldOpen && renderDiffInto(diffEl, change.diff)) changed = true
  }
  return changed
}

// 文件列表结构同步可能复用旧的 .file-diff 节点，必须清掉 diff 指纹，避免展开项仍沿用旧内容
function resetDiffTextCache(container) {
  container.querySelectorAll('.file-diff').forEach((node) => {
    node._diffText = null
  })
}

function renderFileList(entry) {
  if (!entry.fileList) return false
  // 记录每个文件行的展开状态，patchUpdated 重建列表后仍能保留已展开的文件
  if (!entry.expanded) entry.expanded = new Set()
  const changes = entry.item.changes || []
  const signature = fileStructureSignature(changes)
  let changed = false
  const needsRebuild =
    entry.fileListSignature !== signature || entry.fileList.children.length !== changes.length * 2
  if (needsRebuild) {
    const html = changes
      .map((change, index) => {
        const kind = change.kind?.type ?? 'update'
        const label = { add: 'A', delete: 'D', update: 'M' }[kind] || 'M'
        const open = entry.expanded.has(change.path) ? ' open' : ''
        return `
          <div class="file-row${open}" data-path="${escapeHtml(change.path)}" data-index="${index}">
            <span class="file-kind ${label.toLowerCase()}">${label}</span>
            <span class="file-path" title="在 VS Code 中打开：${escapeHtml(change.path)}">${escapeHtml(change.path)}</span>
            ${vscodeOpenButtonHtml(change.path)}
            <span class="file-chevron">▸</span>
          </div>
          <div class="file-diff${open}" data-index="${index}"></div>`
      })
      .join('')
    syncHtmlInto(entry.fileList, html)
    resetDiffTextCache(entry.fileList)
    entry.fileListSignature = signature
    changed = true
  }
  // 只填充已展开文件的 diff，收起的文件保持空节点，避免大 diff 白白占用主线程
  if (syncFileRows(entry.fileList, changes, entry.expanded)) changed = true
  return changed
}

// 把 fileChange 返回的路径统一为绝对路径，兼容绝对路径与相对 cwd 的写法
function toAbsolutePath(path) {
  if (!path) return ''
  const raw = path.startsWith('/') ? path : `${state.cwd || ''}/${path}`
  const parts = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

// 当前会话工作目录的未提交文件集合；null 表示无法判断（非 git 仓库或状态尚未返回）
function currentUncommittedFiles() {
  const cwd = state.cwd
  if (!cwd || !Object.hasOwn(state.gitUncommitted, cwd)) return null
  return state.gitUncommitted[cwd]
}

// 比较两个未提交文件集合是否一致（任一为 null 时只认同为 null）
function sameFileSet(a, b) {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  for (const file of a) if (!b.has(file)) return false
  return true
}

/**
 * 汇总当前会话里所有 fileChange 条目的文件变更，只保留尚未提交的文件。
 * 同一路径多次修改时以最后一次的 kind/diff 为准，按首次出现顺序展示。
 * 返回 [{ path, kind, diff }]，供右侧「本次文件变更」侧栏渲染。
 */
function collectSessionFileChanges() {
  const uncommitted = currentUncommittedFiles()
  const byPath = new Map()
  // 遍历已渲染条目，历史回放与实时增量共用同一份数据源
  for (const entry of state.items.values()) {
    const item = entry.item
    if (item?.type !== 'fileChange') continue
    for (const change of item.changes || []) {
      if (!change?.path) continue
      // 只保留尚未提交的文件；非 git 仓库无法判断提交状态时保留全部
      if (uncommitted && !uncommitted.has(toAbsolutePath(change.path))) continue
      byPath.set(change.path, {
        path: change.path,
        kind: change.kind?.type ?? 'update',
        diff: change.diff || '',
      })
    }
  }
  return [...byPath.values()]
}

/**
 * 渲染右侧「本次文件变更」侧栏：文件列表 + 可展开 diff。
 * 复用会话流里的 .file-row / .file-diff 样式与 renderDiffInto，保持展示一致。
 */
function renderFileChanges() {
  const changes = collectSessionFileChanges()
  // 侧栏数量徽标始终显示本会话的未提交文件数（输入框顶部的待提交计数由 renderComposerGit 负责）
  const countText = String(changes.length)
  if (changesCount.textContent !== countText) changesCount.textContent = countText

  // 空状态：没有未提交文件变更时给出可执行提示
  if (!changes.length) {
    if (changesListSignature === 'empty' && changesList.children.length === 1) return false
    syncHtmlKeepingScroll(changesList, '<div class="favorite-empty">暂无未提交的文件变更</div>')
    changesListSignature = 'empty'
    return true
  }

  const signature = fileStructureSignature(changes)
  let changed = false
  const needsRebuild =
    changesListSignature !== signature || changesList.children.length !== changes.length * 2
  if (needsRebuild) {
    // 每个文件一行，用 expandedChanges 保留用户已展开的 diff
    const html = changes
      .map((change, index) => {
        const label = { add: 'A', delete: 'D', update: 'M' }[change.kind] || 'M'
        const open = state.expandedChanges.has(change.path) ? ' open' : ''
        return `
          <div class="file-row${open}" data-change-path="${escapeHtml(change.path)}" data-index="${index}">
            <span class="file-kind ${label.toLowerCase()}">${label}</span>
            <span class="file-path" title="${escapeHtml(change.path)}">${escapeHtml(change.path)}</span>
            ${vscodeOpenButtonHtml(change.path)}
            <span class="file-chevron">▸</span>
          </div>
          <div class="file-diff${open}" data-index="${index}"></div>`
      })
      .join('')
    syncHtmlKeepingScroll(changesList, html)
    resetDiffTextCache(changesList)
    changesListSignature = signature
    changed = true
  }
  // 只渲染已展开文件的 diff；收起项等用户点击展开时再按需渲染
  if (syncFileRows(changesList, changes, state.expandedChanges)) changed = true
  return changed
}

// ---------- 输入框顶部：当前项目分支与文件变更计数 ----------
let branchMenuOpen = false
let branchLoading = false
let branchSwitching = false
let mergeRunning = false
let branchList = []
let branchCurrent = ''
let branchError = ''
// 分支搜索关键字：单独存状态，分支列表重绘时搜索框保持节点与焦点不变
let branchQuery = ''
let pushing = false
let pushFeedbackTimer = 0
const COMMIT_QUICK_PROMPT = 'commit'
const CONTINUE_QUICK_PROMPT = '继续'
// commit / push 快捷按钮防抖：点击后进入冷却期，冷却期内按钮禁用并忽略重复点击，避免连续生效
const GIT_ACTION_DEBOUNCE_MS = 1500
const gitActionLockTimers = { commit: 0, push: 0 }

// 按钮是否处于防抖冷却期（定时器存在即锁定）
function isGitActionLocked(action) {
  return Boolean(gitActionLockTimers[action])
}

// 锁定指定按钮 ms 毫秒，到点后自动解锁并重绘按钮状态
function lockGitAction(action, ms = GIT_ACTION_DEBOUNCE_MS) {
  clearTimeout(gitActionLockTimers[action])
  gitActionLockTimers[action] = setTimeout(() => {
    gitActionLockTimers[action] = 0
    renderComposerGit()
  }, ms)
  renderComposerGit()
}

// 当前项目的 git 状态快照：分支、待推送提交数、待拉取提交数、待提交（未提交）文件数
function currentProjectGit() {
  const cwd = state.cwd
  if (!cwd) {
    return {
      branch: '',
      ahead: 0,
      behind: 0,
      uncommitted: 0,
      isRepo: false,
      conflictCount: 0,
      merging: false,
    }
  }
  const files = state.gitUncommitted[cwd]
  const conflicts = state.gitConflicts[cwd]
  return {
    branch: state.gitBranches[cwd] || '',
    ahead: Number(state.gitAhead[cwd]) || 0,
    behind: Number(state.gitBehind[cwd]) || 0,
    // null 表示非 git 仓库无法统计未提交文件，按 0 展示
    uncommitted: files instanceof Set ? files.size : 0,
    isRepo: files instanceof Set,
    conflictCount: conflicts instanceof Set ? conflicts.size : 0,
    merging: Boolean(state.gitMerging[cwd]),
  }
}

// 输入框顶部状态条：项目名、分支名、文件变更计数，以及 commit / push 快捷按钮状态
function renderComposerGit() {
  // 当前项目名排在分支前面，支持用户自定义项目名；悬停时用 title 补全完整目录
  const cwd = state.cwd || ''
  const projectName = cwd ? projectDisplayName(cwd) : ''
  const hasProject = Boolean(projectName)
  if (composerProjectEl.hidden === hasProject) composerProjectEl.hidden = !hasProject
  // 「+」紧跟项目名展示，没有项目名时一并隐藏
  if (btnComposerNewThread.hidden === hasProject) btnComposerNewThread.hidden = !hasProject
  if (projectName) {
    if (composerProjectEl.textContent !== projectName) composerProjectEl.textContent = projectName
    const projectTitle = `项目目录：${cwd}`
    if (composerProjectEl.title !== projectTitle) composerProjectEl.title = projectTitle
    const projectAria = `当前项目：${projectName}`
    if (composerProjectEl.getAttribute('aria-label') !== projectAria) {
      composerProjectEl.setAttribute('aria-label', projectAria)
    }
  }

  const { branch, ahead, behind, uncommitted, isRepo, conflictCount, merging } =
    currentProjectGit()
  const hasBranch = Boolean(branch)
  if (branchPicker.hidden === hasBranch) branchPicker.hidden = !hasBranch
  if (hasBranch && branchNameEl.textContent !== branch) branchNameEl.textContent = branch
  // 分支按钮上的徽标：有冲突优先显示冲突数量，否则提示合并尚未完成
  const badgeText = conflictCount > 0 ? `冲突 ${conflictCount}` : merging ? '合并中' : ''
  if (badgeText) {
    if (branchConflictBadge.textContent !== badgeText) branchConflictBadge.textContent = badgeText
    if (branchConflictBadge.hidden) branchConflictBadge.hidden = false
  } else if (!branchConflictBadge.hidden) {
    branchConflictBadge.hidden = true
  }
  const branchTitle =
    conflictCount > 0
      ? `存在 ${conflictCount} 个合并冲突，点击处理`
      : merging
        ? '合并尚未完成，点击完成或放弃合并'
        : '切换分支'
  if (btnBranch.title !== branchTitle) btnBranch.title = branchTitle
  const pullText = String(behind)
  if (changesPullCount.textContent !== pullText) changesPullCount.textContent = pullText
  const pushText = String(uncommitted)
  if (changesPushCount.textContent !== pushText) changesPushCount.textContent = pushText
  // 文件变更入口的 tooltip 同时提醒打开/收起快捷键，且保留当前 git 统计
  const title = `文件变更 · 待拉取 ${behind} 个提交 · 待提交 ${uncommitted} 个文件 · ⌘/Ctrl + L 打开/收起`
  if (btnToggleChanges.title !== title) btnToggleChanges.title = title
  const ariaLabel = `文件变更，待拉取 ${behind} 个提交，待提交 ${uncommitted} 个文件`
  if (btnToggleChanges.getAttribute('aria-label') !== ariaLabel) {
    btnToggleChanges.setAttribute('aria-label', ariaLabel)
  }
  // push 仅在工作区干净且存在领先 upstream 的本地提交时可用
  let pushDisabled = true
  let pushTitle = '没有待推送的提交'
  if (!isRepo) {
    pushTitle = '当前项目不是 git 仓库'
  } else if (pushing) {
    pushTitle = '正在执行 git push'
  } else if (isGitActionLocked('push')) {
    pushTitle = 'push 已触发，请稍候'
  } else if (!branch) {
    pushTitle = '当前分支没有待推送的提交'
  } else if (merging) {
    pushTitle = '请先完成当前合并'
  } else if (uncommitted > 0) {
    pushTitle = '请先提交当前更改后再 push'
  } else if (ahead > 0) {
    pushDisabled = false
    pushTitle = `执行 git push（待推送 ${ahead} 个提交）`
  }
  if (btnPush.disabled !== pushDisabled) btnPush.disabled = pushDisabled
  if (btnPush.title !== pushTitle) btnPush.title = pushTitle
  // commit 仅在 git 仓库且存在未提交文件时可用，否则禁用并说明原因
  let commitDisabled = true
  let commitTitle = '没有待提交的更改'
  if (!isRepo) {
    commitTitle = '当前项目不是 git 仓库'
  } else if (uncommitted === 0) {
    commitTitle = '没有待提交的更改'
  } else if (conflictCount > 0) {
    commitTitle = '请先解决合并冲突'
  } else if (merging) {
    commitTitle = '请先完成当前合并'
  } else if (isGitActionLocked('commit')) {
    commitTitle = 'commit 已发送，请稍候'
  } else {
    commitDisabled = false
    commitTitle = '发送 commit 快捷提示词'
  }
  if (btnCommit.disabled !== commitDisabled) btnCommit.disabled = commitDisabled
  if (btnCommit.title !== commitTitle) btnCommit.title = commitTitle
}

// 收起分支选单，恢复按钮的 aria-expanded 与外壳高亮状态
function closeBranchMenu() {
  if (!branchMenuOpen) return
  branchMenuOpen = false
  branchMenu.hidden = true
  branchPicker.classList.remove('open')
  btnBranch.setAttribute('aria-expanded', 'false')
}

// 渲染分支选单列表：加载中、错误提示、按关键字过滤后的本地分支（当前分支带标记）
function renderBranchMenu() {
  if (!branchMenuOpen) return
  if (branchLoading) {
    branchMenuList.innerHTML = '<div class="branch-menu-note">正在读取分支…</div>'
    return
  }
  const keyword = branchQuery.trim().toLowerCase()
  const visibleBranches = keyword
    ? branchList.filter((name) => name.toLowerCase().includes(keyword))
    : branchList
  const items = visibleBranches
    .map((name) => {
      const current = name === branchCurrent
      const disabledAttr = branchSwitching || mergeRunning ? ' disabled' : ''
      return `<div class="branch-row${current ? ' current' : ''}">
          <button class="branch-item${current ? ' current' : ''}" type="button" role="option"
            aria-selected="${current}" data-branch="${escapeHtml(name)}"${disabledAttr}>
            <span class="branch-item-name">${escapeHtml(name)}</span>
            ${current ? '<span class="branch-item-badge">当前</span>' : ''}
          </button>
          ${
            current
              ? ''
              : `<button class="branch-merge-btn" type="button" data-merge-branch="${escapeHtml(name)}"
                  title="将 ${escapeHtml(name)} 合并到当前分支" aria-label="将 ${escapeHtml(name)} 合并到当前分支"${disabledAttr}>merge</button>`
          }
        </div>`
    })
    .join('')
  const errorHtml = branchError
    ? `<div class="branch-menu-note error">${escapeHtml(branchError)}</div>`
    : ''
  const emptyText = branchList.length ? '没有匹配的分支' : '暂无本地分支'
  branchMenuList.innerHTML = errorHtml + (items || `<div class="branch-menu-note">${emptyText}</div>`)
}

// 通过服务端读取当前项目的本地分支列表与当前分支
async function loadBranchList() {
  const cwd = state.cwd
  if (!cwd) return
  branchLoading = true
  branchError = ''
  renderBranchMenu()
  try {
    const res = await client.gitRequest('branches', { cwd })
    if (state.cwd !== cwd) return
    branchList = Array.isArray(res?.branches) ? res.branches : []
    branchCurrent = res?.current || state.gitBranches[cwd] || ''
  } catch (error) {
    if (state.cwd !== cwd) return
    branchError = error?.message || '读取分支失败'
  } finally {
    if (state.cwd === cwd) {
      branchLoading = false
      renderBranchMenu()
    }
  }
}

// 打开分支选单并拉取分支列表
async function openBranchMenu() {
  if (branchMenuOpen || !state.cwd) return
  branchMenuOpen = true
  branchError = ''
  branchQuery = ''
  branchSearchInput.value = ''
  branchMenu.hidden = false
  branchPicker.classList.add('open')
  btnBranch.setAttribute('aria-expanded', 'true')
  // 打开即聚焦搜索框，直接键入即可过滤分支
  branchSearchInput.focus()
  await loadBranchList()
}

// 切换到指定分支：成功后同步本地状态、收起选单，并立即重读 git 状态刷新计数
async function switchBranch(name) {
  const cwd = state.cwd
  if (!cwd || !name || branchSwitching || mergeRunning) return
  branchSwitching = true
  branchError = ''
  renderBranchMenu()
  try {
    const res = await client.gitRequest('checkout', { cwd, branch: name })
    const nextBranch = res?.branch || name
    if (state.cwd === cwd) state.gitBranches[cwd] = nextBranch
    branchSwitching = false
    closeBranchMenu()
    renderComposerGit()
    renderThreadList()
    // 切换后立即重读一次 git 状态，刷新待拉取与未提交计数（新增未跟踪文件不改 .git）
    scheduleGitRefresh(0)
  } catch (error) {
    branchSwitching = false
    branchError = error?.message || '切换分支失败'
    renderBranchMenu()
  }
}

// 将指定本地分支合并到当前分支；产生冲突时不关闭流程，改为打开冲突解决弹窗
async function mergeBranch(name) {
  const cwd = state.cwd
  if (!cwd || !name || mergeRunning || branchSwitching) return
  mergeRunning = true
  branchError = ''
  renderBranchMenu()
  try {
    const res = await client.gitRequest('merge', { cwd, branch: name })
    mergeRunning = false
    closeBranchMenu()
    state.gitConflicts[cwd] = Array.isArray(res?.conflicts) ? new Set(res.conflicts) : new Set()
    state.gitMerging[cwd] = Boolean(res?.merging)
    renderComposerGit()
    // 合并成功后尽快刷新待推送 / 待提交计数
    scheduleGitRefresh(0)
    if (res?.conflicts?.length || res?.merging) {
      openConflictModal(cwd, { incoming: name })
    }
  } catch (error) {
    mergeRunning = false
    branchError = error?.message || '合并分支失败'
    renderBranchMenu()
  }
}

// ---------- 合并冲突解决弹窗 ----------
let conflictModal = null // { cwd, incomingBranch, busy, error, confirmAbort }

// 把冲突文件绝对路径转成仓库内相对路径，便于在弹窗中展示
function conflictDisplayPath(file, root) {
  if (root && file.startsWith(`${root}/`)) return file.slice(root.length + 1)
  return file
}

// 采集指定项目的冲突文件与合并状态
function currentProjectConflicts(cwd = state.cwd) {
  const files = cwd ? state.gitConflicts[cwd] : null
  return {
    files: files instanceof Set ? [...files] : [],
    merging: cwd ? Boolean(state.gitMerging[cwd]) : false,
    root: cwd ? state.gitRoots[cwd] || '' : '',
  }
}

// 弹窗根节点被审批弹窗占用时不抢占，避免覆盖 Codex 正在等待确认的操作
function hasForeignModal() {
  const modal = modalRoot.querySelector('.modal')
  return Boolean(modal && !modal.classList.contains('conflict-modal'))
}

// 打开合并冲突弹窗；incomingBranch 仅在刚发起 merge 时传入，刷新后仍可从 git 状态重建列表
function openConflictModal(cwd, extra = {}) {
  if (!cwd || hasForeignModal()) return
  const { files, merging } = currentProjectConflicts(cwd)
  if (!files.length && !merging) return
  conflictModal = {
    cwd,
    incomingBranch: extra.incoming || '',
    busy: null,
    error: '',
    confirmAbort: false,
  }
  renderConflictModal()
}

function renderConflictModal() {
  const session = conflictModal
  if (!session) return
  const { files, merging, root } = currentProjectConflicts(session.cwd)
  if (!files.length && !merging) {
    conflictModal = null
    if (modalRoot.querySelector('.conflict-modal')) closeModal()
    return
  }
  if (hasForeignModal()) return
  const branch = state.gitBranches[session.cwd] || ''
  const incoming = session.incomingBranch
  const branchLabel = branch || '当前分支'
  const incomingLabel = incoming || '合入分支'
  const heading = incoming ? `将 ${incoming} 合并到 ${branchLabel}` : '合并冲突'
  const busy = Boolean(session.busy)
  const rows = files
    .map((file) => {
      const display = conflictDisplayPath(file, root)
      const busyStrategy = session.busy?.file === file ? session.busy.strategy : ''
      const label = (strategy, text) => (busyStrategy === strategy ? `${text}中…` : text)
      return `
        <div class="conflict-row" data-conflict-file="${escapeHtml(file)}">
          <span class="file-kind conflict" title="存在冲突">!</span>
          <span class="conflict-path" title="${escapeHtml(display)}">${escapeHtml(display)}</span>
          <div class="conflict-actions">
            <button class="btn-conflict ours" type="button" data-strategy="ours"${busy ? ' disabled' : ''}
              title="使用 ${escapeHtml(branchLabel)} 的版本">${label('ours', '使用当前')}</button>
            <button class="btn-conflict theirs" type="button" data-strategy="theirs"${busy ? ' disabled' : ''}
              title="使用 ${escapeHtml(incomingLabel)} 的版本">${label('theirs', '使用合入')}</button>
            <button class="btn-conflict both" type="button" data-strategy="both"${busy ? ' disabled' : ''}
              title="保留双方改动（融合）">${label('both', '融合')}</button>
          </div>
        </div>`
    })
    .join('')
  const summary = files.length
    ? `<div class="conflict-summary">${files.length} 个冲突文件。「使用当前」保留 ${escapeHtml(branchLabel)} 的版本，「使用合入」采用 ${escapeHtml(incomingLabel)} 的版本，「融合」保留双方改动。</div>
       <div class="conflict-list">${rows}</div>`
    : '<div class="conflict-done">✓ 所有冲突已解决，可以完成合并。</div>'
  const errorHtml = session.error
    ? `<div class="conflict-error">${escapeHtml(session.error)}</div>`
    : ''
  const actions = `
    <div class="modal-actions">
      <button class="btn-modal" type="button" data-conflict-action="close"${busy ? ' disabled' : ''}>稍后处理</button>
      <button class="btn-modal danger" type="button" data-conflict-action="abort"${busy ? ' disabled' : ''}>
        ${session.confirmAbort ? '再次点击确认放弃' : '放弃合并'}
      </button>
      ${
        !files.length && merging
          ? `<button class="btn-modal primary" type="button" data-conflict-action="finish"${busy ? ' disabled' : ''}>
              ${session.busy?.action === 'finish' ? '完成中…' : '完成合并'}
            </button>`
          : ''
      }
    </div>`
  const modal = openModal(`
    <div class="modal-title">${escapeHtml(heading)}</div>
    ${summary}
    ${errorHtml}
    ${actions}`)
  modal.classList.add('conflict-modal')

  modal.querySelectorAll('[data-conflict-file]').forEach((row) => {
    const file = row.dataset.conflictFile
    row.querySelectorAll('[data-strategy]').forEach((btn) => {
      btn.addEventListener('click', () => resolveConflictFile(file, btn.dataset.strategy))
    })
  })
  modal.querySelector('[data-conflict-action="close"]')?.addEventListener('click', () => {
    if (conflictModal?.busy) return
    conflictModal = null
    closeModal()
  })
  modal.querySelector('[data-conflict-action="abort"]')?.addEventListener('click', () => {
    if (!conflictModal || conflictModal.busy) return
    // 放弃合并会丢弃已经做出的冲突选择，需要二次点击确认
    if (!conflictModal.confirmAbort) {
      conflictModal.confirmAbort = true
      renderConflictModal()
      return
    }
    abortConflictMerge()
  })
  modal.querySelector('[data-conflict-action="finish"]')?.addEventListener('click', finishConflictMerge)
}

// 对单个冲突文件应用解决方式，并同步剩余冲突列表；请求期间锁定按钮避免重复提交
async function resolveConflictFile(file, strategy) {
  const session = conflictModal
  if (!session || session.busy) return
  session.busy = { file, strategy }
  session.error = ''
  session.confirmAbort = false
  renderConflictModal()
  try {
    const res = await client.gitRequest('resolve-conflict', {
      cwd: session.cwd,
      file,
      strategy,
    })
    if (conflictModal !== session) return
    session.busy = null
    state.gitConflicts[session.cwd] = Array.isArray(res?.conflicts) ? new Set(res.conflicts) : new Set()
    state.gitMerging[session.cwd] = Boolean(res?.merging)
    renderComposerGit()
    if (state.cwd === session.cwd) renderFileChanges()
    scheduleGitRefresh(0)
    renderConflictModal()
  } catch (error) {
    if (conflictModal !== session) return
    session.busy = null
    session.error = error?.message || '解决冲突失败'
    renderConflictModal()
  }
}

// 完成合并 / 放弃合并共用同一套请求与收尾逻辑
async function submitMergeAction(action, fallbackError) {
  const session = conflictModal
  if (!session || session.busy) return
  session.busy = { action }
  session.error = ''
  session.confirmAbort = false
  renderConflictModal()
  try {
    await client.gitRequest(action, { cwd: session.cwd })
    if (conflictModal !== session) return
    conflictModal = null
    if (modalRoot.querySelector('.conflict-modal')) closeModal()
    state.gitConflicts[session.cwd] = new Set()
    state.gitMerging[session.cwd] = false
    renderComposerGit()
    if (state.cwd === session.cwd) renderFileChanges()
    scheduleGitRefresh(0)
  } catch (error) {
    if (conflictModal !== session) return
    session.busy = null
    session.error = error?.message || fallbackError
    renderConflictModal()
  }
}

function finishConflictMerge() {
  return submitMergeAction('finish-merge', '完成合并失败')
}

function abortConflictMerge() {
  return submitMergeAction('abort-merge', '放弃合并失败')
}

// 输入框顶部 push 快捷操作：执行 git push，期间禁用按钮避免重复触发
async function pushCurrentProject() {
  const cwd = state.cwd
  // 防抖：正在 push 或处于冷却期时直接忽略，避免连点重复触发
  if (!cwd || pushing || isGitActionLocked('push')) return
  pushing = true
  lockGitAction('push')
  clearTimeout(pushFeedbackTimer)
  btnPush.textContent = 'pushing…'
  btnPush.setAttribute('aria-busy', 'true')
  renderComposerGit()
  try {
    await client.gitRequest('push', { cwd })
    btnPush.textContent = 'pushed'
    pushFeedbackTimer = setTimeout(() => {
      pushFeedbackTimer = 0
      btnPush.textContent = 'push'
    }, 1500)
    scheduleGitRefresh(0)
  } catch (error) {
    btnPush.textContent = 'push'
    appendError(error?.message || 'git push 失败')
  } finally {
    pushing = false
    btnPush.removeAttribute('aria-busy')
    // 请求结束后重新开始冷却：反馈期间按钮保持禁用，避免立刻再次 push
    lockGitAction('push')
  }
}

// 把 unified diff 文本渲染成带高亮的行（+ 新增 / - 删除 / @@ 块头）
function renderDiffInto(el, diff) {
  if (!el) return false
  const text = diff || ''
  if (el._diffText === text) return false
  el._diffText = text
  if (!text) {
    syncHtmlKeepingScroll(el, '<div class="dl dim">（diff 尚未到达）</div>')
    return true
  }
  const html = text
    .replace(/\n+$/, '')
    .split('\n')
    .map((line) => {
      let cls = ''
      if (line.startsWith('+++') || line.startsWith('---')) cls = 'head'
      else if (line.startsWith('@@')) cls = 'hunk'
      else if (line.startsWith('+')) cls = 'add'
      else if (line.startsWith('-')) cls = 'del'
      return `<div class="dl ${cls}">${escapeHtml(line || ' ')}</div>`
    })
    .join('')
  syncHtmlKeepingScroll(el, html)
  return true
}

// ---------- 会话缓存 ----------
// 当前会话使用实时 DOM；切走后把数据留在内存缓存里，后台通知只更新缓存、不碰 DOM
function createThreadSession() {
  return {
    items: new Map(),
    finishedTurns: new Set(),
    expandedChanges: new Set(),
    turnActive: false,
    turnId: null,
    tokenUsage: null,
  }
}

function getCachedThreadSession(threadId) {
  return threadId ? state.threadSessions.get(threadId) || null : null
}

// 登记子 agent 线程归属：只记录父子关系与派生它的父线程回合，已有的非空字段不被覆盖
function registerSubagentThread(childId, parentId, turnId = null) {
  if (!childId || !parentId || childId === parentId) return
  const existing = state.subagentThreads.get(childId)
  if (existing) {
    if (!existing.parentId && parentId) existing.parentId = parentId
    if (!existing.turnId && turnId) existing.turnId = turnId
    return
  }
  state.subagentThreads.set(childId, { parentId, turnId: turnId || null })
}

// 父线程的 collabAgentToolCall（spawnAgent / wait …）带 receiverThreadIds：
// 记下这些子 agent 线程属于当前线程本轮，后续它们的通知才能并入父线程的工作流证据
function registerCollabSubagentThreads(threadId, item, turnId = null) {
  if (item?.type !== 'collabAgentToolCall' || !item.receiverThreadIds?.length) return
  const parentId = item.senderThreadId || threadId
  if (!parentId) return
  for (const childId of item.receiverThreadIds) registerSubagentThread(childId, parentId, turnId)
}

// 按需为子 agent 线程建缓存：子 agent 不进侧边栏，只把条目留给父线程的工作流证据读取
function getSubagentSession(threadId) {
  if (!threadId || !state.subagentThreads.has(threadId)) return null
  let session = state.subagentSessions.get(threadId)
  if (!session) {
    session = createThreadSession()
    state.subagentSessions.set(threadId, session)
  }
  return session
}

// 通知写入的缓存目标：后台会话走 threadSessions，子 agent 线程走 subagentSessions
function getNotifyCacheSession(threadId) {
  return getCachedThreadSession(threadId) || getSubagentSession(threadId)
}

// 某线程派生出来的全部子 agent 会话（含子 agent 再派生的孙线程），按父子关系递归收集
function subagentSessionsOf(threadId) {
  if (!threadId || !state.subagentThreads.size) return []
  const visited = new Set([threadId])
  const sessions = []
  let changed = true
  while (changed) {
    changed = false
    for (const [childId, info] of state.subagentThreads) {
      if (visited.has(childId) || !visited.has(info.parentId)) continue
      visited.add(childId)
      changed = true
      const session = state.subagentSessions.get(childId)
      if (session) sessions.push(session)
    }
  }
  return sessions
}

// 会话被删除 / 切换 profile 时顺手清掉它派生的子 agent 登记与缓存，避免旧线程数据长期滞留
function forgetSubagentThreadsOf(threadId) {
  for (const [childId, info] of [...state.subagentThreads]) {
    if (info.parentId !== threadId) continue
    state.subagentThreads.delete(childId)
    state.subagentSessions.delete(childId)
  }
}

// 切走前把当前 DOM 对应的数据快照到缓存，包含尚未刷新的输出增量
function snapshotCurrentThread() {
  if (!state.threadId) return
  let session = getCachedThreadSession(state.threadId)
  if (!session) {
    session = createThreadSession()
    state.threadSessions.set(state.threadId, session)
  }

  const items = new Map()
  for (const [id, entry] of state.items) {
    items.set(id, {
      item: entry.item,
      turnId: entry.turnId || null,
      text: entry.text || '',
      output: entry.output || '',
      outputOmitted: entry.outputOmitted || 0,
      pendingOutput: entry.pendingOutput || '',
      expanded: new Set(entry.expanded || []),
      completed: Boolean(entry.completed),
    })
  }
  session.items = items
  session.finishedTurns = new Set(state.finishedTurns)
  session.expandedChanges = new Set(state.expandedChanges)
  session.turnActive = state.turnActive
  session.turnId = state.turnId
  session.tokenUsage = state.tokenUsage
}

function normalizeCachedOutput(cached) {
  if (!cached.pendingOutput) return
  const next = cached.output + cached.pendingOutput
  cached.pendingOutput = ''
  if (next.length > MAX_RENDERED_OUTPUT) {
    cached.outputOmitted += next.length - MAX_RENDERED_OUTPUT
    cached.output = next.slice(-MAX_RENDERED_OUTPUT)
  } else {
    cached.output = next
  }
}

function setCachedOutput(cached, text) {
  const full = text || ''
  cached.outputOmitted = Math.max(0, full.length - MAX_RENDERED_OUTPUT)
  cached.output = cached.outputOmitted ? full.slice(-MAX_RENDERED_OUTPUT) : full
  cached.pendingOutput = ''
}

function cachedOutputLength(cached) {
  return (cached.output?.length || 0) + (cached.outputOmitted || 0) + (cached.pendingOutput?.length || 0)
}

function createCachedItem(item, turnId = null) {
  const cached = {
    item,
    turnId: turnId || null,
    text: item.type === 'agentMessage' || item.type === 'plan' ? item.text || '' : '',
    output: '',
    outputOmitted: 0,
    pendingOutput: '',
    expanded: new Set(),
    completed: false,
  }
  if (item.type === 'commandExecution' && item.aggregatedOutput) {
    setCachedOutput(cached, item.aggregatedOutput)
  } else if (item.type === 'mcpToolCall') {
    const output = item.result?.content?.map((c) => c.text ?? '').join('\n')
    if (output) setCachedOutput(cached, output)
  }
  return cached
}

// item/completed 与 turn/completed 会带来更完整的字段，但空文本不能覆盖已流式累积的内容
function updateCachedItem(cached, item) {
  cached.item = item
  // 只接受更完整的内容，避免 summary 或空字段把切走前的流式文本截短
  if ((item.type === 'agentMessage' || item.type === 'plan') && item.text?.length >= cached.text.length) {
    cached.text = item.text
  } else if (item.type === 'commandExecution' && item.aggregatedOutput?.length >= cachedOutputLength(cached)) {
    setCachedOutput(cached, item.aggregatedOutput)
  } else if (item.type === 'mcpToolCall') {
    const output = item.result?.content?.map((c) => c.text ?? '').join('\n')
    if (output?.length >= cachedOutputLength(cached)) setCachedOutput(cached, output)
  }
}

// 与实时条目相同，按 id 或发送时的 clientId 命中缓存，避免乐观用户气泡切走后被服务端回包重复追加
function findCachedItem(session, item) {
  if (!session || !item) return null
  return session.items.get(item.id) || (item.clientId ? session.items.get(item.clientId) : null)
}

function cacheItemStarted(threadId, turnId, item) {
  if (!item || !SUPPORTED_ITEM_TYPES.has(item.type)) return
  const session = getNotifyCacheSession(threadId)
  if (!session) return
  const existing = findCachedItem(session, item)
  if (existing) {
    if (turnId) existing.turnId = turnId
    updateCachedItem(existing, item)
    return
  }
  session.items.set(item.id, createCachedItem(item, turnId))
}

function cacheItemCompleted(threadId, turnId, item) {
  if (!item || !SUPPORTED_ITEM_TYPES.has(item.type)) return
  const session = getNotifyCacheSession(threadId)
  if (!session) return
  const existing = findCachedItem(session, item)
  if (!existing) {
    const cached = createCachedItem(item, turnId)
    cached.completed = true
    session.items.set(item.id, cached)
    return
  }
  if (turnId) existing.turnId = turnId
  existing.completed = true
  updateCachedItem(existing, item)
}

function appendCachedText(threadId, itemId, delta, type, turnId) {
  const session = getNotifyCacheSession(threadId)
  if (!session || !delta) return
  let cached = session.items.get(itemId)
  if (!cached) {
    const item =
      type === 'plan'
        ? { type: 'plan', id: itemId, text: '' }
        : { type: 'agentMessage', id: itemId, text: '', phase: null, memoryCitation: null }
    cached = createCachedItem(item, turnId)
    session.items.set(itemId, cached)
  }
  cached.text += delta
}

function appendCachedOutput(threadId, itemId, delta) {
  const cached = getNotifyCacheSession(threadId)?.items.get(itemId)
  if (!cached || !delta) return
  cached.pendingOutput += delta
}

function cachePatchUpdated(threadId, itemId, changes) {
  const cached = getNotifyCacheSession(threadId)?.items.get(itemId)
  if (!cached) return
  cached.item = { ...cached.item, changes }
}

function cacheTurnStarted(threadId, turnId) {
  const session = getNotifyCacheSession(threadId)
  if (!session) return
  session.turnActive = true
  session.turnId = turnId || null
}

function cacheTurnCompleted(threadId, turn) {
  const session = getNotifyCacheSession(threadId)
  if (!session) return
  const turnId = turn?.id || null
  for (const item of turn?.items ?? []) cacheItemCompleted(threadId, turnId, item)
  if (turnId) session.finishedTurns.add(turnId)
  session.turnActive = false
  session.turnId = null
}

function cacheThreadStatus(threadId, status) {
  const session = getNotifyCacheSession(threadId)
  if (!session) return
  session.turnActive = status?.type === 'active'
  if (!session.turnActive) session.turnId = null
}

function cacheTokenUsage(threadId, tokenUsage) {
  const session = getNotifyCacheSession(threadId)
  if (session) session.tokenUsage = tokenUsage || null
}

// 从缓存条目重建一条消息：先把流式文本同步给渲染函数，再补回输出与展开状态
function renderCachedItem(cached) {
  if (!cached?.item || !SUPPORTED_ITEM_TYPES.has(cached.item.type)) return null
  // 渲染时用浅拷贝，避免把流式文本回写到共享的缓存对象上
  const item = { ...cached.item }
  if (item.type === 'agentMessage' || item.type === 'plan') {
    item.text = cached.text || item.text || ''
  }
  // 批量回放期间不逐条滚动和刷新文件变更栏，由调用方统一处理
  const entry = renderItem(item, { scroll: false, syncChanges: false, animate: false })
  if (!entry) return null
  entry.turnId = cached.turnId || null
  entry.completed = Boolean(cached.completed)
  if (item.type === 'agentMessage' && entry.completed) setEntryStreaming(entry, false)
  if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
    normalizeCachedOutput(cached)
    restoreOutput(entry, cached.output, cached.outputOmitted)
  }
  if (item.type === 'fileChange') {
    entry.expanded = new Set(cached.expanded || [])
    renderFileList(entry)
  }
  return entry
}

// 按缓存顺序重建对话流，并在后台已完成的轮次末尾补回结束分割线
function renderCachedThreadSession(session) {
  const cachedItems = [...session.items.values()].filter(
    (cached) => cached?.item && SUPPORTED_ITEM_TYPES.has(cached.item.type),
  )
  for (let i = 0; i < cachedItems.length; i++) {
    renderCachedItem(cachedItems[i])
    const turnId = cachedItems[i].turnId
    const nextTurnId = cachedItems[i + 1]?.turnId
    if (turnId && session.finishedTurns.has(turnId) && nextTurnId !== turnId) {
      appendTurnDivider(turnId, { scroll: false })
    }
  }
  // 已完成但没有条目的轮次也记入去重集合，避免重复收到 turn/completed 时再补线
  for (const turnId of session.finishedTurns) {
    if (!state.finishedTurns.has(turnId)) state.finishedTurns.add(turnId)
  }
  // 重建后统一按当前 turn 状态恢复唯一的光标归属
  markActiveTurnStreaming()
}

// ---------- 通知分发 ----------
// 子 agent 线程通知里会影响父线程工作流证据（动作 / 结果勾选）的方法
const SUBAGENT_EVIDENCE_METHODS = new Set([
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/fileChange/patchUpdated',
  'item/plan/delta',
  'turn/completed',
])

function handleNotify(method, params) {
  const threadId = params?.threadId
  const isCurrent = !threadId || threadId === state.threadId
  // AI 判定线程是 ephemeral 的：它的通知不进入会话流 / 缓存，只用来读取判定结果
  if (threadId && threadId === workflowJudge.threadId) {
    handleWorkflowJudgeNotify(method, params)
    return
  }
  // 子 agent 线程（父线程派生的子线程）：不进侧边栏，活动只并入父线程的工作流证据
  const subagent = threadId ? state.subagentThreads.get(threadId) : null
  // 后台会话的条目变化只更新它自己那条对话流的工作流状态，不影响当前显示的步骤条
  if (!isCurrent && !subagent) scheduleCachedWorkflowRefresh(threadId)

  switch (method) {
    case 'item/started': {
      const item = params.item
      // 白名单之外的协议类型（reasoning、hookPrompt、subAgentActivity 等）不渲染、不缓存
      if (!item || !SUPPORTED_ITEM_TYPES.has(item.type)) break
      registerCollabSubagentThreads(threadId, item, params.turnId)
      if (isCurrent) {
        // 通知里的 turnId 比 turn/start 响应更早到达时，先补上当前 turnId 再挂光标
        if (state.turnActive && !state.turnId && params.turnId) state.turnId = params.turnId
        // 服务端可能延迟回推用户消息；先按 clientId 找回乐观气泡并同步 turnId，避免重复插入
        const existing = findItemEntry(item)
        if (existing && params.turnId) existing.turnId = params.turnId
        const entry = renderItem(item)
        if (entry && params.turnId) entry.turnId = params.turnId
        // 实时到达的用户消息会新增一轮，立即补一个书签刻度
        if (item.type === 'userMessage') refreshTurnRail()
        // 新的 agent 条目或 turnId 补齐后，统一重算唯一的光标归属
        if (state.turnActive) markActiveTurnStreaming()
        // 新条目可能命中工作流识别关键词，节流重算当前阶段
        scheduleWorkflowRefresh()
      } else {
        cacheItemStarted(threadId, params.turnId, item)
      }
      break
    }
    case 'item/completed':
      registerCollabSubagentThreads(threadId, params.item, params.turnId)
      if (isCurrent) {
        updateItem(params.item, params.turnId, { completed: true })
        scheduleWorkflowRefresh()
      } else cacheItemCompleted(threadId, params.turnId, params.item)
      break
    case 'item/agentMessage/delta':
      if (isCurrent) {
        appendDelta(state.items.get(params.itemId), params.delta, { markdown: true })
        // 助手正文流式增长时同步识别（节流 150ms），到达「校验点」「回复测试」等关键词即可切换阶段
        scheduleWorkflowRefresh()
      } else {
        appendCachedText(threadId, params.itemId, params.delta, 'agentMessage', params.turnId)
      }
      break
    case 'item/commandExecution/outputDelta':
      if (isCurrent) {
        appendOutput(state.items.get(params.itemId), params.delta)
      } else {
        appendCachedOutput(threadId, params.itemId, params.delta)
      }
      break
    case 'item/fileChange/outputDelta':
      if (isCurrent) {
        appendOutput(state.items.get(params.itemId), params.delta)
      } else {
        appendCachedOutput(threadId, params.itemId, params.delta)
      }
      break
    case 'item/fileChange/patchUpdated':
      if (isCurrent) {
        const entry = state.items.get(params.itemId)
        if (entry) {
          entry.item.changes = params.changes
          dirtyFileLists.add(entry)
          fileChangesDirty = true
          scheduleFlush()
          scheduleGitRefresh()
        }
      } else {
        cachePatchUpdated(threadId, params.itemId, params.changes)
      }
      break
    case 'item/plan/delta':
      if (isCurrent) {
        appendDelta(state.items.get(params.itemId), params.delta, { markdown: true })
        scheduleWorkflowRefresh()
      } else {
        appendCachedText(threadId, params.itemId, params.delta, 'plan', params.turnId)
      }
      break
    case 'item/mcpToolCall/progress':
      if (isCurrent) {
        appendOutput(state.items.get(params.itemId), `${params.message}\n`)
      } else {
        appendCachedOutput(threadId, params.itemId, `${params.message}\n`)
      }
      break
    case 'turn/started':
      // 状态通知可能稍后才到，先就地标记会话为运行中，列表立即反馈
      setThreadListStatus(threadId, { type: 'active' })
      if (isCurrent) {
        // 记录自动压缩/自动重试产生的 turn，供失败时识别与降级
        if (contextRecovery.active && contextRecovery.phase === 'compacting' && contextRecovery.compactStarted && !contextRecovery.compactTurnId) {
          contextRecovery.compactTurnId = params.turn?.id || null
        }
        if (contextRecovery.active && contextRecovery.phase === 'retrying' && !contextRecovery.retryTurnId) {
          contextRecovery.retryTurnId = params.turn?.id || null
        }
        setTurnActive(true, params.turn.id)
      } else {
        cacheTurnStarted(threadId, params.turn?.id)
      }
      break
    case 'thread/status/changed':
      // 以服务端线程状态为准，覆盖外部发起或刷新后接管的运行中对话
      if (isCurrent) {
        if (params.status?.type === 'active') setTurnActive(true)
        else setTurnActive(false)
      } else {
        cacheThreadStatus(threadId, params.status)
      }
      setThreadListStatus(threadId, params.status)
      break
    case 'thread/tokenUsage/updated':
      if (isCurrent) {
        state.tokenUsage = params.tokenUsage || null
        renderContextUsage()
      } else {
        cacheTokenUsage(threadId, params.tokenUsage)
      }
      break
    case 'thread/started':
      // 万一服务端给子线程推 thread/started，也先登记父子关系，后续通知才能并入父线程证据
      if (params.thread?.parentThreadId) registerSubagentThread(params.thread.id, params.thread.parentThreadId)
      if (params.thread?.id === state.threadId) syncThreadStatus(params.thread)
      break
    case 'thread/name/updated':
      // Codex 自动生成或用户在别处修改标题时同步本地列表与标题栏
      applyThreadName(params.threadId, params.threadName || '')
      break
    case 'turn/completed':
      for (const item of params.turn?.items ?? []) registerCollabSubagentThreads(threadId, item, params.turn?.id)
      if (isCurrent) {
        setTurnActive(false)
        for (const item of params.turn.items ?? []) {
          updateItem(item, params.turn?.id, { completed: true })
        }
        // 本轮收尾后补齐识别（completed 条目可能带来完整文本）
        scheduleWorkflowRefresh()
        // 本轮结束分割线延后到本帧刷新完成后再插入，避免结束瞬间把对话流向上顶动
        scheduleTurnDivider(params.turn?.id)
        // 本轮可能执行过 git commit / restore，结束后刷新未提交文件列表
        scheduleGitRefresh()
      } else {
        cacheTurnCompleted(threadId, params.turn)
      }
      // 角色流水线：普通模式完成进入待审批；快速模式完成直接流转，失败则停止并标记「失败」
      handlePipelineTurnCompleted(threadId, params.turn)
      // 先就地结束 working 状态，避免 thread/list 尚未收录新会话时列表一直显示运行中
      // 子 agent 线程不在会话列表里，不触发列表刷新（省一次 thread/list 请求）
      if (!subagent) {
        setThreadListStatus(threadId, { type: 'idle' })
        refreshThreads()
      }
      // 轮次收尾后推进上下文超限自动恢复（压缩完成重试 / 压缩失败新建会话 / 重试失败停止）
      if (isCurrent) handleTurnCompletedRecovery(params.turn)
      // 当前轮次已结束，清掉对应的发送载荷，避免后续外部 turn 报错时误重发
      if (
        isCurrent &&
        state.lastTurnRequest?.threadId === threadId &&
        (!state.lastTurnRequest.turnId || state.lastTurnRequest.turnId === params.turn?.id)
      ) {
        state.lastTurnRequest = null
      }
      break
    case 'error':
      if (isCurrent) {
        const message = params.error?.message || 'Codex 发生错误'
        const errorInfo = params.error?.codexErrorInfo
        const turnId = params.turnId || state.turnId || null
        // 若 turn/completed 已经先展示过同一 turn 的报错则跳过，其余情况正常展示（含可重试的中间报错）
        if (!turnId || lastTurnCompletedErrorTurnId !== turnId || lastTurnCompletedErrorMessage !== message) {
          appendCodexError(message, errorInfo)
        }
        lastErrorNotifiedTurnId = turnId
        lastErrorNotifiedMessage = message
        // 自动压缩轮次自身报错时记录原因，供 turn/completed 决定是否降级新建会话
        if (contextRecovery.active && turnId && turnId === contextRecovery.compactTurnId) {
          contextRecovery.lastError = message
        }
        if (!params.willRetry) {
          setTurnActive(false)
          setThreadListStatus(threadId, { type: 'idle' })
          if (isContextLimitError(message, errorInfo)) {
            const handled = beginContextRecovery(threadId, message, turnId)
            if (!handled && contextRecovery.attempts >= MAX_CONTEXT_RECOVERIES) {
              notifyContextLimitGiveUp(turnId)
            }
          }
        }
      } else if (!params.willRetry) {
        cacheThreadStatus(threadId, { type: 'idle' })
      }
      break
    case 'thread/closed':
      if (threadId === state.threadId) appendSystem('会话已被关闭')
      break
    case 'thread/archived':
    case 'thread/deleted':
      // 会话在任意客户端被移除后同步侧边栏，当前正在查看的会话则回到欢迎屏
      if (threadId === state.threadId) newThread()
      state.threadSessions.delete(threadId)
      forgetSubagentThreadsOf(threadId)
      state.workflowByThread.delete(threadId)
      state.threads = state.threads.filter((t) => t.id !== threadId)
      removeFavoriteThread(threadId)
      state.threadPrefs.delete(threadId)
      persistThreadPrefs()
      renderThreadList()
      break
    case 'model/rerouted':
      if (isCurrent) appendSystem(`模型已切换为 ${params.model ?? ''}`)
      break
  }
  // 子 agent 的实时活动（正文/命令/文件变更）会进入父线程工作流证据，这里节流重算顶部面板的动作与结果
  if (subagent && subagent.parentId === state.threadId && SUBAGENT_EVIDENCE_METHODS.has(method)) {
    scheduleWorkflowRefresh()
  }
}

function setTurnActive(active, turnId = null) {
  state.turnActive = active
  state.turnId = active ? turnId ?? state.turnId : null
  // 统一由光标归属逻辑处理：结束时收起光标，开始时挂到最后一条未完成的 agent 消息
  markActiveTurnStreaming()
  renderComposerAction(active)
  // 对话流工作状态显示在输入框下方：working 表示 turn 进行中，ready 表示可接收新任务
  const nextWorkState = active ? 'working' : 'ready'
  if (workState.textContent !== nextWorkState) workState.textContent = nextWorkState
  const workStateEl = workState.parentElement
  setClassFlag(workStateEl, 'working', active)
  // 极速模式下 AI 回复在途期间要锁住流程模式 radio，turn 起止后重画步骤条同步禁用态
  renderWorkflowStepper()
}

// 切换某条消息的流式状态；类名真正变化时才触发 Markdown 重渲染，避免光标反复重建
function setEntryStreaming(entry, streaming) {
  const md = entry?.md
  if (!md) return false
  const next = Boolean(streaming)
  if (md.classList.contains('streaming') === next) return false
  md.classList.toggle('streaming', next)
  scheduleMarkdown(entry, true)
  return true
}

// 只在当前进行中的 turn 最后一条 agent 消息上显示流式光标，历史消息不参与
function markActiveTurnStreaming() {
  let target = null
  if (state.turnActive) {
    const activeTurnId = state.turnId || null
    for (const entry of state.items.values()) {
      if (entry.item?.type !== 'agentMessage') continue
      if (entry.completed || !entry.md?.isConnected) continue
      // 当前 turnId 已知时只认同一 turn；协议偶尔先到 item/started 再补 turnId，允许 turnId 暂缺的条目
      if (activeTurnId && entry.turnId && entry.turnId !== activeTurnId) continue
      if (!activeTurnId && entry.turnId) continue
      target = entry
    }
  }
  // 只切换有差异的节点，避免每次状态通知都把光标移除后重加导致闪烁
  for (const entry of state.items.values()) {
    if (entry.item?.type !== 'agentMessage' || !entry.md) continue
    setEntryStreaming(entry, entry === target)
  }
}

// 输入框右侧图标按钮：ready 显示向上箭头（发送），working 显示圆圈内闪烁圆点（停止）
// tooltip 同步展示当前动作对应的快捷键，避免用户只看到图标却不知道可用按键
function renderComposerAction(active) {
  if (btnAction.classList.contains('working') !== active) btnAction.classList.toggle('working', active)
  // 运行中当前动作是停止，对应 Esc；空闲时是发送，对应 Shift + Enter
  const label = active ? '停止' : '发送'
  const shortcut = active ? 'Esc' : 'Shift + Enter'
  const title = `${label}（${shortcut}）`
  if (btnAction.title !== title) btnAction.title = title
  if (btnAction.getAttribute('aria-label') !== label) btnAction.setAttribute('aria-label', label)
  // 无障碍属性与 tooltip 使用同一套当前快捷键，状态切换时保持同步
  const ariaShortcut = active ? 'Escape' : 'Shift+Enter'
  if (btnAction.getAttribute('aria-keyshortcuts') !== ariaShortcut) {
    btnAction.setAttribute('aria-keyshortcuts', ariaShortcut)
  }
}

// 将 token 数量压缩成 K/M/B/T 文本，避免底部长数字挤压状态栏
function formatTokenCount(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count < 1000) return String(Math.round(count))
  const units = [
    [1_000_000_000_000, 'T'],
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'K'],
  ]
  for (const [unit, suffix] of units) {
    if (count >= unit * 0.9995) {
      const scaled = count / unit
      const decimals = scaled < 10 ? 2 : scaled < 100 ? 1 : 0
      return `${scaled.toFixed(decimals).replace(/\.?0+$/, '')}${suffix}`
    }
  }
  return String(Math.round(count))
}

// 只读展示当前会话的上下文窗口与使用量，悬停可查看输入、缓存和输出明细
function renderContextUsage() {
  const usage = state.tokenUsage
  const last = usage?.last || {}
  const total = usage?.total || {}
  const used =
    Number(last.totalTokens) ||
    (Number(last.inputTokens) || 0) + (Number(last.outputTokens) || 0)
  if (!usage && !used) {
    contextUsageValueEl.textContent = '--'
    contextUsageEl.title = '上下文窗口与使用量将在对话开始后显示'
    return
  }
  // 固定使用服务商实际的上下文上限，避免服务端上报值与真实限制不一致导致百分比失真
  const windowSize = CONTEXT_WINDOW_TOKENS
  const usedText = formatTokenCount(used)
  const windowText = windowSize ? formatTokenCount(windowSize) : '--'
  contextUsageValueEl.textContent = `${usedText} / ${windowText}`
  const percent = windowSize > 0 ? Math.min(100, Math.round((used / windowSize) * 100)) : null
  const exactUsed = Math.max(0, Math.round(used)).toLocaleString('zh-CN')
  const exactWindow = windowSize
    ? Math.max(0, Math.round(windowSize)).toLocaleString('zh-CN')
    : '未知'
  const lines = [
    `上下文窗口：${exactWindow}${windowSize ? ' tokens' : ''}`,
    `当前使用：${exactUsed} tokens${percent === null ? '' : `（${percent}%）`}`,
  ]
  if (Number(last.inputTokens) > 0 || Number(last.outputTokens) > 0) {
    lines.push(
      `本次输入 ${formatTokenCount(last.inputTokens)}（缓存 ${formatTokenCount(last.cachedInputTokens)}）· 输出 ${formatTokenCount(last.outputTokens)} · 推理 ${formatTokenCount(last.reasoningOutputTokens)}`,
    )
  }
  if (Number(total.totalTokens) > 0) {
    lines.push(`会话累计：${Math.round(Number(total.totalTokens)).toLocaleString('zh-CN')} tokens`)
  }
  contextUsageEl.title = lines.join('\n')
}

// 用服务端线程状态校准工作状态：
// 终端里发起的对话或页面刷新后接管时，不会再收到 turn/started，只能靠 status 与历史 turn 判断
function syncThreadStatus(thread) {
  const running = thread?.turns?.find((turn) => turn.status === 'inProgress')
  if (running) {
    setTurnActive(true, running.id)
  } else if (thread?.status?.type === 'active') {
    setTurnActive(true)
  } else {
    setTurnActive(false)
  }
}

function appendError(message) {
  const node = el(`<div class="msg-error">${escapeHtml(message)}</div>`)
  conversation.appendChild(node)
  maybeScroll(true)
  return node
}

/** 展示 codex 报错；命中用量限制时先给即时中文提示，再异步补齐代理捕获的上游恢复时间 */
function appendCodexError(message, errorInfo) {
  if (!isUsageLimitError(message, errorInfo)) return appendError(message)
  const node = appendError(formatUsageLimitText(message, errorInfo, null))
  client
    .providerError()
    .then((providerError) => {
      // 只认 2 分钟内捕获到的上游错误，避免拿上一次旧报错的时间误导
      if (!providerError || Date.now() - (providerError.at || 0) > 120_000) return
      const next = formatUsageLimitText(message, errorInfo, providerError)
      if (next !== node.textContent) {
        node.textContent = next
        maybeScroll()
      }
    })
    .catch(() => {})
  return node
}

function appendSystem(message) {
  conversation.appendChild(el(`<div class="msg-system">${escapeHtml(message)}</div>`))
  maybeScroll()
}

// ---------- 上下文超限自动处理 ----------
// 报错示例：Input exceeds the context limit (1048568 tokens). Please shorten the input.
// 处理策略：检测到超限后自动压缩上下文并重试上一条消息；压缩失败则自动新建会话重试，避免用户手动重发。
// 自动恢复状态机：active 只在压缩/新建会话/发起重试期间为 true，重试轮次启动后交回普通轮次处理。
const contextRecovery = {
  active: false,
  seq: 0, // 每次取消/重置自增，用来丢弃在途异步回调
  threadId: null,
  phase: null, // 'compacting' | 'creating-thread' | 'retrying'
  failedTurnId: null, // 最初报上下文超限的 turn
  compactTurnId: null, // 自动压缩产生的 turn
  compactStarted: false,
  retryTurnId: null, // 自动重试产生的 turn
  attempts: 0, // 连续自动恢复次数，正常完成一轮后清零
  payload: null, // 最近一次发送内容，恢复后原样重试
  lastError: '',
  compactTimer: 0,
  waitNoticeShown: false,
}
// 记录最近一次已经展示过报错的 turn，避免 error 通知与 turn/completed 重复展示同一条报错
let lastErrorNotifiedTurnId = null
let lastErrorNotifiedMessage = ''
// 记录最近一次由 turn/completed 补展示报错的 turn，避免迟到的 error 通知再展示一遍
let lastTurnCompletedErrorTurnId = null
let lastTurnCompletedErrorMessage = ''
// 已经提示过“自动恢复仍失败”的 turn，避免重复提示
let lastContextLimitGiveUpTurnId = null

/** 判断报错是否表示上下文超限：优先使用协议错误码，其次匹配各服务商的常见文案 */
function isContextLimitError(message, errorInfo) {
  if (errorInfo === 'contextWindowExceeded') return true
  const text = String(message || '')
  return CONTEXT_LIMIT_PATTERNS.some((pattern) => pattern.test(text))
}

/** 清理压缩等待定时器，避免恢复取消后仍触发压缩请求 */
function clearContextRecoveryTimer() {
  if (!contextRecovery.compactTimer) return
  clearTimeout(contextRecovery.compactTimer)
  contextRecovery.compactTimer = 0
}

/** 取消并清空自动恢复状态：切换会话、切换 profile、重试启动失败时调用 */
function cancelContextRecovery() {
  clearContextRecoveryTimer()
  contextRecovery.seq += 1
  contextRecovery.active = false
  contextRecovery.threadId = null
  contextRecovery.phase = null
  contextRecovery.failedTurnId = null
  contextRecovery.compactTurnId = null
  contextRecovery.compactStarted = false
  contextRecovery.retryTurnId = null
  contextRecovery.attempts = 0
  contextRecovery.payload = null
  contextRecovery.lastError = ''
  contextRecovery.waitNoticeShown = false
}

/** 自动恢复仍失败时给用户一条明确的收尾提示，同一 turn 只提示一次 */
function notifyContextLimitGiveUp(turnId) {
  const key = turnId || 'unknown'
  if (lastContextLimitGiveUpTurnId === key) return
  lastContextLimitGiveUpTurnId = key
  appendSystem('上下文压缩后仍超出模型上限，已停止自动重试；请缩短输入或手动新建会话。')
}

/** turn/completed 携带失败原因时补展示报错；error 通知已经展示过的同一 turn 不重复展示 */
function showTurnFailedError(turn) {
  const message = turn?.error?.message || ''
  if (!message || !turn?.id) return
  if (lastTurnCompletedErrorTurnId === turn.id && lastTurnCompletedErrorMessage === message) return
  lastTurnCompletedErrorTurnId = turn.id
  lastTurnCompletedErrorMessage = message
  if (lastErrorNotifiedTurnId === turn.id && lastErrorNotifiedMessage === message) return
  appendCodexError(message, turn?.error?.codexErrorInfo)
}

/**
 * 启动上下文超限自动恢复。
 * @param {string} threadId 发生超限的会话
 * @param {string} message 服务端返回的报错文案
 * @param {string|null} turnId 报错对应的 turn
 * @param {{turnFinished?: boolean}} options turn 是否已经结束（turn/completed 触发时为 true）
 * @returns {boolean} 是否已接管这次报错（true 表示调用方不需要再展示“无法恢复”提示）
 */
function beginContextRecovery(threadId, message, turnId, { turnFinished = false } = {}) {
  // 只在当前会话内自动处理；后台会话保持原样，切回后可手动重发
  if (threadId !== state.threadId) return false
  if (contextRecovery.active) return true
  if (contextRecovery.attempts >= MAX_CONTEXT_RECOVERIES) return false

  // 没有可重试的发送内容时无法自动恢复，交回报错提示
  const payload = state.lastTurnRequest
  if (!payload || payload.threadId !== threadId) return false
  // 快速模式执行失败后必须停止，不进入上下文压缩与自动重试链路
  const fastPipeline = state.pipelineByThread.get(threadId)
  if (
    fastPipeline?.fastMode &&
    fastPipeline.cycle > 0 &&
    (fastPipeline.status === 'working' || fastPipeline.status === 'failed') &&
    roleById.has(fastPipeline.currentRole)
  ) {
    return false
  }
  // 只自动重试最近一次由本页面发起的失败轮次，避免外部发起的 turn 触发重发旧消息
  if (payload.turnId && turnId && payload.turnId !== turnId) return false

  // 记录恢复上下文，后续压缩与重试都围绕这次失败的 turn 展开
  contextRecovery.active = true
  contextRecovery.seq += 1
  contextRecovery.threadId = threadId
  contextRecovery.phase = 'compacting'
  contextRecovery.failedTurnId = turnId || state.turnId || null
  contextRecovery.compactTurnId = null
  contextRecovery.compactStarted = false
  contextRecovery.retryTurnId = null
  contextRecovery.payload = payload
  contextRecovery.lastError = message || ''
  contextRecovery.attempts += 1
  contextRecovery.waitNoticeShown = false
  appendSystem('检测到上下文超限，正在自动压缩上下文并重试上一条消息…')

  // turn 已经结束就直接开始压缩；否则等 turn/completed 收尾后再压缩，并加定时器兜底
  if (turnFinished) {
    startContextCompaction()
  } else {
    clearContextRecoveryTimer()
    contextRecovery.compactTimer = setTimeout(() => {
      contextRecovery.compactTimer = 0
      if (!contextRecovery.active || contextRecovery.compactStarted) return
      if (contextRecovery.phase !== 'compacting') return
      startContextCompaction()
    }, 3000)
  }
  return true
}

/** 调用 thread/compact/start 压缩上下文；请求被拒时直接降级为新建会话 */
function startContextCompaction() {
  if (!contextRecovery.active || contextRecovery.compactStarted) return
  clearContextRecoveryTimer()
  contextRecovery.compactStarted = true
  const seq = contextRecovery.seq
  const threadId = contextRecovery.threadId
  client.request('thread/compact/start', { threadId }).catch((error) => {
    // 恢复流程已被取消或切换时丢弃过期回调
    if (contextRecovery.seq !== seq || !contextRecovery.active) return
    appendError(`自动压缩上下文失败：${error.message}`)
    contextRecovery.lastError = error.message
    fallbackToFreshThread()
  })
}

/**
 * 压缩失败后的降级方案：在当前项目下新建会话并重试上一条消息。
 * 原会话保留在侧边栏历史中，不会丢失已有对话记录。
 */
async function fallbackToFreshThread() {
  if (!contextRecovery.active || contextRecovery.phase !== 'compacting') return
  const seq = contextRecovery.seq
  const payload = contextRecovery.payload
  if (!payload) {
    cancelContextRecovery()
    return
  }

  // 新建会话本身可能失败，失败时给用户明确提示并结束恢复流程
  contextRecovery.phase = 'creating-thread'
  appendSystem('上下文过长无法压缩，正在自动新建会话并重试上一条消息…')
  try {
    const permission = getPermissionPreset(state.permissionMode)
    const res = await client.request('thread/start', {
      model: payload.model || state.model,
      approvalPolicy: payload.approvalPolicy || permission.approvalPolicy,
      sandbox: permission.sandbox,
      cwd: state.cwd,
    })
    if (contextRecovery.seq !== seq) return

    // 切走前先保存旧会话的偏好与内容快照，之后仍可从侧边栏切回查看
    saveCurrentThreadPref()
    snapshotCurrentThread()
    openThreadSeq++
    state.items.clear()
    state.expandedChanges = new Set()
    state.finishedTurns = new Set()
    renderedPipelineTraceKeys = new Set()
    resetTraceUi()
    threadRendering = false
    state.tokenUsage = null
    setTurnActive(false)
    resetPendingRender()
    conversation.innerHTML = ''
    renderFileChanges()
    renderContextUsage()

    // 把新会话接入侧边栏，并把重试目标改到新会话
    const thread = adoptStartedThread(res, payload.preview || '')
    payload.threadId = thread.id
    payload.turnId = null
    state.lastTurnRequest = null
    contextRecovery.threadId = thread.id
    appendSystem('已新建会话，正在重试上一条消息…')
    conversation.querySelector('.welcome')?.remove()
    appendLocalUser(payload.input, payload.clientUserMessageId)
    startRetryTurn()
  } catch (error) {
    if (contextRecovery.seq !== seq) return
    appendError(`自动新建会话失败：${error.message}`)
    setTurnActive(false)
    setThreadListStatus(state.threadId, { type: 'idle' })
    cancelContextRecovery()
  }
}

/** 在压缩成功或新建会话后，用原内容重新发起一次 turn/start */
async function startRetryTurn() {
  const recovery = contextRecovery
  if (!recovery.active || !recovery.payload) return
  const seq = recovery.seq
  const payload = recovery.payload

  // 先切回运行中状态，让输入框与侧边栏立即反馈
  recovery.phase = 'retrying'
  setTurnActive(true)
  setThreadListStatus(state.threadId, { type: 'active' })
  try {
    const res = await client.request('turn/start', {
      threadId: payload.threadId,
      clientUserMessageId: payload.clientUserMessageId,
      input: payload.input,
      model: payload.model,
      effort: payload.effort,
      approvalPolicy: payload.approvalPolicy,
      sandboxPolicy: payload.sandboxPolicy,
    })
    if (recovery.seq !== seq) return
    // 服务端回传 turnId 后挂到重试轮次，后续流式内容与书签才能正确归属
    const turnId = res?.turn?.id || state.turnId
    if (turnId) {
      recovery.retryTurnId = turnId
      if (!state.turnId) state.turnId = turnId
      const entry = state.items.get(payload.clientUserMessageId)
      if (entry) entry.turnId = turnId
      // 上下文超限重试的仍是同一角色回合：wire 输入带角色契约时重新记下在途 turnId
      if (
        state.threadId === payload.threadId &&
        (payload.input || []).some(
          (part) => part?.type === 'text' && String(part.text || '').includes(ROLE_CONTRACT_START),
        )
      ) {
        recordActivePipelineTurn(turnId)
      }
      markActiveTurnStreaming()
    }
    // 重试轮次已启动，恢复流程结束；attempts 保留到该轮成功完成后再清零，避免压缩无效时反复重试
    recovery.active = false
    recovery.phase = null
    recovery.payload = null
    // 重试已接管，清掉旧载荷，避免后续外部 turn 报错时误重发
    if (state.lastTurnRequest === payload) state.lastTurnRequest = null
    clearContextRecoveryTimer()
  } catch (error) {
    if (recovery.seq !== seq) return
    appendError(`自动重试失败：${error.message}`)
    setTurnActive(false)
    setThreadListStatus(state.threadId, { type: 'idle' })
    if (state.lastTurnRequest === payload) state.lastTurnRequest = null
    cancelContextRecovery()
  }
}

/** turn/completed 收尾后推进自动恢复状态机：压缩完成→重试，压缩失败→新建会话，重试失败→停止 */
function handleTurnCompletedRecovery(turn) {
  if (!turn) return
  const recovery = contextRecovery

  // 自动压缩/新建会话/重试启动阶段的轮次由状态机接管
  if (recovery.active && recovery.threadId === state.threadId) {
    // 等待原始失败轮次结束：结束后再发起压缩，避免和上一个 turn 抢占线程
    if (recovery.phase === 'compacting' && !recovery.compactStarted && turn.id === recovery.failedTurnId) {
      startContextCompaction()
      return
    }
    // 压缩轮次完成/失败：成功则重试，失败则降级新建会话
    if (recovery.phase === 'compacting' && recovery.compactStarted && turn.id !== recovery.failedTurnId) {
      if (turn.status === 'completed') {
        appendSystem('上下文压缩完成，正在自动重试上一条消息…')
        startRetryTurn()
      } else if (turn.status === 'interrupted') {
        appendSystem('已取消自动压缩上下文')
        cancelContextRecovery()
      } else {
        const reason = turn.error?.message || recovery.lastError || ''
        showTurnFailedError(turn)
        if (reason) recovery.lastError = reason
        fallbackToFreshThread()
      }
      return
    }
    // 重试轮次极快结束（响应还没回来）：提前收尾，避免后续重复恢复
    if (recovery.phase === 'retrying' && (!recovery.retryTurnId || turn.id === recovery.retryTurnId)) {
      const failedByContext = turn.status === 'failed' && isContextLimitError(turn.error?.message, turn.error?.codexErrorInfo)
      cancelContextRecovery()
      if (failedByContext) notifyContextLimitGiveUp(turn.id)
      return
    }
    // 新建会话期间旧轮次的收尾通知直接忽略
    if (recovery.phase === 'creating-thread') return
  }

  // 普通失败轮次：展示报错（若 error 通知还没展示过）并检测上下文超限
  if (turn.status === 'failed') {
    const message = turn.error?.message || ''
    showTurnFailedError(turn)
    if (isContextLimitError(message, turn.error?.codexErrorInfo)) {
      const handled = beginContextRecovery(state.threadId, message, turn.id, { turnFinished: true })
      if (!handled && contextRecovery.attempts >= MAX_CONTEXT_RECOVERIES) {
        notifyContextLimitGiveUp(turn.id)
      }
    } else {
      // 非上下文超限的失败不占用自动恢复次数
      if (!contextRecovery.active) contextRecovery.attempts = 0
    }
    return
  }

  // 正常完成或被用户中断的轮次清零连续恢复计数，之后再次超限仍可自动处理
  if (!contextRecovery.active && (turn.status === 'completed' || turn.status === 'interrupted')) {
    contextRecovery.attempts = 0
  }
}

// 标记本轮结束：先记录 turnId，等本帧的 Markdown 同步与滚动结束后再插入分割线
function scheduleTurnDivider(turnId) {
  if (!turnId || state.finishedTurns.has(turnId)) return
  pendingDividerTurnId = turnId
  scheduleFlush()
}

// 在 flushUi 末尾调用：本轮结束栏插入后继续跟随到底部，确保【本轮结束】和复制按钮可见
function flushPendingTurnDivider() {
  if (!pendingDividerTurnId) return
  const turnId = pendingDividerTurnId
  pendingDividerTurnId = null
  appendTurnDivider(turnId)
}

// 每轮对话结束追加整行操作栏：保留结束分割线，并提供复制本轮对话按钮
function appendTurnDivider(turnId, { scroll = true } = {}) {
  if (turnId) {
    if (state.finishedTurns.has(turnId)) return
    state.finishedTurns.add(turnId)
  }
  const copyButton = turnId
    ? `<button class="turn-copy-btn" type="button" data-turn-copy="${escapeHtml(turnId)}" title="复制本轮对话" aria-label="复制本轮对话">${TURN_COPY_ICON}${TURN_COPIED_ICON}</button>`
    : ''
  conversation.appendChild(
    el(`
      <div class="turn-footer">
        <div class="turn-divider" role="separator" aria-label="本轮对话结束"><span>本轮结束</span></div>
        ${copyButton}
      </div>`),
  )
  if (scroll) maybeScroll()
}

// 汇总一轮对话的可复制文字：用户输入 + 助手最终回复；没有 final 时回退到全部助手消息
function collectTurnCopyText(turnId) {
  if (!turnId) return ''
  const userParts = []
  const assistantParts = []
  const finalParts = []
  for (const entry of state.items.values()) {
    if (entry.turnId !== turnId || !entry.item) continue
    const item = entry.item
    if (item.type === 'userMessage') {
      const content = item.content || []
      const parts = content
        .filter((part) => part.type === 'text')
        .map((part) => part.text || '')
      const imageCount = content.filter(
        (part) => part.type === 'image' || part.type === 'localImage',
      ).length
      if (imageCount) parts.push(`[图片${imageCount > 1 ? ` ×${imageCount}` : ''}]`)
      const text = parts.join('\n').trim()
      if (text) userParts.push(text)
    } else if (item.type === 'agentMessage') {
      const text = (entry.text || item.text || '').trim()
      if (!text) continue
      assistantParts.push(text)
      if (item.phase !== 'commentary') finalParts.push(text)
    }
  }
  const userText = userParts.join('\n\n')
  const assistantText = (finalParts.length ? finalParts : assistantParts).join('\n\n')
  if (userText && assistantText) return `用户：\n${userText}\n\n助手：\n${assistantText}`
  return assistantText || userText
}

// ---------- 服务端请求：审批与用户输入 ----------
function handleAsk({ id, method, params }) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      askCommandApproval(id, params)
      break
    case 'execCommandApproval':
      // 旧版审批方法，decision 取值与新版不同
      askLegacyCommandApproval(id, params)
      break
    case 'item/fileChange/requestApproval':
      askFileChangeApproval(id, params)
      break
    case 'applyPatchApproval':
      askPatchApproval(id, params)
      break
    case 'item/permissions/requestApproval':
      askPermissionApproval(id, params)
      break
    case 'item/tool/requestUserInput':
      askUserInput(id, params)
      break
    default:
      // 未知请求回空对象，避免 app-server 一直等待
      client.answer(id, {})
  }
}

function openModal(inner) {
  modalRoot.innerHTML = `<div class="modal-mask"><div class="modal">${inner}</div></div>`
  return modalRoot.querySelector('.modal')
}

function closeModal() {
  modalRoot.innerHTML = ''
}

function bindDecision(modal, id) {
  modal.querySelectorAll('[data-decision]').forEach((btn) => {
    btn.addEventListener('click', () => {
      client.answer(id, { decision: btn.dataset.decision })
      closeModal()
    })
  })
}

function askCommandApproval(id, params) {
  const modal = openModal(`
    <div class="modal-title">Codex 请求执行命令</div>
    <pre class="modal-code"></pre>
    <div class="modal-meta"></div>
    <div class="modal-actions">
      <button class="btn-modal" data-decision="decline">拒绝</button>
      <button class="btn-modal" data-decision="acceptForSession">本会话允许</button>
      <button class="btn-modal primary" data-decision="accept">允许</button>
    </div>`)
  modal.querySelector('.modal-code').textContent = params.command || '（无命令内容）'
  modal.querySelector('.modal-meta').textContent =
    `cwd: ${params.cwd || ''}${params.reason ? ` · ${params.reason}` : ''}`
  bindDecision(modal, id)
}

// 兼容旧版 execCommandApproval：approved / approved_for_session / denied
function askLegacyCommandApproval(id, params) {
  const modal = openModal(`
    <div class="modal-title">Codex 请求执行命令</div>
    <pre class="modal-code"></pre>
    <div class="modal-meta"></div>
    <div class="modal-actions">
      <button class="btn-modal" data-decision="denied">拒绝</button>
      <button class="btn-modal" data-decision="approved_for_session">本会话允许</button>
      <button class="btn-modal primary" data-decision="approved">允许</button>
    </div>`)
  modal.querySelector('.modal-code').textContent = params.command || '（无命令内容）'
  modal.querySelector('.modal-meta').textContent = `cwd: ${params.cwd || ''}`
  bindDecision(modal, id)
}

function askPatchApproval(id, params) {
  const changes = Object.entries(params.fileChanges || {})
  const rows = changes
    .map(([path, change]) => {
      const kind = { add: 'A', delete: 'D', update: 'M' }[change.type] ?? 'M'
      return `<div class="file-row"><span class="file-kind ${kind.toLowerCase()}">${kind}</span><span class="file-path">${escapeHtml(path)}</span></div>`
    })
    .join('')
  const modal = openModal(`
    <div class="modal-title">Codex 请求修改文件</div>
    <div class="modal-files">${rows || '<div class="file-row">（无文件）</div>'}</div>
    ${params.reason ? `<div class="modal-meta">${escapeHtml(params.reason)}</div>` : ''}
    <div class="modal-actions">
      <button class="btn-modal" data-decision="denied">拒绝</button>
      <button class="btn-modal" data-decision="approved_for_session">本会话允许</button>
      <button class="btn-modal primary" data-decision="approved">允许</button>
    </div>`)
  bindDecision(modal, id)
}

// 新版文件变更审批：decision 取值为 accept / acceptForSession / decline
function askFileChangeApproval(id, params) {
  const entry = state.items.get(params.itemId)
  const changes = entry?.item?.changes || []
  const rows = changes
    .map((change) => {
      const kind = change.kind?.type ?? 'update'
      const label = { add: 'A', delete: 'D', update: 'M' }[kind] || 'M'
      return `<div class="file-row"><span class="file-kind ${label.toLowerCase()}">${label}</span><span class="file-path">${escapeHtml(change.path)}</span></div>`
    })
    .join('')
  const modal = openModal(`
    <div class="modal-title">Codex 请求写入文件</div>
    <div class="modal-files">${rows || '<div class="file-row">（变更详情尚未到达）</div>'}</div>
    ${params.reason ? `<div class="modal-meta">${escapeHtml(params.reason)}</div>` : ''}
    <div class="modal-actions">
      <button class="btn-modal" data-decision="decline">拒绝</button>
      <button class="btn-modal" data-decision="acceptForSession">本会话允许</button>
      <button class="btn-modal primary" data-decision="accept">允许</button>
    </div>`)
  bindDecision(modal, id)
}

function askPermissionApproval(id, params) {
  const modal = openModal(`
    <div class="modal-title">Codex 请求额外权限</div>
    <div class="modal-meta">${escapeHtml(params.reason || '请求网络或文件系统权限')}</div>
    <div class="modal-code">${escapeHtml(JSON.stringify(params.permissions ?? {}, null, 2))}</div>
    <div class="modal-actions">
      <button class="btn-modal" data-permission="deny">拒绝</button>
      <button class="btn-modal primary" data-permission="allow">本次允许</button>
    </div>`)
  modal.querySelector('[data-permission="allow"]').addEventListener('click', () => {
    client.answer(id, { permissions: params.permissions, scope: 'turn' })
    closeModal()
  })
  modal.querySelector('[data-permission="deny"]').addEventListener('click', () => {
    client.answer(id, { permissions: {}, scope: 'turn' })
    closeModal()
  })
}

function askUserInput(id, params) {
  const questions = (params.questions || [])
    .map((q) => {
      const options = (q.options || [])
        .map((o) => `<option value="${escapeHtml(o.label)}">${escapeHtml(o.label)}</option>`)
        .join('')
      return `
        <div class="ask-question">
          <div class="ask-header">${escapeHtml(q.header)}</div>
          <div class="ask-text">${escapeHtml(q.question)}</div>
          ${options ? `<select class="ask-select" data-q="${escapeHtml(q.id)}">${options}</select>` : ''}
          <input class="ask-input" data-q-text="${escapeHtml(q.id)}" type="${q.isSecret ? 'password' : 'text'}"
            placeholder="${options ? '其他（可选）' : '请输入'}" />
        </div>`
    })
    .join('')

  const modal = openModal(`
    <div class="modal-title">Codex 需要你的输入</div>
    ${questions}
    <div class="modal-actions">
      <button class="btn-modal primary" data-submit>提交</button>
    </div>`)

  modal.querySelector('[data-submit]').addEventListener('click', () => {
    const answers = {}
    for (const q of params.questions || []) {
      const text = modal.querySelector(`[data-q-text="${CSS.escape(q.id)}"]`)?.value.trim()
      const select = modal.querySelector(`[data-q="${CSS.escape(q.id)}"]`)?.value
      answers[q.id] = { answers: [text || select || ''] }
    }
    client.answer(id, { answers })
    closeModal()
  })
}

// ---------- 工作目录 ----------
function setCwd(path) {
  state.cwd = path || null
  // 切换项目时收起可能还开着的分支选单，并刷新输入框顶部的分支与计数
  closeBranchMenu()
  renderComposerGit()
  const cwdEl = document.querySelector('#cwd')
  if (cwdEl) {
    // 左侧栏工作目录只显示路径最后一段，完整路径放 title 工具提示上，避免长路径溢出
    const nextText = pathBasename(state.cwd) || state.cwd || '—'
    if (cwdEl.textContent !== nextText) cwdEl.textContent = nextText
    const nextTitle = state.cwd || ''
    if (cwdEl.title !== nextTitle) cwdEl.title = nextTitle
  }
  // 欢迎屏上的目录同步刷新，避免切换后仍显示旧路径
  const welcomeCwd = conversation.querySelector('.welcome code')
  if (welcomeCwd) {
    const next = state.cwd || '未选择'
    if (welcomeCwd.textContent !== next) welcomeCwd.textContent = next
  }
}

// 工作目录弹窗的路径工具：同时兼容 Unix 的斜杠与 Windows 的反斜杠分隔符
const WINDOWS_PATH_RE = /^[A-Za-z]:/

function isWindowsPath(path) {
  return WINDOWS_PATH_RE.test(String(path ?? ''))
}

// 输入框手填的路径先做规整：D: 补成 D:\，Windows 路径里的正斜杠统一换成反斜杠
function normalizeDirPath(value) {
  const path = String(value ?? '').trim()
  if (!path) return ''
  if (!isWindowsPath(path)) return path
  const unified = path.replace(/\//g, '\\')
  return /^[A-Za-z]:$/.test(unified) ? `${unified}\\` : unified
}

// 返回上一级目录；Windows 盘符根（如 D:\）再往上一级是「我的电脑」磁盘列表，用 null 表示这一层
function parentDir(path) {
  if (!path || path === '/') return '/'
  if (isWindowsPath(path)) {
    // 去掉末尾分隔符后只剩盘符（D:\）说明已到磁盘根，交给调用方展示磁盘列表
    const normalized = path.replace(/[\\/]+$/, '')
    if (/^[A-Za-z]:$/.test(normalized)) return null
    const index = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
    // 只有盘符前缀（D:xxx 这类异常写法）时回到磁盘根
    return index <= 2 ? `${normalized.slice(0, 2)}\\` : normalized.slice(0, index)
  }
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return `/${parts.join('/')}`
}

// 拼接子目录路径：分隔符跟随 base，保证 D:\ 拼出来是 D:\Users 而不是 D:\\Users 或混用 /
function joinPath(base, name) {
  if (!base) return name
  if (isWindowsPath(base)) return `${base.replace(/\//g, '\\').replace(/\\+$/, '')}\\${name}`
  return `${base.replace(/\/+$/, '')}/${name}`
}

// 目录浏览弹窗：fs/readDirectory 列出子目录，逐级进入或手动输入路径；
// 「上一级」可以一直退到「我的电脑」磁盘列表（Windows）或根目录（Unix）
async function openCwdPicker() {
  const modal = openModal(`
    <div class="modal-title">选择工作目录</div>
    <div class="dir-nav">
      <button class="btn-modal" data-up type="button">上一级</button>
      <input class="ask-input dir-path" type="text" spellcheck="false" />
    </div>
    <div class="dir-list"></div>
    <div class="modal-actions">
      <button class="btn-modal" data-cancel type="button">取消</button>
      <button class="btn-modal primary" data-confirm type="button">选择此目录</button>
    </div>`)

  const listEl = modal.querySelector('.dir-list')
  const pathInput = modal.querySelector('.dir-path')
  const upBtn = modal.querySelector('[data-up]')
  const confirmBtn = modal.querySelector('[data-confirm]')
  // current 为 null 表示停在「我的电脑」磁盘列表层，这一层没有可选的目录
  let current = null
  // 磁盘根由本地服务探测（Windows 是各盘符，其它平台只有 /），首次进入磁盘列表时缓存
  let roots = null

  const load = async (path) => {
    current = path
    pathInput.value = path
    pathInput.placeholder = ''
    confirmBtn.disabled = false
    upBtn.disabled = path === '/'
    listEl.innerHTML = '<div class="dir-empty">加载中…</div>'
    try {
      // 直接用 client.request，读取失败只提示在弹窗内，不污染对话流
      const res = await client.request('fs/readDirectory', { path })
      // 以 . 开头的目录（如 ~/.codex、.git）也要列出来，用户经常要选到这类隐藏目录
      const dirs = (res.entries || [])
        .filter((entry) => entry.isDirectory)
        .sort((a, b) => a.fileName.localeCompare(b.fileName))
      listEl.innerHTML = dirs.length
        ? dirs
            .map(
              (dir) =>
                `<div class="dir-row" data-path="${escapeHtml(joinPath(path, dir.fileName))}">📁 ${escapeHtml(dir.fileName)}</div>`,
            )
            .join('')
        : '<div class="dir-empty">没有子目录</div>'
    } catch (error) {
      listEl.innerHTML = `<div class="dir-empty">读取失败：${escapeHtml(error.message)}</div>`
    }
  }

  // 「我的电脑」层：列出磁盘根，从盘符根再按「上一级」或直接点盘符都会到这里
  const loadRoots = async () => {
    current = null
    pathInput.value = ''
    pathInput.placeholder = '我的电脑'
    confirmBtn.disabled = true
    upBtn.disabled = true
    if (!roots) {
      listEl.innerHTML = '<div class="dir-empty">加载中…</div>'
      try {
        const res = await client.fsRoots()
        roots = Array.isArray(res?.roots) ? res.roots : []
      } catch (error) {
        roots = []
        listEl.innerHTML = `<div class="dir-empty">读取磁盘失败：${escapeHtml(error.message)}</div>`
        return
      }
    }
    listEl.innerHTML = roots.length
      ? roots.map((root) => `<div class="dir-row" data-path="${escapeHtml(root)}">💽 ${escapeHtml(root)}</div>`).join('')
      : '<div class="dir-empty">没有可用的磁盘</div>'
  }

  listEl.addEventListener('click', (e) => {
    const row = e.target.closest('[data-path]')
    if (row) load(row.dataset.path)
  })
  upBtn.addEventListener('click', () => {
    const up = parentDir(current)
    if (up === null) loadRoots()
    else if (up !== current) load(up)
  })
  pathInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    // 停在「我的电脑」层时输入框为空，直接回车不做跳转，避免去读一个无效路径
    const next = normalizeDirPath(pathInput.value)
    if (next) load(next)
  })
  modal.querySelector('[data-cancel]').addEventListener('click', closeModal)
  confirmBtn.addEventListener('click', () => {
    if (!current) return
    setCwd(current)
    closeModal()
  })

  if (state.cwd) {
    await load(state.cwd)
    return
  }
  // 没有已选目录时：先探测磁盘根，Windows 落在「我的电脑」列表，其它平台直接进根目录
  await loadRoots()
  if (roots.length && !isWindowsPath(roots[0])) await load(roots[0])
}

// ---------- 会话管理 ----------
async function refreshThreads() {
  try {
    // 多拉一些历史记录，保证每个项目都能取到最近 10 条（展示时按项目再截断）
    const res = await client.request('thread/list', {
      limit: 100,
      sortKey: 'updated_at',
      sortDirection: 'desc',
    })
    // 子 agent 线程（parentThreadId 非空）不进入侧边栏 / 最近记录，只在主线程的协作卡片里体现
    const list = (res.data || []).filter((thread) => !thread?.parentThreadId)
    // 刚创建的会话可能尚未被 thread/list 收录：保留本地占位，避免被旧列表覆盖
    const pending = state.threads.filter(
      (thread) => thread._optimistic && !list.some((item) => item.id === thread.id),
    )
    // 刷新期间若当前会话仍在运行，保留 working 状态，避免服务端旧状态覆盖
    if (state.turnActive && state.threadId) {
      const current = list.find((thread) => thread.id === state.threadId)
      if (current && current.status?.type !== 'active') current.status = { type: 'active' }
    }
    state.threads = [...pending, ...list]
    renderThreadList()
  } catch {
    // 会话列表失败不阻塞主流程
  }
  return state.threads
}

// 更新某个会话在列表中的状态并重绘；未在列表中的会话忽略（下次 thread/list 会补全）
function setThreadListStatus(threadId, status) {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread || !status) return
  const previousType = thread.status?.type
  thread.status = status
  // 运行状态类型未变化时不重绘列表，避免高频状态通知造成侧边栏闪动
  if (previousType === status.type) return
  renderThreadList()
}

// 会话标题更新后同步左侧列表与收藏快照，并重绘侧边栏与标题栏
function applyThreadName(threadId, name) {
  if (!threadId) return
  const thread = state.threads.find((t) => t.id === threadId)
  if (thread) thread.name = name || null
  const favorite = state.favoriteThreads.find((t) => t.id === threadId)
  if (favorite) {
    favorite.name = name || ''
    persistFavoriteThreads()
  }
  renderThreadList()
}

// 重命名会话：空标题跳过；失败由 request() 统一提示，界面保留原标题
async function renameThread(threadId, name) {
  const next = String(name ?? '').trim()
  if (!threadId || !next) return false
  const thread = state.threads.find((t) => t.id === threadId)
  const favorite = state.favoriteThreads.find((t) => t.id === threadId)
  const previous = thread?.name || favorite?.name || ''
  if (next === previous) return true
  try {
    await request('thread/name/set', { threadId, name: next })
  } catch {
    return false
  }
  // 服务端通知与响应先后顺序不定，这里兜底同步一次，保证界面立即更新
  applyThreadName(threadId, next)
  return true
}

// 项目默认取目录最后一段作为名称；根目录与缺失目录保留可读名称
// 路径分隔符同时兼容 Unix 的 / 与 Windows 的 \，保证 Windows 路径也能取到最后一段
function pathBasename(path) {
  return String(path ?? '')
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() || ''
}

function defaultProjectName(cwd) {
  return pathBasename(cwd) || cwd || '未指定项目'
}

// 项目展示名优先使用用户自定义名称，没有自定义时回落到目录名
function projectDisplayName(cwd) {
  return state.projectNames.get(cwd)?.trim() || defaultProjectName(cwd)
}

// 保存项目自定义名称；改回默认目录名时清理映射，避免残留无效覆盖
function setProjectName(cwd, name) {
  const next = String(name ?? '').trim()
  if (!cwd || !next) return false
  if (next === defaultProjectName(cwd)) state.projectNames.delete(cwd)
  else state.projectNames.set(cwd, next)
  persistProjectNames()
  renderComposerGit()
  return true
}

// 按项目（cwd）把会话分成二级折叠组，组顺序跟随最近更新时间
function groupThreadsByProject(threads) {
  const groups = new Map()
  for (const thread of threads) {
    const key = thread.cwd || ''
    if (!groups.has(key)) {
      const name = projectDisplayName(key)
      groups.set(key, { key, cwd: key, name, threads: [] })
    }
    groups.get(key).threads.push(thread)
  }
  return [...groups.values()]
}

// 判断会话是否已收藏到右侧栏
function isFavoriteThread(threadId) {
  return state.favoriteThreads.some((thread) => thread.id === threadId)
}

// 切换会话收藏状态：新收藏置顶并保存快照，取消时从右侧栏移除
function toggleFavorite(threadId) {
  const index = state.favoriteThreads.findIndex((thread) => thread.id === threadId)
  if (index >= 0) {
    state.favoriteThreads.splice(index, 1)
  } else {
    const thread = state.threads.find((item) => item.id === threadId)
    if (!thread) return
    state.favoriteThreads.unshift({
      id: thread.id,
      // 标题与首条消息预览分开保存，改名或清除自定义标题后仍能正确回落
      name: thread.name || '',
      preview: threadPreviewText(thread.preview) || '',
      cwd: thread.cwd || '',
      updatedAt: thread.updatedAt || Math.floor(Date.now() / 1000),
    })
  }
  persistFavoriteThreads()
  renderThreadList()
}

// 会话被删除或归档后，同步清理右侧收藏栏中的记录
function removeFavoriteThread(threadId) {
  const next = state.favoriteThreads.filter((thread) => thread.id !== threadId)
  if (next.length === state.favoriteThreads.length) return
  state.favoriteThreads = next
  persistFavoriteThreads()
}

// 正在行内编辑会话标题或项目名：暂停侧边栏重绘，结束编辑后再统一刷新
let titleEditing = false
// 左侧项目列表与右侧收藏、最近记录最近一次渲染的 HTML，内容未变时不触碰 DOM
let threadListHtml = null
let favoriteListHtml = null
let recentListHtml = null
// 收藏栏拖拽排序状态：按下手柄后记录指针信息，移动超过阈值才真正进入拖拽
let favoriteDrag = null
let favoriteDropTarget = null
let favoriteSuppressClick = false
let favoriteSuppressClickTimer = 0

// 行内编辑会临时替换 DOM 节点，进入/退出编辑时清掉缓存，确保下一次渲染能真正写回
function invalidateSidebarRenderCaches() {
  threadListHtml = null
  favoriteListHtml = null
  recentListHtml = null
}

// 清理收藏记录上的插入位置指示线
function clearFavoriteDropIndicator() {
  favoriteList.querySelectorAll('.drag-before, .drag-after').forEach((item) => {
    item.classList.remove('drag-before', 'drag-after')
  })
}

// 按指针纵坐标找到最近的收藏记录，并判断应插在该记录之前还是之后
function findFavoriteDropTarget(clientY) {
  if (!favoriteDrag) return null
  const items = [...favoriteList.querySelectorAll('[data-favorite-thread]')].filter(
    (item) => item.dataset.favoriteThread !== favoriteDrag.id,
  )
  if (!items.length) return null
  // 排除被拖拽记录后取最近邻，避免指针在记录内部移动时插入线跳到列表末尾
  let nearest = items[0]
  let nearestDistance = Infinity
  for (const item of items) {
    const rect = item.getBoundingClientRect()
    const distance = Math.abs(clientY - (rect.top + rect.height / 2))
    if (distance < nearestDistance) {
      nearestDistance = distance
      nearest = item
    }
  }
  const rect = nearest.getBoundingClientRect()
  return {
    item: nearest,
    id: nearest.dataset.favoriteThread,
    placeAfter: clientY > rect.top + rect.height / 2,
  }
}

// 拖拽时刷新插入指示线，并在指针靠近收藏栏上下边缘时自动滚动列表
function updateFavoriteDragTarget(clientX, clientY) {
  if (!favoriteDrag) return
  const sidebarRect = favoritesSidebar.getBoundingClientRect()
  const insideSidebar =
    clientX >= sidebarRect.left &&
    clientX <= sidebarRect.right &&
    clientY >= sidebarRect.top &&
    clientY <= sidebarRect.bottom
  if (!insideSidebar) {
    clearFavoriteDropIndicator()
    favoriteDropTarget = null
    return
  }
  const edge = 36
  if (clientY < sidebarRect.top + edge) favoritesSidebar.scrollTop -= 14
  else if (clientY > sidebarRect.bottom - edge) favoritesSidebar.scrollTop += 14
  clearFavoriteDropIndicator()
  favoriteDropTarget = findFavoriteDropTarget(clientY)
  if (!favoriteDropTarget) return
  favoriteDropTarget.item.classList.add(
    favoriteDropTarget.placeAfter ? 'drag-after' : 'drag-before',
  )
}

// 把收藏记录移动到目标记录之前或之后，并持久化新的展示顺序
function reorderFavoriteThread(threadId, targetId, placeAfter) {
  if (!threadId || !targetId || threadId === targetId) return false
  const from = state.favoriteThreads.findIndex((thread) => thread.id === threadId)
  if (from < 0) return false
  const previousOrder = state.favoriteThreads.map((thread) => thread.id).join('\n')
  const [moved] = state.favoriteThreads.splice(from, 1)
  const targetIndex = state.favoriteThreads.findIndex((thread) => thread.id === targetId)
  if (targetIndex < 0) {
    state.favoriteThreads.splice(from, 0, moved)
    return false
  }
  state.favoriteThreads.splice(targetIndex + (placeAfter ? 1 : 0), 0, moved)
  const nextOrder = state.favoriteThreads.map((thread) => thread.id).join('\n')
  if (nextOrder === previousOrder) return false
  persistFavoriteThreads()
  return true
}

// 结束收藏栏拖拽：按需提交排序结果，清理临时样式并恢复列表重绘
function finishFavoriteDrag(commit) {
  const drag = favoriteDrag
  if (!drag) return
  if (commit && favoriteDropTarget) {
    reorderFavoriteThread(drag.id, favoriteDropTarget.id, favoriteDropTarget.placeAfter)
  }
  clearFavoriteDropIndicator()
  drag.item.classList.remove('dragging')
  if (drag.started) {
    // 拖拽结束后浏览器可能补发 click，短暂抑制避免误打开会话
    favoriteSuppressClick = true
    clearTimeout(favoriteSuppressClickTimer)
    favoriteSuppressClickTimer = setTimeout(() => {
      favoriteSuppressClick = false
    }, 50)
  }
  favoriteDrag = null
  favoriteDropTarget = null
  try {
    if (drag.handle.hasPointerCapture?.(drag.pointerId)) {
      drag.handle.releasePointerCapture(drag.pointerId)
    }
  } catch {
    // 指针已失效时浏览器会自动释放捕获，这里无需额外处理
  }
  // 拖拽期间暂停了收藏栏重绘，结束时统一同步一次最新状态
  renderFavoriteList()
}

// 会话记录项：左侧项目分组与右侧「最近记录」共用，showProject 时在时间行补充所属项目名，
// showWorkflow 时用当前工作流步骤替代时间显示（最近记录专用）
function renderThreadItem(thread, { showProject = false, showWorkflow = false } = {}) {
  const active = thread.id === state.threadId ? ' active' : ''
  const favorited = isFavoriteThread(thread.id)
  const time = new Date(thread.updatedAt * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  // 当前进度：流水线已启动时显示「角色 · 状态」；没有流水线时回落到已识别的工作流阶段短名
  const pipelineBadge = showWorkflow ? pipelineThreadBadge(thread.id) : null
  const stage = showWorkflow && !pipelineBadge
    ? workflowStageById.get(state.workflowByThread.get(thread.id)?.activeId)
    : null
  const stepLabel = pipelineBadge?.text || (stage ? stage.short || stage.title : '未识别')
  const stepTitle = pipelineBadge?.title || stage?.title || '尚未识别工作流步骤'
  // 侧边栏只标记运行中的会话，ready 不显示
  const working = thread.status?.type === 'active'
  const cwd = thread.cwd || ''
  const projectName = projectDisplayName(cwd)
  return `
            <div class="thread-item${active}" data-thread="${escapeHtml(thread.id)}">
              <div class="thread-top">
                <div class="thread-preview">${escapeHtml(thread.name || threadPreviewText(thread.preview) || '新对话')}</div>
                <button class="thread-favorite${favorited ? ' active' : ''}" type="button"
                  data-thread-favorite="${escapeHtml(thread.id)}"
                  title="${favorited ? '取消收藏' : '收藏'}"
                  aria-label="${favorited ? '取消收藏' : '收藏'}"
                  aria-pressed="${favorited}">
                  ${FAVORITE_STAR_ICON}
                </button>
              </div>
              <div class="thread-time">
                ${showProject ? `<span class="favorite-project">${escapeHtml(projectName)}</span>` : ''}
                ${showWorkflow
                  ? `<span class="thread-step${pipelineBadge || stage ? '' : ' empty'}" title="${escapeHtml(stepTitle)}">${escapeHtml(stepLabel)}</span>`
                  : `<span>${time}</span>`}
                ${working ? '<span class="thread-state working">working</span>' : ''}
              </div>
            </div>`
}

// 右侧收藏栏：优先使用左侧列表里的最新会话信息，缺失时回落到收藏时保存的快照
function renderFavoriteList() {
  // 行内编辑标题或拖拽排序期间暂停重绘，避免替换节点打断交互
  if (titleEditing || favoriteDrag) return
  const countText = String(state.favoriteThreads.length)
  if (favoritesCount.textContent !== countText) favoritesCount.textContent = countText
  const html = !state.favoriteThreads.length
    ? '<div class="favorite-empty">点击左侧会话的星标收藏，方便持续跟踪</div>'
    : state.favoriteThreads
        .map((fav) => {
          const live = state.threads.find((thread) => thread.id === fav.id)
          const preview =
            live?.name || threadPreviewText(live?.preview) || fav.name || threadPreviewText(fav.preview) || '新对话'
          const cwd = live?.cwd || fav.cwd || ''
          const projectName = projectDisplayName(cwd)
          const updatedAt = Number(live?.updatedAt || fav.updatedAt) || 0
          const time = updatedAt
            ? new Date(updatedAt * 1000).toLocaleString('zh-CN', {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              })
            : ''
          const active = fav.id === state.threadId ? ' active' : ''
          const working = live?.status?.type === 'active'
          return `
        <div class="thread-item favorite-item${active}" data-favorite-thread="${escapeHtml(fav.id)}">
          <div class="thread-top">
            <span class="favorite-drag-handle" title="拖拽调整顺序 · Esc 取消" aria-hidden="true">
              ${FAVORITE_DRAG_ICON}
            </span>
            <div class="thread-preview">${escapeHtml(preview)}</div>
            <button class="thread-favorite active" type="button" data-favorite-remove="${escapeHtml(fav.id)}"
              title="取消收藏" aria-label="取消收藏" aria-pressed="true">
              ${FAVORITE_STAR_ICON}
            </button>
          </div>
          <div class="thread-time">
            <span class="favorite-project">${escapeHtml(projectName)}</span>
            ${time ? `<span>${time}</span>` : ''}
            ${working ? '<span class="thread-state working">working</span>' : ''}
          </div>
        </div>`
        })
        .join('')
  // HTML 未变化时不触碰 DOM，避免收藏栏在流式状态通知时整体重建
  if (favoriteListHtml !== html) {
    favoriteListHtml = html
    syncHtmlKeepingScroll(favoriteList, html, favoritesSidebar)
  }
  // 最近记录与收藏共用右侧滚动容器，渲染后一并刷新
  renderRecentList()
}

// ---------- Todo 全局页面 ----------
let todoListHtml = null
// 正在行内编辑的 Todo id：编辑期间暂停重绘，结束输入后再统一刷新
let todoEditingId = null

function makeTodoId() {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `todo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  )
}

// 新增待办：新条目置顶，空白内容不创建
function addTodo(text) {
  const value = String(text || '').trim()
  if (!value) return false
  const now = Date.now()
  state.todos.unshift({
    id: makeTodoId(),
    text: value.slice(0, 200),
    done: false,
    createdAt: now,
    updatedAt: now,
  })
  persistTodos()
  renderTodoList()
  return true
}

// 勾选 / 取消勾选：只切 done 状态，不改变排序
function toggleTodo(id) {
  const todo = state.todos.find((item) => item.id === id)
  if (!todo) return
  todo.done = !todo.done
  todo.updatedAt = Date.now()
  persistTodos()
  renderTodoList()
}

// 修改待办文本：空白内容视为取消，不覆盖原值
function updateTodoText(id, text) {
  const value = String(text || '').trim()
  const todo = state.todos.find((item) => item.id === id)
  if (!todo || !value || todo.text === value) return false
  todo.text = value.slice(0, 200)
  todo.updatedAt = Date.now()
  persistTodos()
  return true
}

function removeTodo(id) {
  const next = state.todos.filter((item) => item.id !== id)
  if (next.length === state.todos.length) return
  state.todos = next
  persistTodos()
  renderTodoList()
}

// 单条 Todo 的 HTML：已完成条目置灰划线，双击文本进入行内编辑
function renderTodoItem(todo) {
  return `
        <div class="todo-item${todo.done ? ' done' : ''}" data-todo-id="${escapeHtml(todo.id)}">
          <button class="todo-check" type="button" role="checkbox" aria-checked="${todo.done}"
            data-todo-toggle="${escapeHtml(todo.id)}" title="${todo.done ? '标记为未完成' : '标记为完成'}"
            aria-label="${todo.done ? '标记为未完成' : '标记为完成'}">
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2l2.4 2.4 4.6-5.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <span class="todo-text" data-todo-text="${escapeHtml(todo.id)}" title="双击编辑">${escapeHtml(todo.text)}</span>
          <button class="todo-remove" type="button" data-todo-remove="${escapeHtml(todo.id)}" title="删除待办" aria-label="删除待办">×</button>
        </div>`
}

// 渲染 Todo 列表：搜索框按关键字过滤；未完成条目在上，已完成条目合并到下方可折叠分组
function renderTodoList() {
  if (todoEditingId) return
  const total = state.todos.length
  const done = state.todos.filter((todo) => todo.done).length
  const countText = `${done}/${total}`
  if (todoCount.textContent !== countText) todoCount.textContent = countText
  const keyword = todoSearch.value.trim().toLowerCase()
  const visible = keyword
    ? state.todos.filter((todo) => todo.text.toLowerCase().includes(keyword))
    : state.todos
  const activeTodos = visible.filter((todo) => !todo.done)
  const doneTodos = visible.filter((todo) => todo.done)
  const doneCollapsed = state.todoDoneCollapsed
  let html = ''
  if (visible.length) {
    html += activeTodos.map(renderTodoItem).join('')
    // 已完成分组标题可点击折叠/展开，折叠时隐藏内部条目但保留数量
    if (doneTodos.length) {
      html += `
        <div class="todo-done-group${doneCollapsed ? ' collapsed' : ''}">
          <button class="todo-done-toggle" type="button" data-todo-done-toggle
            aria-expanded="${!doneCollapsed}" title="${doneCollapsed ? '展开已完成待办' : '折叠已完成待办'}">
            <svg class="project-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span>已完成</span>
            <span class="todo-done-count">${doneTodos.length}</span>
          </button>
          <div class="todo-done-items">${doneTodos.map(renderTodoItem).join('')}</div>
        </div>`
    }
  } else {
    html = `<div class="favorite-empty">${total ? '没有匹配的待办' : '暂无待办，输入内容按 Enter 添加'}</div>`
  }
  if (todoListHtml === html) return
  todoListHtml = html
  syncHtmlKeepingScroll(todoList, html, todoSidebar)
}

// 双击 Todo 文本进入行内编辑：Enter 或失焦保存，Esc 取消
function beginTodoEdit(textEl) {
  if (todoEditingId) return
  const item = textEl.closest('[data-todo-id]')
  const id = item?.dataset.todoId
  const todo = state.todos.find((entry) => entry.id === id)
  if (!todo) return
  todoEditingId = id
  const editor = document.createElement('input')
  editor.className = 'todo-edit-input'
  editor.type = 'text'
  editor.maxLength = 200
  editor.value = todo.text
  editor.setAttribute('aria-label', '编辑待办')
  textEl.replaceWith(editor)
  editor.focus()
  editor.select()
  let finished = false
  const finish = (commit) => {
    if (finished) return
    finished = true
    const value = editor.value
    todoEditingId = null
    if (commit) updateTodoText(id, value)
    // 编辑期间暂停了重绘，结束时清掉缓存强制写回最新列表
    todoListHtml = null
    renderTodoList()
  }
  editor.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      finish(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    }
  })
  editor.addEventListener('blur', () => finish(true))
}

// 最近记录按更新时间倒序截取前 N 条，过滤已移除项目；渲染与上下切换共用同一顺序
function getRecentThreads() {
  return state.threads
    .filter((thread) => !state.hiddenProjects.has(thread.cwd || ''))
    .slice()
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .slice(0, MAX_RECENT_THREADS)
}

// 按最近记录展示顺序把 active 切到上一条/下一条；当前会话不在列表里时落到第一条
function stepRecentThread(direction) {
  const recentThreads = getRecentThreads()
  if (!recentThreads.length) return
  const currentIndex = recentThreads.findIndex((thread) => thread.id === state.threadId)
  if (currentIndex === -1) {
    openThread(recentThreads[0].id).then(() => revealThreadInSidebar(recentThreads[0].id))
    return
  }
  const nextIndex = currentIndex + (direction === 'prev' ? -1 : 1)
  const nextThread = recentThreads[nextIndex]
  if (!nextThread || nextThread.id === state.threadId) return
  openThread(nextThread.id).then(() => revealThreadInSidebar(nextThread.id))
}

// 右侧「最近记录」：跨项目按更新时间倒序取最近 10 条，不受项目折叠状态影响
function renderRecentList() {
  // 行内编辑标题或拖拽排序期间暂停重绘，避免替换节点打断交互
  if (titleEditing || favoriteDrag) return
  // 从侧边栏移除的项目同样不出现，避免与右键「移除项目」的意图冲突
  const recentThreads = getRecentThreads()
  const recentCollapsed = state.recentCollapsed
  const html = recentThreads.length
    ? `
        <div class="project-group recent-group${recentCollapsed ? ' collapsed' : ''}">
          <div class="project-header">
            <button class="project-toggle" type="button" data-recent-toggle
              aria-expanded="${!recentCollapsed}" title="按更新时间倒序展示最近 ${MAX_RECENT_THREADS} 条历史记录 · ↑ / ↓ 切换会话">
              <svg class="project-arrow" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span class="project-meta">
                <span class="project-title-row">
                  <span class="project-name">最近记录</span>
                  <span class="project-count">${recentThreads.length}</span>
                </span>
              </span>
            </button>
          </div>
          <div class="project-threads recent-threads">${recentThreads
            .map((thread) => renderThreadItem(thread, { showProject: true, showWorkflow: true }))
            .join('')}</div>
        </div>`
    : ''
  // HTML 未变化时不触碰 DOM，避免流式状态通知重建右侧最近记录
  if (recentListHtml === html) return
  recentListHtml = html
  syncHtmlKeepingScroll(recentList, html, favoritesSidebar)
}

function renderThreadList() {
  // 行内编辑标题期间暂停重绘，避免流式状态通知重建 DOM 打断输入
  if (titleEditing) return
  // 顶部标题跟随当前会话：切换会话、新建会话、状态变化都会经过这里
  // 从右侧栏打开旧会话时，列表可能没有该记录，回落到收藏快照保持标题正确
  const current =
    state.threads.find((t) => t.id === state.threadId) ||
    state.favoriteThreads.find((t) => t.id === state.threadId)
  setChatTitle(current)
  const groups = visibleProjectGroups()
  renderProjectFooter(groups)
  syncGitWatch(groups)
  const groupsHtml = groups
    .map((group) => {
      const collapsed = !state.expandedProjects.has(group.key)
      // 当前打开的会话属于该项目时，高亮项目标题作为会话页面的归属提示
      const projectActive = group.threads.some((thread) => thread.id === state.threadId)
      const safeName = escapeHtml(group.name)
      const branch = state.gitBranches[group.cwd] || ''
      // 项目名下方展示当前 git 分支；非 git 仓库不显示这一行
      const branchHtml = branch
        ? `<span class="project-branch" title="当前分支：${escapeHtml(branch)}">
            <svg class="project-branch-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="4" cy="3.5" r="1.5"/>
              <circle cx="4" cy="12.5" r="1.5"/>
              <circle cx="12" cy="4.5" r="1.5"/>
              <path d="M4 5v6M12 6c0 2.6-1.6 4.1-4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            </svg>
            <span class="project-branch-name">${escapeHtml(branch)}</span>
          </span>`
        : ''
      // 每个项目只展示最近 10 条历史记录，避免单个项目撑长侧边栏
      const shownThreads = group.threads.slice(0, MAX_THREADS_PER_PROJECT)
      // 当前打开的会话若不在最近 10 条内，仍补进来，保证从收藏栏打开后能定位到它
      if (state.threadId && !shownThreads.some((thread) => thread.id === state.threadId)) {
        const currentThread = group.threads.find((thread) => thread.id === state.threadId)
        if (currentThread) shownThreads.push(currentThread)
      }
      const threads = shownThreads.map((thread) => renderThreadItem(thread)).join('')
      return `
        <div class="project-group${collapsed ? ' collapsed' : ''}${projectActive ? ' active' : ''}" data-project="${escapeHtml(group.key)}">
          <div class="project-header">
            <button class="project-toggle" type="button" data-project-toggle="${escapeHtml(group.key)}"
              aria-expanded="${!collapsed}" title="${escapeHtml(group.cwd || '未指定项目')} · 双击项目名重命名 · Enter 保存 · Esc 取消">
              <svg class="project-arrow" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span class="project-meta">
                <span class="project-title-row">
                  <span class="project-name">${safeName}</span>
                  <span class="project-count">${shownThreads.length}</span>
                </span>
                ${branchHtml}
              </span>
            </button>
            <button class="project-new" type="button" data-project-new="${escapeHtml(group.cwd)}"
              title="在 ${safeName} 中新对话" aria-label="在 ${safeName} 中新对话">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <div class="project-threads">${threads}</div>
        </div>`
    })
    .join('')
  const html = groupsHtml
  // HTML 未变化时不碰 DOM，流式状态通知不会重建左侧列表
  if (threadListHtml !== html) {
    threadListHtml = html
    syncHtmlKeepingScroll(threadList, html, threadList)
    syncProjectHeaderHeights()
  }
  renderFavoriteList()
}

// 项目标题高度会因是否展示分支行而不同，测量后写入 CSS 变量，供吸顶的当前会话行定位
function syncProjectHeaderHeights() {
  for (const group of threadList.querySelectorAll('.project-group')) {
    const header = group.querySelector('.project-header')
    const height = header?.offsetHeight || 0
    // 侧边栏收起时高度为 0，保留上一次测量值或 CSS 兜底值
    if (height <= 0) continue
    const next = `${height}px`
    if (group.style.getPropertyValue('--project-header-height') !== next) {
      group.style.setProperty('--project-header-height', next)
    }
  }
}

// 把可见项目与当前会话的 cwd 同步给服务端，服务端监听 .git 并推送分支与未提交文件状态
function syncGitWatch(groups) {
  const cwds = [...new Set([...groups.map((group) => group.cwd), state.cwd].filter(Boolean))]
  const key = cwds.join('\n')
  if (key === gitWatchKey) return
  gitWatchKey = key
  gitWatchCwds = cwds
  client.watchGit(cwds)
}

// 主动让服务端重新读取 git 状态：新增未跟踪文件不会改动 .git，需要前端触发刷新
function scheduleGitRefresh(delay = 300) {
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer)
  gitRefreshTimer = setTimeout(() => {
    gitRefreshTimer = 0
    if (gitWatchCwds.length) client.watchGit(gitWatchCwds)
  }, delay)
}

// 当前可见的项目分组：排除右键移除的项目
function visibleProjectGroups() {
  return groupThreadsByProject(state.threads).filter(
    (group) => !state.hiddenProjects.has(group.key),
  )
}

// 侧边栏底部栏：左侧显示项目数量，右侧为「折叠全部」按钮（全部折叠后禁用）
function renderProjectFooter(groups) {
  const countText = String(groups.length)
  if (sidebarProjectCount.textContent !== countText) sidebarProjectCount.textContent = countText
  const hasGroups = groups.length > 0
  const allCollapsed = hasGroups && groups.every((group) => !state.expandedProjects.has(group.key))
  const disabled = !hasGroups || allCollapsed
  if (btnCollapseProjects.disabled !== disabled) btnCollapseProjects.disabled = disabled
  if (btnCollapseProjects.title !== '折叠全部') btnCollapseProjects.title = '折叠全部'
  if (btnCollapseProjects.getAttribute('aria-label') !== '折叠全部') {
    btnCollapseProjects.setAttribute('aria-label', '折叠全部')
  }
}

// 手风琴模式：用户在侧栏手动展开指定项目时，收起其余项目
function expandOnlyProject(cwd) {
  state.expandedProjects.clear()
  if (cwd) state.expandedProjects.add(cwd)
}

// 折叠全部可见项目
function collapseAllProjects() {
  if (!state.expandedProjects.size) return
  state.expandedProjects.clear()
  renderThreadList()
}

// 从右侧栏打开会话后，仅在所属项目已手动展开时定位左侧具体记录
async function revealThreadInSidebar(threadId) {
  if (!threadId || state.threadId !== threadId) return
  let groups = visibleProjectGroups()
  let group = groups.find((item) => item.threads.some((thread) => thread.id === threadId))
  if (!group) {
    // 收藏可能指向当前列表尚未加载的历史会话，刷新一次再定位
    await refreshThreads()
    if (state.threadId !== threadId) return
    groups = visibleProjectGroups()
    group = groups.find((item) => item.threads.some((thread) => thread.id === threadId))
  }
  if (!group) return
  // 项目分组的展开状态完全由用户手动控制，不随当前会话切换而变化
  if (!state.expandedProjects.has(group.key)) return
  // 左侧边栏收起时先展开，否则没有可滚动的容器
  if (state.sidebarCollapsed.left) toggleSidebar('left')
  const groupEl = threadList.querySelector(`.project-group[data-project="${CSS.escape(group.key)}"]`)
  const itemEl = groupEl?.querySelector(`.thread-item[data-thread="${CSS.escape(threadId)}"]`)
  if (!groupEl || !itemEl) return
  // 先把项目标题滚到侧边栏顶部，再让目标记录完整可见
  threadList.scrollTop += groupEl.getBoundingClientRect().top - threadList.getBoundingClientRect().top
  itemEl.scrollIntoView({ block: 'nearest' })
}

// 顶部标题栏：显示当前会话标题，没有会话时显示"新对话"
function setChatTitle(thread) {
  const titleEl = document.querySelector('#chat-title')
  if (!titleEl) return
  // 没有会话时隐藏标题编辑入口；只在状态变化时写入，避免高频状态刷新触发重排
  const hideRename = !state.threadId
  if (btnRenameThread.hidden !== hideRename) btnRenameThread.hidden = hideRename
  // 启动期间尚未确定要打开的会话，标题先留空，避免闪现「新对话」
  if (!thread && state.booting) {
    if (titleEl.textContent) titleEl.textContent = ''
    if (titleEl.hasAttribute('title')) titleEl.removeAttribute('title')
    return
  }
  const nextTitle = thread?.name || threadPreviewText(thread?.preview) || '新对话'
  if (titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle
  if (state.threadId) {
    const titleHint = '双击编辑标题 · Enter 保存 · Esc 取消'
    if (titleEl.title !== titleHint) titleEl.title = titleHint
  } else if (titleEl.hasAttribute('title')) {
    titleEl.removeAttribute('title')
  }
}

// 行内编辑会话标题或项目名：Enter/失焦保存，Esc 取消，空内容视为取消
function beginTitleEdit(
  displayEl,
  threadId,
  inputClass,
  { inPlace = false, onSave = null, placeholder = '输入对话标题', ariaLabel = '编辑对话标题' } = {},
) {
  if (!displayEl || (!threadId && !onSave) || titleEditing) return
  const original = displayEl.textContent
  const editor = document.createElement('input')
  editor.type = 'text'
  editor.className = inputClass
  editor.value = original
  editor.maxLength = 120
  editor.spellcheck = false
  editor.placeholder = placeholder
  editor.setAttribute('aria-label', ariaLabel)

  titleEditing = true
  if (inPlace) {
    displayEl.textContent = ''
    displayEl.appendChild(editor)
  } else {
    displayEl.replaceWith(editor)
  }
  editor.focus()
  editor.select()

  let finished = false
  const finish = async (commit) => {
    if (finished) return
    finished = true
    const next = editor.value.trim()
    // 取消、空标题或未修改时直接恢复原标题，不发送请求
    if (!commit || !next || next === original.trim()) {
      titleEditing = false
      // 行内编辑直接改过 DOM，必须让侧边栏缓存失效，renderThreadList 才会把输入框还原成标题
      invalidateSidebarRenderCaches()
      renderThreadList()
      return
    }
    editor.disabled = true
    await (onSave ? onSave(next) : renameThread(threadId, next))
    titleEditing = false
    invalidateSidebarRenderCaches()
    renderThreadList()
  }

  editor.addEventListener('keydown', (e) => {
    // 中文输入法组合输入期间按 Enter 是确认候选词，不提交标题
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      finish(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    }
  })
  editor.addEventListener('blur', () => finish(true))
  editor.addEventListener('click', (e) => e.stopPropagation())
  editor.addEventListener('dblclick', (e) => e.stopPropagation())
  editor.addEventListener('pointerdown', (e) => e.stopPropagation())
}

// 顶部标题栏编辑当前会话标题
function beginChatTitleEdit() {
  if (!state.threadId || titleEditing) return
  const titleEl = document.querySelector('#chat-title')
  if (titleEl) beginTitleEdit(titleEl, state.threadId, 'chat-title-input', { inPlace: true })
}

// 侧边栏会话行内重命名：优先编辑触发右键的那一栏，找不到时回落到标题栏
function beginSidebarTitleEdit(threadId, source = '') {
  if (!threadId || titleEditing) return
  // 同一会话可能同时出现在项目分组与右侧「最近记录」中，按来源确定第一优先级
  const selector = `[data-thread="${CSS.escape(threadId)}"]`
  const containers = source === 'recent' ? [recentList, threadList] : [threadList, recentList]
  const items = containers.flatMap((container) => [...container.querySelectorAll(selector)])
  const item = items.find((node) => node.offsetParent !== null) || items[0]
  const preview = item?.querySelector('.thread-preview')
  if (preview) beginTitleEdit(preview, threadId, 'thread-title-input')
  else if (state.threadId === threadId) beginChatTitleEdit()
}

// 左侧项目名行内重命名：复用标题编辑交互，保存到当前 profile 的项目名映射
function beginProjectNameEdit(projectKey) {
  if (!projectKey || titleEditing) return
  const group = threadList.querySelector(`.project-group[data-project="${CSS.escape(projectKey)}"]`)
  const displayEl = group?.querySelector('.project-name')
  if (!displayEl) return
  beginTitleEdit(displayEl, null, 'project-name-input', {
    placeholder: '输入项目名称',
    ariaLabel: '编辑项目名称',
    onSave: (name) => setProjectName(projectKey, name),
  })
}

let openThreadSeq = 0

async function openThread(threadId) {
  // 切换前先保存当前会话的选择，避免未触发 change 时丢失
  saveCurrentThreadPref()
  // 切换会话时放弃尚未完成的自动恢复，避免旧会话的重试落到新会话上
  cancelContextRecovery()
  const seq = ++openThreadSeq
  const res = await request('thread/read', { threadId, includeTurns: true })
  if (seq !== openThreadSeq) return
  // 在真正切走前把当前会话的流式内容快照到内存，避免清空 DOM 后丢失
  snapshotCurrentThread()
  const cached = getCachedThreadSession(threadId)
  state.threadId = threadId
  // 每个会话都带一份角色流水线：没有记录时建一份 idle 的，四角色全部显示未开始
  ensurePipeline(threadId)
  // 步骤条立刻切到该会话自己的状态（先用已保存的，条目渲染完后再按对话流重新识别校准）
  const savedWorkflow = state.workflowByThread.get(threadId)
  workflowActiveId = savedWorkflow?.activeId ?? null
  workflowActiveHit = savedWorkflow?.activeHit ?? ''
  // 切到新会话时：跟随模式对齐新会话已保存的 active（没有就隐藏，等对话流识别后再跟随）；手动固定的步骤保持不变
  if (workflowFollowActive) workflowExpandedId = stageForRole(activeRoleId()) || workflowActiveId
  workflowSig = ''
  workflowPanelSig = ''
  state.tokenUsage = cached?.tokenUsage || null
  state.items.clear()
  state.expandedChanges = new Set(cached?.expandedChanges || [])
  state.finishedTurns = new Set()
  renderedPipelineTraceKeys = new Set()
  resetTraceUi()
  threadRendering = true
  conversation.innerHTML = ''
  resetPendingRender()
  // 重建期间先按空闲渲染，避免把历史里的所有 agent 消息都标成流式光标
  setTurnActive(false)
  renderContextUsage()
  // 先清空上一会话的文件变更汇总，历史条目渲染时会重新填充
  renderFileChanges()

  setCwd(res.thread.cwd)
  if (cached) {
    // 切回曾打开过的会话时优先用内存缓存，保留切走前以及后台期间生成的内容
    renderCachedThreadSession(cached)
  } else {
    for (const turn of res.thread.turns || []) {
      const before = conversation.children.length
      for (const item of turn.items || []) {
        // 历史回放关闭逐条滚动与逐条文件变更刷新，全部渲染完再统一处理
        const entry = renderItem(item, { scroll: false, syncChanges: false, animate: false })
        if (entry) entry.turnId = turn.id
      }
      // 已完成/已中断的历史轮次补上结束分割线；进行中的轮次等 turn/completed 再补
      if (conversation.children.length > before && turn.status && turn.status !== 'inProgress') {
        appendTurnDivider(turn.id, { scroll: false })
      }
    }
  }
  // 历史条目已全部落位，恢复流水线留痕的按回合插入能力并重建缺失节点
  threadRendering = false
  renderPipelineConversationTraces({ scroll: false })
  // 历史回放期间跳过了逐条刷新，整屏渲染完成后统一刷新一次右侧文件变更栏
  renderFileChanges()
  refreshTurnRail()
  // 历史会话加载完成后按条目重新识别工作流阶段（切换会话时用新会话的条目重算）
  workflowSig = ''
  workflowPanelSig = ''
  refreshWorkflowFromConversation()
  renderPipelineCard()
  syncThreadStatus(res.thread)
  // read 来自磁盘历史，可能尚未包含正在运行的 turn；以缓存里的运行状态兜底，等 resume 再校准
  if (cached?.turnActive && !state.turnActive) setTurnActive(true, cached.turnId)
  if (!conversation.children.length) renderWelcome()
  renderThreadList()
  // 历史渲染完贴到底部，并恢复自动跟随
  autoFollow.on = true
  maybeScroll(true)

  // 重新加入该 thread，后续事件才会继续推送
  const resumed = await request('thread/resume', { threadId })
  if (seq !== openThreadSeq) return
  // resume 返回的线程状态比 read 更新，再校准一次
  syncThreadStatus(resumed.thread)
  // 后台快速模式若停在“等待启动下一角色”，切回会话后继续执行
  resumeFastPipelineIfNeeded()
  // 只恢复当前 profile 下保存的选择；跨 profile 的旧会话沿用当前 profile 的默认模型与强度
  const pref = state.threadPrefs.get(threadId)
  if (pref?.model && [...modelSelect.options].some((o) => o.value === pref.model)) {
    modelSelect.value = pref.model
    state.model = pref.model
  }
  if (pref?.effort) state.effort = pref.effort
  // 旧会话没有保存权限模式时沿用当前选择；首次启动默认即为全部权限
  state.permissionMode = normalizePermissionMode(pref?.permissionMode ?? state.permissionMode)
  permissionSelect.value = state.permissionMode
  renderEffortOptions()
}

async function newThread() {
  // 切换前先保存当前会话的选择
  saveCurrentThreadPref()
  // 主动新建会话时取消尚未完成的自动恢复
  cancelContextRecovery()
  openThreadSeq++
  // 保留当前会话缓存，之后从侧边栏切回仍能看到本轮内容
  snapshotCurrentThread()
  autoFollow.on = true
  state.threadId = null
  state.tokenUsage = null
  // 全新会话重新回到默认流程模式：极速模式
  state.pipelineModeDraft = 'turbo'
  state.items.clear()
  state.expandedChanges = new Set()
  state.finishedTurns = new Set()
  renderedPipelineTraceKeys = new Set()
  resetTraceUi()
  threadRendering = false
  setTurnActive(false)
  resetPendingRender()
  renderFileChanges()
  renderContextUsage()
  renderWelcome()
  resetWorkflowForThread()
  renderThreadList()
  input.focus()
}

// ---------- 侧边栏右键菜单 ----------
// 按右键对象切换菜单项：项目显示「重命名」「移除」，历史记录显示「重命名」「删除」
function openContextMenu(x, y, { type, value, source = '' }) {
  const actions =
    type === 'project' ? ['rename-thread', 'remove-project'] : ['rename-thread', 'delete-thread']
  contextMenuItems.forEach((item) => {
    item.hidden = !actions.includes(item.dataset.contextAction)
  })
  contextMenu.dataset.targetType = type
  contextMenu.dataset.target = value
  contextMenu.dataset.source = source
  contextMenu.hidden = false
  // 先显示再按实际尺寸校正位置，避免菜单超出视口
  const rect = contextMenu.getBoundingClientRect()
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))
  contextMenu.style.left = `${left}px`
  contextMenu.style.top = `${top}px`
}

function closeContextMenu() {
  if (contextMenu.hidden) return
  contextMenu.hidden = true
  delete contextMenu.dataset.targetType
  delete contextMenu.dataset.target
  delete contextMenu.dataset.source
}

// 项目「移除」：仅从侧边栏隐藏该项目分组，底层历史会话保持不变
function removeProject(cwd) {
  if (typeof cwd !== 'string') return
  state.hiddenProjects.add(cwd)
  persistHiddenProjects()
  renderThreadList()
}

// 历史记录「删除」：调用 thread/delete 永久删除会话并同步本地状态
async function deleteThread(threadId) {
  if (!threadId || !state.threads.some((t) => t.id === threadId)) return
  try {
    await request('thread/delete', { threadId })
  } catch {
    return
  }
  state.threads = state.threads.filter((t) => t.id !== threadId)
  removeFavoriteThread(threadId)
  // 会话删除后一并清掉它的角色流水线记录
  state.pipelineByThread.delete(threadId)
  client.savePipeline(threadId, null)
  // 移除当前会话时回到欢迎屏，避免继续向已移除的会话发送消息
  if (state.threadId === threadId) newThread()
  else renderThreadList()
  // newThread 会先保存当前会话偏好，所以偏好清理放在最后
  state.threadPrefs.delete(threadId)
  persistThreadPrefs()
}

// ---------- 粘贴图片 ----------
// 待发送的粘贴图片：{ id, name, dataUrl }，发送时转成 UserInput.image
const pendingImages = []
let nextImageId = 1
const MAX_PENDING_IMAGES = 8 // 单条消息最多附带图片数，避免误粘贴整批截图撑爆上下文
const MAX_IMAGE_BYTES = 20 * 1024 * 1024 // 单张图片上限 20 MB，与模型侧图片输入上限一致
// 模型侧支持的图片格式：剪贴板偶尔会给出 SVG/HEIC 等，提前拦下避免发送后才报错
const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])

// 从剪贴板事件里提取图片文件：截图工具粘贴时表现为 kind=file、type=image/* 的 DataTransferItem
function clipboardImageFiles(clipboardData) {
  if (!clipboardData) return []
  const files = []
  for (const item of clipboardData.items || []) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  // 部分环境 items 为空，退回到 files 列表兜底
  if (!files.length) {
    for (const file of clipboardData.files || []) {
      if (file.type.startsWith('image/')) files.push(file)
    }
  }
  return files
}

// FileReader 读取为 data URL：app-server 的 UserInput.image 只接受 base64 data URL
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

// 把粘贴的图片文件追加到待发送列表，先校验数量与大小再读取，避免无效图片进入内存
async function addPendingImages(files) {
  const room = MAX_PENDING_IMAGES - pendingImages.length
  if (room <= 0) {
    appendError(`单条消息最多附带 ${MAX_PENDING_IMAGES} 张图片`)
    return
  }
  if (files.length > room) {
    appendError(`单条消息最多附带 ${MAX_PENDING_IMAGES} 张图片，已忽略多余的 ${files.length - room} 张`)
  }
  for (const file of files.slice(0, room)) {
    if (!SUPPORTED_IMAGE_TYPES.has(file.type)) {
      appendError(`不支持的图片格式 ${file.type || '未知'}，仅支持 PNG / JPEG / WebP / GIF`)
      continue
    }
    if (file.size > MAX_IMAGE_BYTES) {
      appendError(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，未添加`)
      continue
    }
    try {
      const dataUrl = await readFileAsDataUrl(file)
      const id = nextImageId++
      pendingImages.push({
        id,
        name: file.name || `粘贴图片-${id}.png`,
        dataUrl,
      })
    } catch {
      appendError('读取粘贴的图片失败')
    }
  }
  renderPendingImages()
}

// 渲染输入框上方的图片缩略图条，没有待发送图片时整体隐藏
function renderPendingImages() {
  attachmentsEl.hidden = !pendingImages.length
  attachmentsEl.innerHTML = ''
  for (const image of pendingImages) {
    const thumb = el(`
      <div class="composer-thumb" data-image-id="${image.id}">
        <img alt="" draggable="false" />
        <button class="composer-thumb-remove" type="button" title="移除图片" aria-label="移除图片">×</button>
      </div>`)
    // data URL 通过属性赋值写入，避免拼接进 HTML
    const img = thumb.querySelector('img')
    img.src = image.dataUrl
    img.alt = image.name
    thumb.querySelector('.composer-thumb-remove').addEventListener('click', () => {
      const index = pendingImages.findIndex((item) => item.id === image.id)
      if (index < 0) return
      pendingImages.splice(index, 1)
      renderPendingImages()
      input.focus()
    })
    attachmentsEl.appendChild(thumb)
  }
}

// ---------- 发送与中断 ----------
// 把 thread/start 返回的新会话接入本地状态与侧边栏；新建会话与上下文超限自动新建共用
function adoptStartedThread(res, text = '') {
  const thread = res.thread
  state.threadId = thread.id
  state.tokenUsage = null
  renderContextUsage()
  // 新会话创建后立即记住当前模型/强度/权限选择
  saveCurrentThreadPref()
  const cwd = res.cwd || thread.cwd || state.cwd || ''
  setCwd(cwd)
  // 在被移除的项目里新建会话时恢复该项目分组，避免新会话不可见
  if (state.hiddenProjects.delete(cwd)) persistHiddenProjects()
  // 新会话所属项目不自动展开，保持用户手动设置的侧栏折叠状态
  // thread/list 可能尚未收录刚创建的会话，先用本地占位立即渲染项目与历史记录
  const now = Math.floor(Date.now() / 1000)
  const optimistic = {
    ...thread,
    cwd: thread.cwd || cwd,
    preview: thread.preview || text || '',
    updatedAt: thread.updatedAt || now,
    status: { type: 'idle' },
    _optimistic: true,
  }
  state.threads = [optimistic, ...state.threads.filter((item) => item.id !== thread.id)]
  renderThreadList()
  return thread
}

async function ensureThread(text) {
  if (state.threadId) return
  const permission = getPermissionPreset(state.permissionMode)
  const res = await request('thread/start', {
    model: state.model,
    approvalPolicy: permission.approvalPolicy,
    sandbox: permission.sandbox,
    cwd: state.cwd,
  })
  adoptStartedThread(res, text)
}

// quickPrompt 非空时发送预设用户提示词，不改动输入框里的草稿和待发图片
async function send(quickPrompt = null, sendOptions = null) {
  // 自动压缩/新建会话期间不允许再发新消息，避免和恢复流程抢同一个线程
  if (contextRecovery.active) {
    if (!contextRecovery.waitNoticeShown) {
      contextRecovery.waitNoticeShown = true
      appendSystem('正在自动处理上下文超限，请稍候…')
    }
    return
  }

  const fromQuickPrompt = typeof quickPrompt === 'string'
  const text = fromQuickPrompt ? quickPrompt.trim() : input.value.trim()
  if (!text && (fromQuickPrompt || !pendingImages.length)) return

  // 发送前先取走当前待发图片并清空输入区，避免异步请求期间重复提交
  const images = fromQuickPrompt ? [] : pendingImages.splice(0)
  if (!fromQuickPrompt) {
    input.value = ''
    input.style.height = 'auto'
    renderPendingImages()
  }
  conversation.querySelector('.welcome')?.remove()

  // 角色流水线：发送前判定这条消息落在哪个角色（只读判定，不改状态），
  // 再把角色契约拼进发给模型的文本最前面；展示给用户的气泡仍只显示原始输入
  const skipPipeline = sendOptions?.skipPipeline === true
  const pipelineCtx = skipPipeline ? null : buildPipelineSendContext(text)
  const wireText = pipelineCtx
    ? buildRoleWireText(pipelineCtx.roleId, text, {
        round: pipelineCtx.round,
        kind: pipelineCtx.intake?.kind ?? pipelineCtx.kind ?? '',
        fastMode: isPipelineCtxFastMode(pipelineCtx),
        // 新一轮需求开始时上一轮的汇报 md 不能带进新任务
        freshCycle: pipelineCtx.mode === 'new-cycle',
      })
    : text

  // UserInput 数组：有文本才带 text 项，图片按协议转成 data URL 的 image 项
  const userInput = []
  if (wireText) userInput.push({ type: 'text', text: wireText, text_elements: [] })
  for (const image of images) userInput.push({ type: 'image', url: image.dataUrl })
  // 本地乐观气泡用原始输入，不带角色契约
  const displayInput = []
  if (text) displayInput.push({ type: 'text', text, text_elements: [] })
  for (const image of images) displayInput.push({ type: 'image', url: image.dataUrl })

  // 不等 thread/start 或 turn/start 返回，先把用户气泡放进对话流，避免发送后长时间无反馈
  const userMessageId = nextLocalUserMessageId()
  const localUserEntry = appendLocalUser(displayInput, userMessageId)
  const permission = getPermissionPreset(state.permissionMode)
  // 记录本次发送，后续若因上下文超限失败，自动压缩/新建会话后按这份内容原样重试
  const turnRequest = {
    threadId: state.threadId,
    turnId: null,
    clientUserMessageId: userMessageId,
    input: userInput,
    model: state.model,
    effort: state.effort,
    approvalPolicy: permission.approvalPolicy,
    sandboxPolicy: permission.sandboxPolicy,
    preview: text || '[图片]',
  }
  // 标记本次发送走的是追加指令（steer）还是新开轮次，失败后决定是否等原轮次收尾
  let steering = false

  try {
    await ensureThread(text || '[图片]')
    turnRequest.threadId = state.threadId
    // 新线程先拿到一份流水线：极速模式不建角色流程，但模式选择仍要按 threadId 落盘
    if (!currentPipeline()) ensurePipeline(state.threadId)
    // threadId 就绪后再把流水线状态落下来：新需求重置五角色，审批模式停在用户指派卡片，快速模式进入项目经理；待审批时插话则回到进行中
    // 极速模式没有角色流水线上下文，不改角色状态；辅助命令同样只持久化当前模式选择
    if (pipelineCtx) commitPipelineSendStart(pipelineCtx)
    else persistPipeline()
    // 审批模式新一轮先停在用户指派卡片，不发模型；用户选中执行人员后再启动对应角色
    if (pipelineCtx && currentPipeline()?.awaitingUserAssign) return
    // 接管外部发起的对话时可能只知道线程在运行、不知道 turnId，
    // 先从历史里找到进行中的 turn，才能正确走追加指令（steer）分支
    if (state.turnActive && !state.turnId) {
      const res = await request('thread/read', { threadId: state.threadId, includeTurns: true })
      const running = res.thread?.turns?.find((turn) => turn.status === 'inProgress')
      if (running) {
        state.turnId = running.id
        if (localUserEntry) localUserEntry.turnId = running.id
        // turnId 从历史补齐后，重新计算当前轮次的流式光标归属
        markActiveTurnStreaming()
      }
      else setTurnActive(false)
    }
    if (state.turnActive && state.turnId) {
      // 运行中发送：作为追加指令注入当前 turn；服务端不回推 userMessage，乐观气泡已在发送时插入
      steering = true
      turnRequest.turnId = state.turnId
      state.lastTurnRequest = turnRequest
      await request('turn/steer', {
        threadId: state.threadId,
        clientUserMessageId: userMessageId,
        expectedTurnId: state.turnId,
        input: userInput,
      })
    } else {
      setTurnActive(true)
      // 立即把当前会话标记为运行中，侧边栏 working 不等服务端通知
      setThreadListStatus(state.threadId, { type: 'active' })
      state.lastTurnRequest = turnRequest
      // 用户重新发送后清零连续恢复计数，允许再次自动处理上下文超限
      contextRecovery.attempts = 0
      lastContextLimitGiveUpTurnId = null
      const res = await request('turn/start', {
        threadId: state.threadId,
        clientUserMessageId: userMessageId,
        input: userInput,
        model: state.model,
        effort: state.effort,
        approvalPolicy: permission.approvalPolicy,
        sandboxPolicy: permission.sandboxPolicy,
      })
      // 服务端回传的 turnId 用于后续轮次书签与缓存对齐；若通知先到，以已有 turnId 为准
      const turnId = res?.turn?.id || state.turnId
      if (turnId) {
        turnRequest.turnId = turnId
        if (!state.turnId) state.turnId = turnId
        if (localUserEntry) localUserEntry.turnId = turnId
        // 流水线回合：记下 turnId，回合完成后据此判定是不是角色提交；辅助指令回合单独登记
        if (pipelineCtx) recordActivePipelineTurn(turnId)
        else auxTurnIds.add(turnId)
        // turn/start 返回 turnId 后重算光标归属，让后续 agent 条目挂到当前轮次
        markActiveTurnStreaming()
      }
    }
  } catch (error) {
    const activeTurnId = state.turnId
    setTurnActive(false)
    setThreadListStatus(state.threadId, { type: 'idle' })
    // 快速模式请求发送失败时直接停止本轮并显示失败，不进入自动重试
    const fastFailed = markFastPipelineFailed(state.threadId)
    // turn/start / turn/steer 请求本身被拒时，同样尝试自动处理上下文超限
    if (!fastFailed && isContextLimitError(error?.message)) {
      // steer 失败时原轮次可能仍在运行，等它结束再压缩，避免抢占同一个线程
      const turnFinished = !steering || !activeTurnId
      const handled = beginContextRecovery(state.threadId, error.message, activeTurnId, { turnFinished })
      if (!handled && contextRecovery.attempts >= MAX_CONTEXT_RECOVERIES) {
        notifyContextLimitGiveUp(activeTurnId)
      }
    }
  }
}

// 发送时先在本地生成用户消息 id，并作为 clientUserMessageId 传给服务端；
// 服务端后续回推的 userMessage 会带上同一 clientId，用于去重而不必等它到达才显示气泡
let localUserSeq = 0

function nextLocalUserMessageId() {
  return `local-user-${Date.now()}-${++localUserSeq}`
}

function appendLocalUser(content, id = nextLocalUserMessageId()) {
  const item = {
    type: 'userMessage',
    id,
    clientId: id,
    content,
  }
  const entry = renderItem(item)
  if (entry) entry.turnId = state.turnId
  refreshTurnRail()
  maybeScroll(true)
  return entry
}

async function stop() {
  const threadId = state.threadId
  // 只有当前查看的会话正在运行才中断，避免误伤后台其它 working 的会话
  if (!threadId || !state.turnActive) return
  let turnId = state.turnId
  // 外部接管 / 刷新后只知道会话在运行、还没拿到 turnId 时，先从历史里找到进行中的 turn
  if (!turnId) {
    try {
      const res = await request('thread/read', { threadId, includeTurns: true })
      if (state.threadId !== threadId) return
      turnId = res.thread?.turns?.find((turn) => turn.status === 'inProgress')?.id || null
      if (turnId) state.turnId = turnId
      else {
        setTurnActive(false)
        return
      }
    } catch {
      return
    }
  }
  try {
    await request('turn/interrupt', { threadId, turnId })
  } catch {
    // 请求失败时只回退发起中断的那个会话，避免期间切走把当前会话的运行状态误清
    if (state.threadId === threadId) setTurnActive(false)
  }
}

// ---------- 事件绑定 ----------
client.onNotify(handleNotify)
client.onAsk(handleAsk)

// 服务端监听项目 .git：分支切换或未提交文件变化后合并新状态并重绘对应界面
client.onGitState((states) => {
  let branchesChanged = false
  let uncommittedChanged = false
  let currentGitChanged = false
  let conflictModalDirty = false
  for (const [cwd, snapshot] of Object.entries(states)) {
    let changedForCwd = false
    const prevBranch = state.gitBranches[cwd] || null
    const nextBranch = snapshot?.branch || null
    if (prevBranch !== nextBranch) {
      if (nextBranch) state.gitBranches[cwd] = nextBranch
      else delete state.gitBranches[cwd]
      branchesChanged = true
      changedForCwd = true
    }
    const nextBehind = Number(snapshot?.behind) || 0
    if ((state.gitBehind[cwd] ?? 0) !== nextBehind) {
      state.gitBehind[cwd] = nextBehind
      changedForCwd = true
    }
    const nextAhead = Number(snapshot?.ahead) || 0
    if ((state.gitAhead[cwd] ?? 0) !== nextAhead) {
      state.gitAhead[cwd] = nextAhead
      changedForCwd = true
    }
    const nextFiles = Array.isArray(snapshot?.uncommitted) ? new Set(snapshot.uncommitted) : null
    const hasPrev = Object.hasOwn(state.gitUncommitted, cwd)
    if (!hasPrev || !sameFileSet(state.gitUncommitted[cwd], nextFiles)) {
      state.gitUncommitted[cwd] = nextFiles
      uncommittedChanged = true
      changedForCwd = true
    }
    // 冲突文件与合并状态：合并冲突产生、逐个解决或外部完成 / 放弃后同步到界面
    const nextConflicts = Array.isArray(snapshot?.conflicts) ? new Set(snapshot.conflicts) : null
    const hasPrevConflicts = Object.hasOwn(state.gitConflicts, cwd)
    const conflictsChanged =
      !hasPrevConflicts || !sameFileSet(state.gitConflicts[cwd], nextConflicts)
    if (conflictsChanged) {
      state.gitConflicts[cwd] = nextConflicts
      changedForCwd = true
    }
    const nextMerging = Boolean(snapshot?.merging)
    const mergingChanged = Boolean(state.gitMerging[cwd]) !== nextMerging
    if (mergingChanged) {
      state.gitMerging[cwd] = nextMerging
      changedForCwd = true
    }
    const nextRoot = typeof snapshot?.root === 'string' ? snapshot.root : null
    if (state.gitRoots[cwd] !== nextRoot) state.gitRoots[cwd] = nextRoot
    if (conflictModal && conflictModal.cwd === cwd && (conflictsChanged || mergingChanged)) {
      conflictModalDirty = true
    }
    if (changedForCwd && cwd === state.cwd) currentGitChanged = true
  }
  if (branchesChanged) renderThreadList()
  if (currentGitChanged) renderComposerGit()
  if (uncommittedChanged && state.cwd && Object.hasOwn(states, state.cwd)) renderFileChanges()
  // 弹窗打开期间冲突被外部解决 / 放弃时，实时刷新列表或关闭弹窗
  if (conflictModalDirty && conflictModal && !conflictModal.busy) {
    const { files, merging } = currentProjectConflicts(conflictModal.cwd)
    if (!files.length && !merging) {
      conflictModal = null
      if (modalRoot.querySelector('.conflict-modal')) closeModal()
    } else {
      renderConflictModal()
    }
  }
})

// 终端 cx -s 切换 profile 后，桥接器会重启 app-server 并广播新 profile 指纹
client.onFavorites(({ profile, favorites }) => {
  applyFavoriteThreadsFromServer(profile, favorites)
})

// Todo 来自本窗口保存后的广播或其它窗口的变更，统一以服务端列表为准
client.onTodos((todos) => {
  applyTodosFromServer(todos)
})

// 会话级角色流水线：启动拉取全部；单条变化（按 threadId）来自本窗口保存后的广播或其它窗口
client.onPipelines((message) => {
  if (message.t === 'pipelines') applyPipelinesFromServer(message.pipelines)
  else if (message.t === 'pipeline') applyPipelineFromServer(message.threadId, message.pipeline)
})

client.onProfileChange(async ({ hash } = {}) => {
  const changed = Boolean(hash && hash !== state.profileHash)
  if (hash) state.profileHash = hash
  // 页面刚加载时 meta 里的指纹已是最新，init() 会自行刷新模型，无需重复处理
  if (!changed) return
  // 旧 profile 下的会话模型偏好失效，清空后统一跟随新 profile
  state.threadPrefs.clear()
  persistThreadPrefs()
  state.threadSessions.clear()
  state.subagentThreads.clear()
  state.subagentSessions.clear()
  state.tokenUsage = null
  renderContextUsage()
  state.hiddenProjects = loadHiddenProjects(state.profileHash)
  state.projectNames = loadProjectNames(state.profileHash)
  renderComposerGit()
  // 收藏只以服务端为准，清空后由 loadFavorites 拉回新 profile 的列表
  state.favoriteThreads = []
  // 收藏与运行状态都随 profile 切换，必须让侧边栏渲染缓存失效
  invalidateSidebarRenderCaches()
  renderFavoriteList()
  client.loadFavorites(state.profileHash)
  // profile 切换会重启 app-server，旧的自动恢复流程已失效
  cancelContextRecovery()
  setTurnActive(false)
  await refreshProfiles()
  await refreshModels()
  if (state.threadId) {
    try {
      // app-server 已重启，当前会话需要重新 resume 才能继续发送
      await client.request('thread/resume', { threadId: state.threadId })
    } catch {
      state.threadId = null
    }
  }
  refreshThreads()
  appendSystem('已切换 Codex profile，后续对话将使用新配置')
})

client.ws.addEventListener('open', () => {
  document.querySelector('#conn-state').textContent = 'connected'
  document.querySelector('#conn-state').classList.add('ok')
})

client.ws.addEventListener('close', () => {
  document.querySelector('#conn-state').textContent = 'disconnected'
  document.querySelector('#conn-state').classList.remove('ok')
  appendError('与本地 Codex 服务的连接已断开，请确认 npm run dev 正在运行后刷新页面')
})

// 切回页面时刷新 git 状态：在终端里提交或还原文件后，文件变更栏能立即同步
window.addEventListener('focus', () => scheduleGitRefresh(0))
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleGitRefresh(0)
})

// ready 点击发送；working 点击停止。working 时按 Shift+Enter 追加指令不会改变图标
btnAction.addEventListener('click', () => {
  if (state.turnActive) stop()
  else send()
})

input.addEventListener('keydown', (e) => {
  // Enter 保持 textarea 原生换行，Shift+Enter 才发送；输入法组合期间的 Enter 用于选词，不拦截
  if (e.key === 'Enter' && e.shiftKey && !e.isComposing) {
    e.preventDefault()
    send()
  }
})

input.addEventListener('input', () => {
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`
})

// 粘贴图片：剪贴板含图片文件时拦截默认粘贴并转成待发送缩略图，纯文本粘贴保持原样
document.addEventListener('paste', (e) => {
  // 弹窗等其他输入控件保持原生粘贴，避免把图片误塞进表单
  const target = e.target
  if (target instanceof HTMLElement && target !== input && target.matches('input, textarea, [contenteditable="true"]')) return
  const files = clipboardImageFiles(e.clipboardData)
  if (!files.length) return
  e.preventDefault()
  input.focus()
  addPendingImages(files)
})

document.querySelector('#btn-cwd').addEventListener('click', openCwdPicker)
document.querySelector('#btn-new-thread').addEventListener('click', newThread)
btnComposerNewThread.addEventListener('click', newThread)

// 底部栏刷新：重新拉取会话列表，期间图标旋转提示进行中
btnRefreshThreads.addEventListener('click', async () => {
  if (btnRefreshThreads.classList.contains('spinning')) return
  btnRefreshThreads.classList.add('spinning')
  try {
    await refreshThreads()
  } finally {
    btnRefreshThreads.classList.remove('spinning')
  }
})

// 底部栏折叠全部
btnCollapseProjects.addEventListener('click', collapseAllProjects)

// 左右侧边栏与文件变更栏折叠/打开：收藏栏收起后「打开」icon 出现在步骤条最右侧
// Todo 已改为全局页面（由最左侧菜单栏进入），不再参与侧栏折叠
function applySidebarCollapsed() {
  const { left, right, changes } = state.sidebarCollapsed
  setClassFlag(appEl, 'left-collapsed', left)
  setClassFlag(appEl, 'right-collapsed', right)
  setClassFlag(appEl, 'changes-collapsed', changes)
  const hideLeftOpen = !left
  if (btnOpenLeft.hidden !== hideLeftOpen) btnOpenLeft.hidden = hideLeftOpen
  const hideRightOpen = !right
  if (btnOpenRight.hidden !== hideRightOpen) btnOpenRight.hidden = hideRightOpen
  // 标题栏的文件变更 icon 常驻，用激活态表示侧栏当前已展开
  const changesActive = !changes
  setClassFlag(btnToggleChanges, 'active', changesActive)
  const pressed = String(changesActive)
  if (btnToggleChanges.getAttribute('aria-pressed') !== pressed) {
    btnToggleChanges.setAttribute('aria-pressed', pressed)
  }
  // 左侧边栏从收起恢复时重新测量项目标题高度，保证吸顶偏移正确
  if (!left) syncProjectHeaderHeights()
}

function toggleSidebar(side) {
  state.sidebarCollapsed[side] = !state.sidebarCollapsed[side]
  persistSidebarCollapsed()
  applySidebarCollapsed()
}

btnCollapseLeft.addEventListener('click', () => toggleSidebar('left'))
btnOpenLeft.addEventListener('click', () => toggleSidebar('left'))
btnCollapseRight.addEventListener('click', () => toggleSidebar('right'))
btnOpenRight.addEventListener('click', () => toggleSidebar('right'))
btnCollapseTodo.addEventListener('click', () => toggleTodoPanel())
btnToggleChanges.addEventListener('click', () => {
  toggleSidebar('changes')
  // 打开文件变更栏时主动刷新一次，避免展示提交前的旧列表
  if (!state.sidebarCollapsed.changes) scheduleGitRefresh(0)
})
btnCollapseChanges.addEventListener('click', () => toggleSidebar('changes'))
btnCommit.addEventListener('click', () => {
  // 防抖：冷却期内忽略重复点击，避免连续发送多个 commit 提示词
  if (isGitActionLocked('commit')) return
  lockGitAction('commit')
  // commit 是收尾动作，不归属任何角色：跳过角色契约，也不改变流水线状态
  send(COMMIT_QUICK_PROMPT, { skipPipeline: true })
})
btnPush.addEventListener('click', pushCurrentProject)
btnContinue.addEventListener('click', () => send(CONTINUE_QUICK_PROMPT))

// 输入框顶部：点击分支名打开/收起分支选单
btnBranch.addEventListener('click', (e) => {
  e.stopPropagation()
  const cwd = state.cwd
  // 合并冲突或合并未完成时，分支按钮直接进入冲突处理弹窗；此时 git 也不允许切换分支
  if (cwd && (state.gitConflicts[cwd]?.size > 0 || state.gitMerging[cwd])) {
    closeBranchMenu()
    openConflictModal(cwd)
    return
  }
  if (branchMenuOpen) {
    closeBranchMenu()
    return
  }
  openBranchMenu()
})

// 点击选单里的分支名执行切换；点击 merge 把该分支合并到当前分支
branchMenu.addEventListener('click', (e) => {
  const mergeBtn = e.target.closest('[data-merge-branch]')
  if (mergeBtn) {
    if (mergeBtn.disabled) return
    const name = mergeBtn.dataset.mergeBranch
    if (name) mergeBranch(name)
    return
  }
  const item = e.target.closest('[data-branch]')
  if (!item || item.disabled) return
  const name = item.dataset.branch
  if (!name) return
  if (name === branchCurrent) {
    closeBranchMenu()
    return
  }
  switchBranch(name)
})

// 分支搜索框输入：实时按关键字过滤分支列表
branchSearchInput.addEventListener('input', () => {
  branchQuery = branchSearchInput.value
  renderBranchMenu()
})

// 点击空白处或按 Esc 收起分支选单
document.addEventListener('click', (e) => {
  if (!branchMenuOpen) return
  if (branchPicker.contains(e.target)) return
  closeBranchMenu()
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && branchMenuOpen) closeBranchMenu()
})

// 全局 Esc：当前对话流正在运行时中断本轮（只中断当前查看的会话，不影响后台其它 working 的会话）。
// 分支选单、右键菜单、收藏拖拽、审批弹窗、标题行内编辑等临时界面优先消费 Esc，不触发中断。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  if (e.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return
  if (modalRoot.childElementCount) return
  if (branchMenuOpen || !contextMenu.hidden || favoriteDrag?.started || titleEditing || todoEditingId) return
  if (!state.turnActive || !state.threadId) return
  e.preventDefault()
  stop()
})

// 文件变更栏宽度拖拽：手柄贴在左侧边，向左拖变宽、向右拖变窄
let changesResize = null
changesResizer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  e.preventDefault()
  changesResize = { startX: e.clientX, startWidth: state.changesWidth, pointerId: e.pointerId }
  changesResizer.setPointerCapture(e.pointerId)
  appEl.classList.add('resizing-changes')
})

changesResizer.addEventListener('pointermove', (e) => {
  if (!changesResize || e.pointerId !== changesResize.pointerId) return
  applyChangesWidth(changesResize.startWidth - (e.clientX - changesResize.startX))
})

// 松手或手势被系统打断时都结束拖拽，并保存最终宽度
function stopChangesResize(e) {
  if (!changesResize || (e && e.pointerId !== changesResize.pointerId)) return
  changesResize = null
  appEl.classList.remove('resizing-changes')
  persistChangesWidth()
}

changesResizer.addEventListener('pointerup', stopChangesResize)
changesResizer.addEventListener('pointercancel', stopChangesResize)

// 键盘可达性：聚焦分隔条后左右方向键微调宽度，每次 16px
changesResizer.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  e.preventDefault()
  applyChangesWidth(state.changesWidth + (e.key === 'ArrowLeft' ? 16 : -16))
  persistChangesWidth()
})

// 全局快捷键：Cmd/Ctrl + B 折叠 / 展开最左侧应用菜单栏（任何页面可用），阻止浏览器默认的书签栏切换
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (e.key.toLowerCase() !== 'b' && e.code !== 'KeyB') return
  e.preventDefault()
  if (e.isComposing || e.repeat) return
  toggleAppMenu()
})

// 全局快捷键：Cmd/Ctrl + [ 折叠/展开左侧边栏，Cmd/Ctrl + ] 折叠/展开右侧收藏栏（仅主页生效）
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  const isLeft = e.key === '[' || e.code === 'BracketLeft'
  const isRight = e.key === ']' || e.code === 'BracketRight'
  if (!isLeft && !isRight) return
  // 阻止浏览器默认的后退/前进（macOS 上 Cmd + [ / ] 会触发导航）
  e.preventDefault()
  if (state.appPage !== 'home') return
  toggleSidebar(isLeft ? 'left' : 'right')
})

// 全局快捷键：Cmd/Ctrl + S 切换当前对话流 active 步骤折叠面板的展开/收起，阻止浏览器默认的保存页面（仅主页生效）
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (e.key.toLowerCase() !== 's' && e.code !== 'KeyS') return
  e.preventDefault()
  if (e.isComposing || e.repeat) return
  if (state.appPage !== 'home') return
  toggleWorkflowPanelForActive()
})

// 全局快捷键：Cmd/Ctrl + L 切换右侧文件变更抽屉的打开/关闭，阻止浏览器默认的聚焦地址栏（仅主页生效）
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (e.key.toLowerCase() !== 'l' && e.code !== 'KeyL') return
  e.preventDefault()
  if (e.isComposing || e.repeat) return
  if (state.appPage !== 'home') return
  toggleSidebar('changes')
})

// 全局快捷键：Cmd/Ctrl + T 展开 / 收起全局 Todo 侧栏（任何页面都可用），阻止浏览器默认的新建标签页
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (e.key.toLowerCase() !== 't' && e.code !== 'KeyT') return
  e.preventDefault()
  if (e.isComposing || e.repeat) return
  toggleTodoPanel({ focusInput: true })
})

// 全局快捷键：Cmd/Ctrl + ↓ 把当前对话流滚到最底部，并恢复自动跟随（仅主页生效）
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (e.key !== 'ArrowDown' && e.code !== 'ArrowDown') return
  e.preventDefault()
  if (e.isComposing || e.repeat) return
  if (state.appPage !== 'home') return
  autoFollow.on = true
  maybeScroll(true)
})

// 全局快捷键：↑/↓ 在右侧「最近记录」里上下切换 active 会话；
// 输入控件、弹窗与临时菜单打开时保留原生行为
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || e.repeat) return
  const target = e.target
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]'))) return
  if (modalRoot.childElementCount || branchMenuOpen || !contextMenu.hidden || favoriteDrag?.started || titleEditing) return
  if (state.appPage !== 'home') return
  if (state.sidebarCollapsed.right || state.recentCollapsed) return
  if (!getRecentThreads().length) return
  e.preventDefault()
  stepRecentThread(e.key === 'ArrowUp' ? 'prev' : 'next')
})

// ---------- 应用菜单页面切换（主页 / 人员 / Skill / 快捷键）+ 全局 Todo 侧栏 ----------
// 页面隐藏（display:none）会让浏览器把内部滚动容器的 scrollTop 清零，
// 这里按元素记住离开时的滚动位置，切回该页时恢复，避免对话流跳回顶部
const pageScrollMemory = new Map()
const PAGE_SCROLL_SELECTOR = '.conversation, .thread-list, .changes-list, .favorites-sidebar, .app-page-body'

function rememberPageScroll(panel) {
  if (!panel) return
  for (const node of panel.querySelectorAll(PAGE_SCROLL_SELECTOR)) pageScrollMemory.set(node, node.scrollTop)
}

function restorePageScroll(panel) {
  if (!panel) return
  for (const node of panel.querySelectorAll(PAGE_SCROLL_SELECTOR)) {
    const top = pageScrollMemory.get(node)
    if (!top) continue
    // 对话流属于自动跟随的滚动容器，走统一写入入口，避免恢复位置时误关跟随
    if (node === conversation) writeConversationScrollTop(top)
    else node.scrollTop = top
  }
}

// 最左侧应用菜单栏折叠 / 展开（⌘/Ctrl + B）：折叠后菜单栏整体隐藏，改由内容区左上角的独立圆形按钮重新展开
function applyAppMenuCollapsed() {
  const collapsed = state.appMenuCollapsed
  setClassFlag(appEl, 'app-menu-collapsed', collapsed)
  // 折叠后显示独立圆钮，展开后隐藏（按钮在菜单栏外，不占菜单栏布局）
  if (btnOpenAppMenu.hidden === collapsed) btnOpenAppMenu.hidden = !collapsed
  const expanded = String(!collapsed)
  if (btnToggleAppMenu.getAttribute('aria-expanded') !== expanded) btnToggleAppMenu.setAttribute('aria-expanded', expanded)
}

function toggleAppMenu() {
  state.appMenuCollapsed = !state.appMenuCollapsed
  persistAppMenuCollapsed()
  applyAppMenuCollapsed()
}

btnToggleAppMenu.addEventListener('click', toggleAppMenu)
btnOpenAppMenu.addEventListener('click', toggleAppMenu)

// 全局 Todo 侧栏（独立贴在 app body 右侧，不参与页面切换）：同步显隐与菜单项激活态
function applyTodoPanel() {
  const open = state.todoPanelOpen
  if (todoSidebar.hidden === open) todoSidebar.hidden = !open
  setClassFlag(appEl, 'todo-collapsed', !open)
  const todoBtn = appMenuItems.find((btn) => btn.dataset.appPage === 'todo')
  if (!todoBtn) return
  setClassFlag(todoBtn, 'active', open)
  const pressed = String(open)
  if (todoBtn.getAttribute('aria-pressed') !== pressed) todoBtn.setAttribute('aria-pressed', pressed)
  const tip = open ? '收起 Todo 栏 (⌘/Ctrl + T)' : '打开 Todo 栏 (⌘/Ctrl + T)'
  if (todoBtn.title !== tip) todoBtn.title = tip
}

// 切换 Todo 侧栏：打开时恢复上次滚动位置并可聚焦输入框（快捷键入口用）
function toggleTodoPanel({ focusInput = false } = {}) {
  if (state.todoPanelOpen) {
    pageScrollMemory.set(todoSidebar, todoSidebar.scrollTop)
  }
  state.todoPanelOpen = !state.todoPanelOpen
  persistTodoPanelOpen()
  applyTodoPanel()
  if (!state.todoPanelOpen) return
  const top = pageScrollMemory.get(todoSidebar)
  if (top) todoSidebar.scrollTop = top
  if (focusInput) todoInput.focus()
}

// 切换最左侧应用菜单对应的页面：同步菜单激活态与页面显隐，并在回到主页时补齐依赖可见尺寸的测量
function setAppPage(page) {
  const next = APP_PAGES.includes(page) ? page : 'home'
  if (next !== state.appPage) {
    // 关掉可能悬空的临时浮层，避免分支选单 / 右键菜单残留到其它页面
    closeBranchMenu()
    closeContextMenu()
    hideTurnTip()
    rememberPageScroll(appPagePanels.get(state.appPage))
    state.appPage = next
    persistAppPage(next)
  }
  for (const btn of appMenuItems) {
    // todo 是全局侧栏开关，激活态由 applyTodoPanel 维护，不参与页面互斥
    if (btn.dataset.appPage === 'todo') continue
    const active = btn.dataset.appPage === next
    setClassFlag(btn, 'active', active)
    if (active) {
      if (btn.getAttribute('aria-current') !== 'page') btn.setAttribute('aria-current', 'page')
    } else if (btn.hasAttribute('aria-current')) {
      btn.removeAttribute('aria-current')
    }
  }
  for (const [name, panel] of appPagePanels) {
    const hidden = name !== next
    if (panel.hidden !== hidden) panel.hidden = hidden
  }
  restorePageScroll(appPagePanels.get(next))
  // 进入人员页时重新扫描 ~/.codex/skills，刚下载放入的第三方 skill 无需刷新页面即可绑定
  if (next === 'people') refreshSkillRegistry()
  // 进入 Doc 页时重新扫描 doc/ 目录，刚生成的 HTML 文档无需刷新页面即可出现在索引里
  if (next === 'doc') refreshDocList()
  // 进入设置页时重新读取 Codex CLI 路径解析结果（终端改过环境变量或配置文件也会反映出来）
  if (next === 'settings') refreshCodexCli()
  if (next === 'home') {
    // 页面重新可见后再测量，避免隐藏期间 offsetHeight 为 0
    syncProjectHeaderHeights()
    syncWorkflowPanelOffset()
    // 自动跟随开启时回到对话流底部，与离开前的预期一致
    if (autoFollow.on) maybeScroll(true)
  }
}

appMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-app-page]')
  if (!btn) return
  if (btn.dataset.appPage === 'todo') toggleTodoPanel()
  else setAppPage(btn.dataset.appPage)
})

// ---------- 人员页与 Skill 页：角色默认值来自 docs/roles.json，skill 绑定可在人员页运行时覆盖 ----------
// 角色当前生效的 skill：服务端有覆盖用覆盖，否则沿用 docs/roles.json 的默认值
function roleSkillIds(role) {
  if (!role) return []
  const overrides = state.roleSkillOverrides
  if (Object.prototype.hasOwnProperty.call(overrides, role.id)) return overrides[role.id] || []
  return role.skills || []
}

function skillRegistryById() {
  return new Map(state.skillRegistry.map((skill) => [skill.id, skill]))
}

// 保存单个角色的绑定：ids 为 null 表示删除覆盖、恢复默认；保存后服务端会广播最新覆盖表
function saveRoleSkillIds(roleId, ids) {
  const next = { ...state.roleSkillOverrides }
  if (ids === null) delete next[roleId]
  else next[roleId] = ids
  state.roleSkillOverrides = next
  client.saveRoleSkills(next)
  renderPeoplePage()
  renderSkillsPage()
  // 展开中的卡片要跟着换 skill chips，重置签名强制重绘
  workflowPanelSig = ''
  renderWorkflowPanel()
}

// 人员启用 / 禁用状态写回服务端，并同步主页步骤条、展开面板与指派卡片
function saveDisabledRoleIds(disabled) {
  state.disabledRoleIds = ROLE_ORDER.filter((id) => disabled.includes(id))
  client.saveRoleEnabled(state.disabledRoleIds)
  renderPeoplePage()
  // 被禁用的角色已从步骤条隐藏，若它正展开着面板则一并收起
  collapseDisabledExpandedStage()
  // 步骤条 / 面板 / 指派卡片都依赖启用状态，重置签名强制重绘
  workflowSig = ''
  workflowPanelSig = ''
  pipelineCardHtmlCache = ''
  renderWorkflowStepper()
  renderWorkflowPanel()
  renderPipelineCard()
}

// 展开中的角色被禁用时收起面板，避免出现「面板还在、步骤条已无该项」的悬空状态
function collapseDisabledExpandedStage() {
  const expandedRoleId = stageRoleId(workflowExpandedId)
  if (expandedRoleId && !isRoleEnabled(expandedRoleId)) {
    workflowExpandedId = null
    workflowFollowActive = false
  }
}

// 切换单个角色的启用状态；至少保留一名启用角色，避免项目经理无人可指派
function toggleRoleEnabled(roleId) {
  if (!roleById.has(roleId)) return
  const disabled = new Set(state.disabledRoleIds)
  if (disabled.has(roleId)) {
    disabled.delete(roleId)
  } else {
    const enabledAfter = roleList.filter((role) => role.id !== roleId && !disabled.has(role.id))
    if (!enabledAfter.length) return
    disabled.add(roleId)
  }
  saveDisabledRoleIds([...disabled])
}

// 角色绑定 skill 的模型注入段：替换 contract 里写死的「必须加载的技能：…」，
// 让人员页的运行时绑定真正影响派发给子 agent 的提示词（只给 SKILL.md 路径，不拼正文）
function buildRoleSkillContractLines(role) {
  const ids = roleSkillIds(role)
  if (!ids.length) return ['必须加载的技能：本轮未绑定 skill。']
  const registry = skillRegistryById()
  const lines = ['必须加载的技能（来自【人员】页绑定；使用前先按路径读取对应 SKILL.md）：']
  for (const id of ids) {
    const skill = registry.get(id)
    if (!skill) {
      lines.push(`- ${id}（本机 ~/.codex/skills 下未找到该 skill，跳过）`)
      continue
    }
    const desc = (skill.description || '').replace(/\s+/g, ' ').slice(0, 120)
    lines.push(`- ${id}：${skill.path}${desc ? `（${desc}）` : ''}`)
  }
  return lines
}

// 人员页 skill 选择器里的候选列表：排除已绑定项，按搜索词匹配 id / 名称 / 描述
function renderSkillPickerOptions(role) {
  if (!state.skillRegistryLoaded) {
    return '<p class="role-skill-empty">未能读取本机 skill 列表（本地服务可能未重载），请重启 npm run dev 后重试</p>'
  }
  if (!state.skillRegistry.length) {
    return '<p class="role-skill-empty">未在 ~/.codex/skills 下发现可用 skill</p>'
  }
  const bound = new Set(roleSkillIds(role))
  const query = state.peoplePickerQuery.trim().toLowerCase()
  // 搜索词匹配 skill 的 id / 名称 / 描述：候选列表与「已绑定」提示共用同一套匹配规则
  const matchesQuery = (skill) =>
    !query ||
    [skill.id, skill.name, skill.description].some((text) =>
      String(text || '').toLowerCase().includes(query),
    )
  const candidates = state.skillRegistry.filter((skill) => !bound.has(skill.id) && matchesQuery(skill))
  if (!candidates.length) {
    // 候选为空时区分两种原因：搜索词命中的 skill 已经绑定在当前角色上（被上面排除），
    // 还是本机确实没有这个 skill，避免把「已绑定」误判成「搜不到新装的 skill」
    const boundMatches = query
      ? state.skillRegistry.filter((skill) => bound.has(skill.id) && matchesQuery(skill))
      : []
    if (boundMatches.length) {
      const ids = boundMatches.map((skill) => escapeHtml(skill.id)).join('、')
      return `<p class="role-skill-empty">已绑定到当前角色：${ids}</p>`
    }
    return '<p class="role-skill-empty">没有匹配的 skill</p>'
  }
  return candidates
    .map(
      (skill) => `
        <button type="button" class="role-skill-option" data-role-skill-pick="${escapeHtml(skill.id)}" data-role-id="${escapeHtml(role.id)}">
          <span class="role-skill-option-id">${escapeHtml(skill.id)}</span>
          <span class="role-skill-option-desc">${escapeHtml((skill.description || '').slice(0, 90))}</span>
        </button>`,
    )
    .join('')
}

// 人员页：展示全部角色的名称、定位、负责阶段，并支持把任意本机 skill 插拔绑定到角色
function renderPeoplePage() {
  if (!peopleList) return
  const enabledCount = roleList.filter((role) => isRoleEnabled(role.id)).length
  peopleCount.textContent = `${enabledCount} / ${roleList.length} 人启用`
  const registry = skillRegistryById()
  peopleList.innerHTML = roleList
    .map((role) => {
      const enabled = isRoleEnabled(role.id)
      const stageTags = (role.stages || [])
        .map((stageId) => workflowStageById.get(stageId))
        .filter(Boolean)
        .map((stage) => `<span class="info-tag accent">${escapeHtml(stage.short || stage.id)}</span>`)
        .join('')
      const skillIds = roleSkillIds(role)
      const overridden = Object.prototype.hasOwnProperty.call(state.roleSkillOverrides, role.id)
      const skillTags = skillIds
        .map((skillId) => {
          const known = registry.get(skillId)
          // 注册表尚未加载完成时不误报未安装，加载完成后再标红
          const missing = !known && state.skillRegistry.length > 0
          const tip = known ? known.path : missing ? '本机 ~/.codex/skills 下未找到该 skill' : skillId
          return `<span class="info-tag role-skill-tag${missing ? ' missing' : ''}" title="${escapeHtml(tip)}">${escapeHtml(skillId)}<button type="button" class="role-skill-remove" data-role-skill-remove="${escapeHtml(skillId)}" data-role-id="${escapeHtml(role.id)}" aria-label="解绑 ${escapeHtml(skillId)}">×</button></span>`
        })
        .join('')
      const pickerOpen = state.peoplePickerRole === role.id
      const picker = pickerOpen
        ? `<div class="role-skill-picker">
            <input class="role-skill-search" type="search" placeholder="搜索本机 skill 名称或描述…" value="${escapeHtml(state.peoplePickerQuery)}" data-role-skill-search aria-label="搜索 skill" />
            <div class="role-skill-options" data-role-skill-options>${renderSkillPickerOptions(role)}</div>
            <p class="role-skill-picker-hint">列出 ~/.codex/skills 下已安装的 skill；下载的新 skill 放入该目录后重新打开本面板即可。</p>
          </div>`
        : ''
      return `
        <article class="info-card${enabled ? '' : ' disabled'}">
          <div class="info-card-head">
            <span class="info-card-icon" aria-hidden="true">${WORKFLOW_ICONS[ROLE_STAGE_ICON[role.id]] || ''}</span>
            <div class="info-card-heading">
              <h2 class="info-card-title">${escapeHtml(role.name)}</h2>
              <span class="info-card-sub">${escapeHtml(role.short || role.id)}${enabled ? '' : ' · 已禁用'}</span>
            </div>
            <button type="button" class="role-enable-toggle${enabled ? '' : ' off'}" data-role-toggle="${escapeHtml(role.id)}"
              aria-pressed="${enabled}" title="${enabled ? '禁用后项目经理不会把任务指派给该角色' : '重新开启后项目经理可以指派该角色'}">${enabled ? '禁用' : '开启'}</button>
          </div>
          <p class="info-card-desc">${escapeHtml(role.summary || '')}${enabled ? '' : '（已禁用：项目经理不会指派该角色）'}</p>
          ${stageTags ? `<div class="info-card-section"><span class="info-card-label">负责阶段</span><div class="info-tags">${stageTags}</div></div>` : ''}
          <div class="info-card-section">
            <span class="info-card-label">绑定 Skill${overridden ? '（已自定义）' : ''}</span>
            <div class="info-tags">
              ${skillTags}
              <button type="button" class="role-skill-add" data-role-skill-add="${escapeHtml(role.id)}">+ 绑定 Skill</button>
              ${overridden ? `<button type="button" class="role-skill-reset" data-role-skill-reset="${escapeHtml(role.id)}">恢复默认</button>` : ''}
            </div>
            ${picker}
          </div>
        </article>`
    })
    .join('')
}

// 人员页交互：解绑 / 展开选择器 / 选择 skill / 恢复默认 / 搜索（搜索只重绘候选列表，不重绘输入框）
peopleList?.addEventListener('click', (e) => {
  const toggleBtn = e.target.closest('[data-role-toggle]')
  if (toggleBtn) {
    toggleRoleEnabled(toggleBtn.dataset.roleToggle)
    return
  }
  const removeBtn = e.target.closest('[data-role-skill-remove]')
  if (removeBtn) {
    const role = roleById.get(removeBtn.dataset.roleId)
    if (!role) return
    saveRoleSkillIds(
      role.id,
      roleSkillIds(role).filter((id) => id !== removeBtn.dataset.roleSkillRemove),
    )
    return
  }
  const resetBtn = e.target.closest('[data-role-skill-reset]')
  if (resetBtn) {
    saveRoleSkillIds(resetBtn.dataset.roleSkillReset, null)
    return
  }
  const addBtn = e.target.closest('[data-role-skill-add]')
  if (addBtn) {
    const roleId = addBtn.dataset.roleSkillAdd
    state.peoplePickerRole = state.peoplePickerRole === roleId ? null : roleId
    state.peoplePickerQuery = ''
    renderPeoplePage()
    peopleList.querySelector('[data-role-skill-search]')?.focus()
    // 每次打开选择器都向本地服务重新要一份注册表，刚下载的 skill 无需刷新页面即可出现
    if (state.peoplePickerRole) refreshSkillRegistry()
    return
  }
  const pickBtn = e.target.closest('[data-role-skill-pick]')
  if (pickBtn) {
    const role = roleById.get(pickBtn.dataset.roleId)
    if (!role) return
    const ids = roleSkillIds(role)
    const skillId = pickBtn.dataset.roleSkillPick
    if (!ids.includes(skillId)) saveRoleSkillIds(role.id, [...ids, skillId])
  }
})

peopleList?.addEventListener('input', (e) => {
  const search = e.target.closest('[data-role-skill-search]')
  if (!search) return
  state.peoplePickerQuery = search.value
  const role = roleById.get(state.peoplePickerRole)
  const options = peopleList.querySelector('[data-role-skill-options]')
  if (role && options) options.innerHTML = renderSkillPickerOptions(role)
})

// Skill 页：按流程阶段顺序汇总 workflow.json 与角色生效绑定，并归并所属阶段、角色与触发词
function collectSkillEntries() {
  const entries = new Map()
  const ensure = (id) => {
    if (!entries.has(id)) entries.set(id, { id, stages: [], roles: [], triggers: [] })
    return entries.get(id)
  }
  for (const stage of workflowStages) {
    const role = roleById.get(stage.role)
    for (const id of stage.skills || []) {
      const entry = ensure(id)
      if (!entry.stages.includes(stage)) entry.stages.push(stage)
      if (role && !entry.roles.includes(role)) entry.roles.push(role)
      for (const trigger of stage.triggers || []) {
        if (!entry.triggers.includes(trigger)) entry.triggers.push(trigger)
      }
    }
  }
  for (const role of roleList) {
    for (const id of roleSkillIds(role)) {
      const entry = ensure(id)
      if (!entry.roles.includes(role)) entry.roles.push(role)
    }
  }
  return [...entries.values()]
}

function renderSkillsPage() {
  if (!skillsList) return
  const entries = collectSkillEntries()
  const query = state.skillQuery.trim().toLowerCase()
  const registry = skillRegistryById()
  // 搜索词同时匹配 skill id、描述（来自本机注册表）、角色名、阶段名与触发词
  const visible = query
    ? entries.filter((skill) => {
        const haystack = [
          skill.id,
          registry.get(skill.id)?.name,
          registry.get(skill.id)?.description,
          ...skill.roles.map((role) => role.name),
          ...skill.roles.map((role) => role.short),
          ...skill.stages.map((stage) => stage.short || stage.id),
          ...skill.triggers,
        ]
        return haystack.some((text) => text && String(text).toLowerCase().includes(query))
      })
    : entries
  skillsCount.textContent = query ? `${visible.length} / ${entries.length} 个` : `${entries.length} 个`
  if (skillsEmpty) skillsEmpty.hidden = visible.length > 0
  skillsList.innerHTML = visible
    .map((skill) => {
      const stageTags = skill.stages
        .map((stage) => `<span class="info-tag accent">${escapeHtml(stage.short || stage.id)}</span>`)
        .join('')
      // 同一阶段可由多个角色共用（如开发 / 测试），角色名去重后再展示
      const roleNames = [...new Set(skill.roles.map((role) => role.name))].join(' / ')
      const triggerTags = skill.triggers
        .map((trigger) => `<span class="info-tag">${escapeHtml(trigger)}</span>`)
        .join('')
      return `
        <article class="info-card">
          <div class="info-card-head">
            <span class="info-card-icon" aria-hidden="true">${WORKFLOW_ICONS.specialty}</span>
            <div class="info-card-heading">
              <h2 class="info-card-title info-card-skill-id">${escapeHtml(skill.id)}</h2>
              ${roleNames ? `<span class="info-card-sub">${escapeHtml(roleNames)}</span>` : ''}
            </div>
          </div>
          ${stageTags ? `<div class="info-card-section"><span class="info-card-label">所属阶段</span><div class="info-tags">${stageTags}</div></div>` : ''}
          ${triggerTags ? `<div class="info-card-section"><span class="info-card-label">触发词</span><div class="info-tags">${triggerTags}</div></div>` : ''}
        </article>`
    })
    .join('')
}

// Skill 页搜索：只重绘卡片列表，不重绘输入框，避免输入过程中丢失焦点
skillsSearch?.addEventListener('input', () => {
  state.skillQuery = skillsSearch.value
  renderSkillsPage()
})

// ---------- Doc 页：doc/ 目录下的离线 HTML 文档索引、本应用内预览、系统浏览器打开 ----------
// 已读过的文档正文缓存：切换索引时不用重复请求；点「刷新」时清空
const docHtmlCache = new Map()

/** 把字节大小格式化为易读文本（如 91.1 KB） */
function formatDocSize(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

/** 把 mtime 格式化为「MM-DD HH:mm」 */
function formatDocTime(ms) {
  const date = new Date(Number(ms) || 0)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (v) => String(v).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 渲染左侧文档索引：标题 + 文件名 / 大小 / 修改时间，选中项高亮 */
function renderDocIndex() {
  if (!docIndex) return
  const docs = state.docs
  docCount.textContent = docs.length ? `${docs.length} 篇` : ''
  if (!docs.length) {
    docIndex.innerHTML = '<div class="doc-index-empty">暂无文档</div>'
    return
  }
  docIndex.innerHTML = docs
    .map((doc) => {
      const active = doc.name === state.docActive
      const meta = [doc.name, formatDocSize(doc.size), formatDocTime(doc.mtime)].filter(Boolean).join(' · ')
      return `<button class="doc-index-item${active ? ' active' : ''}" type="button" data-doc-name="${escapeHtml(doc.name)}" title="${escapeHtml(doc.name)}">
        <span class="doc-index-title">${escapeHtml(doc.title || doc.name)}</span>
        <span class="doc-index-meta">${escapeHtml(meta)}</span>
      </button>`
    })
    .join('')
}

/** 把选中的文档装进 iframe（srcdoc 本应用内预览），并同步标题栏与「系统浏览器打开」按钮状态 */
async function openDocPreview(name) {
  const doc = state.docs.find((item) => item.name === name)
  if (!doc) return
  state.docActive = name
  persistDocActive(name)
  renderDocIndex()
  docViewerTitle.textContent = doc.title || doc.name
  docViewerPath.textContent = `doc/${doc.name}`
  btnDocOpenBrowser.disabled = false
  docEmpty.hidden = true
  docFrame.hidden = false
  let html = docHtmlCache.get(name)
  if (html == null) {
    try {
      const res = await client.docContent(name)
      html = res?.html || ''
      docHtmlCache.set(name, html)
    } catch (error) {
      // 读取失败时在预览区展示错误，不打断页面其它功能
      docFrame.srcdoc = `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;color:#8b949e">读取文档失败：${escapeHtml(error?.message || '')}</body>`
      return
    }
  }
  // 防止并发切换时旧请求覆盖新选择
  if (state.docActive !== name) return
  docFrame.srcdoc = html
}

/** 重新扫描 doc/ 目录并刷新索引；保留当前选中项，不存在时默认选第一篇 */
async function refreshDocList() {
  if (!docIndex) return
  if (docCount) docCount.textContent = '读取中…'
  try {
    const res = await client.docList()
    state.docs = Array.isArray(res?.docs) ? res.docs : []
  } catch (error) {
    state.docs = []
    docIndex.innerHTML = `<div class="doc-index-empty">读取文档列表失败：${escapeHtml(error?.message || '')}</div>`
    if (docCount) docCount.textContent = ''
    return
  }
  const keep = state.docs.some((doc) => doc.name === state.docActive)
  const target = keep ? state.docActive : state.docs[0]?.name || ''
  if (!target) {
    state.docActive = ''
    persistDocActive('')
    renderDocIndex()
    docViewerTitle.textContent = '未选择文档'
    docViewerPath.textContent = ''
    btnDocOpenBrowser.disabled = true
    docFrame.hidden = true
    docFrame.srcdoc = ''
    docEmpty.hidden = false
    return
  }
  renderDocIndex()
  await openDocPreview(target)
}

docIndex?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-doc-name]')
  if (btn) openDocPreview(btn.dataset.docName)
})

btnDocRefresh?.addEventListener('click', () => {
  // 手动刷新时清空缓存，保证刚重新生成的文档内容立即生效
  docHtmlCache.clear()
  refreshDocList()
})

btnDocOpenBrowser?.addEventListener('click', async () => {
  if (!state.docActive) return
  const original = btnDocOpenBrowser.textContent
  btnDocOpenBrowser.disabled = true
  try {
    await client.openDocInBrowser(state.docActive)
    btnDocOpenBrowser.textContent = '已打开 ✓'
  } catch {
    btnDocOpenBrowser.textContent = '打开失败'
  }
  setTimeout(() => {
    btnDocOpenBrowser.textContent = original
    btnDocOpenBrowser.disabled = !state.docActive
  }, 1500)
})

applyChangesWidth(state.changesWidth)
applyAppMenuCollapsed()
applySidebarCollapsed()
applyTodoPanel()
renderPeoplePage()
renderSkillsPage()
// 人员页可插拔 skill：启动时拉取角色绑定覆盖与本机 skill 注册表；其它窗口保存后由服务端广播同步
client.onRoleSkills((overrides) => {
  state.roleSkillOverrides = overrides || {}
  renderPeoplePage()
  renderSkillsPage()
  workflowPanelSig = ''
  renderWorkflowPanel()
})
// 人员启用 / 禁用：启动时拉取，其它窗口保存后由服务端广播同步
client.onRoleEnabled((disabled) => {
  state.disabledRoleIds = ROLE_ORDER.filter((id) => Array.isArray(disabled) && disabled.includes(id))
  renderPeoplePage()
  collapseDisabledExpandedStage()
  workflowSig = ''
  workflowPanelSig = ''
  pipelineCardHtmlCache = ''
  renderWorkflowStepper()
  renderWorkflowPanel()
  renderPipelineCard()
})
// 服务端监听 ~/.codex/skills 后主动推送：下载/删除 skill 时选择器实时更新，无需重启或刷新
client.onSkillRegistry((skills) => {
  const wasLoaded = state.skillRegistryLoaded
  state.skillRegistryLoaded = true
  if (wasLoaded && sameSkillRegistry(state.skillRegistry, skills)) return
  state.skillRegistry = skills
  renderPeoplePage()
  renderSkillsPage()
  // 注册表带触发词，加载完成后补刷一次面板，让第一栏 skill 命中高亮生效
  renderWorkflowPanel()
})
client.loadRoleSkills()
client.loadRoleEnabled()
// 注册表内容未变化时跳过重绘，避免打断正在输入的选择器搜索框焦点
function sameSkillRegistry(a, b) {
  if (a.length !== b.length) return false
  return a.every(
    (skill, index) =>
      skill.id === b[index].id &&
      skill.name === b[index].name &&
      skill.description === b[index].description &&
      skill.path === b[index].path,
  )
}
function refreshSkillRegistry() {
  client.skillList().then((skills) => {
    const wasLoaded = state.skillRegistryLoaded
    state.skillRegistryLoaded = skills !== null
    const next = skills || []
    if (wasLoaded && sameSkillRegistry(state.skillRegistry, next)) return
    state.skillRegistry = next
    renderPeoplePage()
    renderSkillsPage()
    // 首次拉到 skill 注册表后刷新面板：命中判定依赖 description 里的触发词
    renderWorkflowPanel()
  })
}
refreshSkillRegistry()

// ---------- 设置页：Codex CLI 可执行文件路径 ----------
// 来源说明：让用户知道当前生效路径是被环境变量、本页配置还是自动探测决定的
const CODEX_CLI_SOURCE_LABEL = {
  env: '来自环境变量 CODEX_CLI_PATH',
  config: '来自本页配置',
  detect: '自动探测',
  path: '来自系统 PATH',
}

// 渲染当前路径与来源；message 为空时清空提示文案
function renderCodexCliStatus(status, message = '') {
  if (!status) return
  codexCliCurrent.textContent = status.resolved || '未检测到'
  setClassFlag(codexCliCurrent, 'missing', !status.exists)
  const label = CODEX_CLI_SOURCE_LABEL[status.source] || status.source
  codexCliSource.textContent = status.exists ? label : `${label}（未找到可执行文件）`
  codexCliInput.value = status.configured || ''
  codexCliMsg.textContent = message
  codexCliMsg.classList.toggle('error', Boolean(message) && /失败|找不到/.test(message))
}

// 读取服务端解析结果：读取失败只提示，不影响页面其它功能
async function refreshCodexCli() {
  try {
    renderCodexCliStatus(await client.getCodexCli())
  } catch (error) {
    codexCliCurrent.textContent = '读取失败'
    codexCliMsg.textContent = error?.message || '读取 Codex CLI 路径失败'
    codexCliMsg.classList.add('error')
  }
}

// 保存路径（空字符串表示恢复自动探测），随后服务端会用新路径重启 app-server
async function submitCodexCliPath(path) {
  btnCodexCliSave.disabled = true
  btnCodexCliReset.disabled = true
  codexCliMsg.textContent = '正在保存并重启 Codex CLI…'
  try {
    const status = await client.saveCodexCli(path)
    if (status.startError) {
      // 路径已保存但启动失败：保留输入框里刚填的值，提示具体原因
      codexCliInput.value = status.configured || path
      renderCodexCliStatus(status, `已保存，但启动失败：${status.startError}`)
      codexCliMsg.classList.add('error')
      return
    }
    renderCodexCliStatus(status, '已保存并重启 Codex CLI，正在刷新页面…')
    // CLI 重启后模型、profile、历史会话都需要重新拉取，直接刷新页面最稳妥
    setTimeout(() => location.reload(), 600)
  } catch (error) {
    codexCliMsg.textContent = error?.message || '保存 Codex CLI 路径失败'
    codexCliMsg.classList.add('error')
  } finally {
    btnCodexCliSave.disabled = false
    btnCodexCliReset.disabled = false
  }
}

codexCliForm?.addEventListener('submit', (e) => {
  e.preventDefault()
  submitCodexCliPath(codexCliInput.value.trim())
})

btnCodexCliReset?.addEventListener('click', () => {
  codexCliInput.value = ''
  submitCodexCliPath('')
})

setAppPage(state.appPage)

// 会话项的公共点击处理：星标切换收藏，双击标题行内重命名，单击打开会话
function handleSidebarThreadClick(e, { reveal = false } = {}) {
  // 收藏星标：只切换右侧收藏栏，不打开会话
  const favBtn = e.target.closest('[data-thread-favorite]')
  if (favBtn) {
    e.stopPropagation()
    toggleFavorite(favBtn.dataset.threadFavorite)
    return true
  }
  const item = e.target.closest('[data-thread]')
  if (!item) return false
  // 双击标题进入行内重命名；首击打开会话不受影响
  if (e.detail === 2 && e.target.closest('.thread-preview')) {
    beginTitleEdit(e.target.closest('.thread-preview'), item.dataset.thread, 'thread-title-input')
    return true
  }
  const threadId = item.dataset.thread
  if (reveal) openThread(threadId).then(() => revealThreadInSidebar(threadId))
  else openThread(threadId)
  return true
}

// 标题栏编辑入口：按钮点击与双击标题都进入行内编辑
btnRenameThread.addEventListener('click', beginChatTitleEdit)
document.querySelector('#chat-title').addEventListener('dblclick', beginChatTitleEdit)

threadList.addEventListener('click', (e) => {
  if (handleSidebarThreadClick(e)) return
  // 项目一级的新对话 icon：切到该项目目录再新建会话，不改变项目展开状态
  const newBtn = e.target.closest('[data-project-new]')
  if (newBtn) {
    e.stopPropagation()
    const cwd = newBtn.dataset.projectNew
    if (cwd) setCwd(cwd)
    newThread()
    return
  }
  // 点击项目标题切换展开/收起：手风琴模式，每次只展开一个项目
  const toggle = e.target.closest('[data-project-toggle]')
  if (toggle) {
    const key = toggle.dataset.projectToggle || ''
    if (state.expandedProjects.has(key)) state.expandedProjects.delete(key)
    else expandOnlyProject(key)
    renderThreadList()
    return
  }
})

// 右侧「最近记录」：标题折叠与项目分组独立，点击记录后仅在项目已展开时定位左侧记录
recentList.addEventListener('click', (e) => {
  if (e.target.closest('[data-recent-toggle]')) {
    state.recentCollapsed = !state.recentCollapsed
    renderFavoriteList()
    return
  }
  handleSidebarThreadClick(e, { reveal: true })
})

// 双击项目名进入行内重命名（两次 click 的折叠切换相互抵消）
threadList.addEventListener('dblclick', (e) => {
  const name = e.target.closest('.project-name')
  const project = name?.closest('[data-project]')
  if (!project) return
  e.preventDefault()
  e.stopPropagation()
  beginProjectNameEdit(project.dataset.project)
})

// 右侧收藏栏：点击记录打开会话，点击星标取消收藏
favoriteList.addEventListener('click', (e) => {
  if (favoriteSuppressClick || e.target.closest('.favorite-drag-handle')) {
    e.preventDefault()
    e.stopPropagation()
    return
  }
  const removeBtn = e.target.closest('[data-favorite-remove]')
  if (removeBtn) {
    e.stopPropagation()
    toggleFavorite(removeBtn.dataset.favoriteRemove)
    return
  }
  const item = e.target.closest('[data-favorite-thread]')
  if (item) {
    // 收藏栏同样支持双击标题行内重命名
    if (e.detail === 2 && e.target.closest('.thread-preview')) {
      beginTitleEdit(e.target.closest('.thread-preview'), item.dataset.favoriteThread, 'thread-title-input')
      return
    }
    const threadId = item.dataset.favoriteThread
    // 打开会话后仅在所属项目已展开时同步定位左侧记录
    openThread(threadId).then(() => revealThreadInSidebar(threadId))
  }
})

// Todo 页面：表单添加、搜索过滤、勾选完成、双击编辑、删除
todoAddForm.addEventListener('submit', (e) => {
  e.preventDefault()
  if (addTodo(todoInput.value)) todoInput.value = ''
  todoInput.focus()
})

todoSearch.addEventListener('input', () => {
  todoListHtml = null
  renderTodoList()
})

todoList.addEventListener('click', (e) => {
  // 点击「已完成」分组标题折叠/展开已完成条目
  if (e.target.closest('[data-todo-done-toggle]')) {
    state.todoDoneCollapsed = !state.todoDoneCollapsed
    persistTodoDoneCollapsed()
    renderTodoList()
    return
  }
  const toggle = e.target.closest('[data-todo-toggle]')
  if (toggle) {
    toggleTodo(toggle.dataset.todoToggle)
    return
  }
  const remove = e.target.closest('[data-todo-remove]')
  if (remove) removeTodo(remove.dataset.todoRemove)
})

todoList.addEventListener('dblclick', (e) => {
  const textEl = e.target.closest('.todo-text')
  if (textEl) beginTodoEdit(textEl)
})

// 收藏栏拖拽排序：按住左侧手柄后移动超过 4px 才进入拖拽，避免普通点击误触
favoriteList.addEventListener('pointerdown', (e) => {
  if (favoriteDrag || titleEditing || e.button !== 0) return
  const handle = e.target.closest('.favorite-drag-handle')
  const item = handle?.closest('[data-favorite-thread]')
  if (!handle || !item) return
  e.preventDefault()
  favoriteSuppressClick = false
  clearTimeout(favoriteSuppressClickTimer)
  favoriteDrag = {
    id: item.dataset.favoriteThread,
    pointerId: e.pointerId,
    startY: e.clientY,
    started: false,
    handle,
    item,
  }
  try {
    handle.setPointerCapture(e.pointerId)
  } catch {
    // 指针捕获不可用时仍可在列表内拖拽
  }
})

// 指针捕获或移出收藏栏时都继续跟踪，避免在栏外松手后残留拖拽状态
window.addEventListener('pointermove', (e) => {
  const drag = favoriteDrag
  if (!drag || e.pointerId !== drag.pointerId) return
  if (!drag.started) {
    if (Math.abs(e.clientY - drag.startY) < 4) return
    drag.started = true
    favoriteSuppressClick = true
    drag.item.classList.add('dragging')
  }
  e.preventDefault()
  updateFavoriteDragTarget(e.clientX, e.clientY)
})

window.addEventListener('pointerup', (e) => {
  const drag = favoriteDrag
  if (!drag || e.pointerId !== drag.pointerId) return
  finishFavoriteDrag(drag.started)
})

window.addEventListener('pointercancel', (e) => {
  const drag = favoriteDrag
  if (!drag || e.pointerId !== drag.pointerId) return
  finishFavoriteDrag(false)
})

// 窗口失焦时取消未完成的拖拽，避免拖拽状态残留
window.addEventListener('blur', () => {
  if (favoriteDrag) finishFavoriteDrag(false)
})

// 拖拽过程中按 Esc 取消排序，不改变当前收藏顺序
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && favoriteDrag?.started) finishFavoriteDrag(false)
})

// 右侧文件变更栏：点击文件行展开/收起对应 diff
changesList.addEventListener('click', (e) => {
  // 文件行上的 VS Code 小按钮：直接打开文件，不触发展开/收起 diff
  const vscodeBtn = e.target.closest('[data-open-vscode]')
  if (vscodeBtn) {
    e.stopPropagation()
    openWorkflowFileInVsCode(vscodeBtn.dataset.openVscode)
    return
  }
  const row = e.target.closest('[data-change-path]')
  if (!row) return
  const path = row.dataset.changePath
  const diffEl = row.nextElementSibling
  const isOpen = row.classList.contains('open')
  row.classList.toggle('open', !isOpen)
  if (diffEl) diffEl.classList.toggle('open', !isOpen)
  if (isOpen) state.expandedChanges.delete(path)
  else {
    state.expandedChanges.add(path)
    // 侧栏 diff 默认不渲染，首次展开时从当前会话变更里取回内容
    const change = collectSessionFileChanges().find((item) => item.path === path)
    if (diffEl && change) renderDiffInto(diffEl, change.diff)
  }
})

// 右键项目一级显示「移除」，右键历史记录显示「重命名」「删除」；空白处保留浏览器默认行为
threadList.addEventListener('contextmenu', (e) => {
  const item = e.target.closest('[data-thread]')
  if (item) {
    e.preventDefault()
    openContextMenu(e.clientX, e.clientY, {
      type: 'thread',
      value: item.dataset.thread,
      source: 'left',
    })
    return
  }
  const project = e.target.closest('[data-project]')
  if (!project) return
  e.preventDefault()
  openContextMenu(e.clientX, e.clientY, { type: 'project', value: project.dataset.project })
})

// 右侧「最近记录」复用同一套右键菜单：重命名与删除
recentList.addEventListener('contextmenu', (e) => {
  const item = e.target.closest('[data-thread]')
  if (!item) return
  e.preventDefault()
  openContextMenu(e.clientX, e.clientY, {
    type: 'thread',
    value: item.dataset.thread,
    source: 'recent',
  })
})

contextMenu.addEventListener('click', (e) => {
  const action = e.target.closest('[data-context-action]')
  if (!action) return
  const { targetType, target, source } = contextMenu.dataset
  closeContextMenu()
  if (action.dataset.contextAction === 'remove-project') removeProject(target)
  else if (action.dataset.contextAction === 'delete-thread') deleteThread(target)
  else if (action.dataset.contextAction === 'rename-thread') {
    if (targetType === 'project') beginProjectNameEdit(target)
    else beginSidebarTitleEdit(target, source)
  }
})

// 点击菜单外区域、按 Esc、滚动或窗口变化时收起菜单
document.addEventListener('pointerdown', (e) => {
  if (!contextMenu.hidden && !contextMenu.contains(e.target)) closeContextMenu()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeContextMenu()
})
document.addEventListener('scroll', closeContextMenu, true)
window.addEventListener('blur', closeContextMenu)
window.addEventListener('resize', closeContextMenu)

modelSelect.addEventListener('change', () => {
  state.model = modelSelect.value || null
  renderEffortOptions()
  saveCurrentThreadPref()
})

// 选择 profile 后自动执行 cx -s 的等价切换，随后由 profile-changed 广播刷新模型与会话偏好
profileSelect.addEventListener('change', async () => {
  const name = profileSelect.value
  if (!name || name === state.profile) return
  const previous = state.profile
  profileSelect.disabled = true
  try {
    const result = await client.switchProfile(name)
    state.profile = result?.current || name
    profileSelect.value = state.profile
  } catch (error) {
    profileSelect.value = previous || ''
    appendError(`切换 profile 失败：${error?.message || error}`)
  } finally {
    profileSelect.disabled = false
  }
})

effortSelect.addEventListener('change', () => {
  state.effort = effortSelect.value || null
  saveCurrentThreadPref()
})

permissionSelect.addEventListener('change', () => {
  state.permissionMode = normalizePermissionMode(permissionSelect.value)
  permissionSelect.value = state.permissionMode
  saveCurrentThreadPref()
})

themeToggle.addEventListener('click', () => {
  setTheme(getNextTheme(document.documentElement.dataset.theme))
})

// 点击下拉框外壳（包括箭头区域）时打开对应下拉框，保持整块组件可点击
document.querySelectorAll('.select-field').forEach((field) => {
  const select = field.querySelector('select')
  field.addEventListener('click', (e) => {
    if (e.target === select) return
    select.focus()
    try {
      select.showPicker?.()
    } catch {
      // 不支持 showPicker 或调用受限时仅聚焦
    }
  })
})

// 根据当前模型支持的推理强度刷新强度下拉，尽量保留用户已选值
function renderEffortOptions() {
  const model = state.models.find((m) => m.model === (modelSelect.value || state.model))
  const efforts = model?.supportedReasoningEfforts || []
  effortSelect.innerHTML = efforts
    .map(
      (e) =>
        `<option value="${escapeHtml(e.reasoningEffort)}" title="${escapeHtml(e.description || '')}">${escapeHtml(e.reasoningEffort)}</option>`,
    )
    .join('')
  const values = efforts.map((e) => e.reasoningEffort)
  // 当前强度仍被该模型支持则保留，否则回落到模型默认强度
  if (state.effort && values.includes(state.effort)) {
    effortSelect.value = state.effort
  } else if (model?.defaultReasoningEffort && values.includes(model.defaultReasoningEffort)) {
    state.effort = model.defaultReasoningEffort
    effortSelect.value = state.effort
  } else {
    state.effort = values[0] ?? null
    if (state.effort) effortSelect.value = state.effort
  }
  effortSelect.disabled = !values.length
}

// 代码块与整轮对话复制
conversation.addEventListener('click', async (e) => {
  const turnBtn = e.target.closest('.turn-copy-btn')
  if (turnBtn) {
    clearTimeout(turnBtn._copyTimer)
    turnBtn.classList.remove('copied')
    turnBtn.title = '复制本轮对话'
    turnBtn.setAttribute('aria-label', '复制本轮对话')
    const text = collectTurnCopyText(turnBtn.dataset.turnCopy)
    if (!text) {
      turnBtn.title = '本轮没有可复制的文字'
      turnBtn._copyTimer = setTimeout(() => {
        turnBtn.title = '复制本轮对话'
      }, 1500)
      return
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      turnBtn.title = '复制失败，请检查剪贴板权限'
      turnBtn._copyTimer = setTimeout(() => {
        turnBtn.title = '复制本轮对话'
      }, 1500)
      return
    }
    turnBtn.classList.add('copied')
    turnBtn.title = '已复制本轮对话'
    turnBtn.setAttribute('aria-label', '已复制本轮对话')
    turnBtn._copyTimer = setTimeout(() => {
      turnBtn.classList.remove('copied')
      turnBtn.title = '复制本轮对话'
      turnBtn.setAttribute('aria-label', '复制本轮对话')
    }, 1500)
    return
  }
  const btn = e.target.closest('.btn-copy')
  if (!btn) return
  const code = btn.closest('.code-block')?.querySelector('code')?.textContent ?? ''
  await navigator.clipboard.writeText(code)
  btn.textContent = '已复制 ✓'
  setTimeout(() => {
    btn.textContent = '复制'
  }, 1500)
})

// ---------- 初始化 ----------
// 读取本机 profile 列表并回显当前选中的账号
async function refreshProfiles() {
  try {
    const res = await client.profileList()
    const profiles = res?.profiles || []
    state.profile = res?.current || null
    profileSelect.innerHTML = profiles
      .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
      .join('')
    if (state.profile && profiles.includes(state.profile)) profileSelect.value = state.profile
    profileSelect.disabled = !profiles.length
  } catch {
    // profile 列表获取失败时保留现有下拉，不阻塞页面启动
  }
}

// 按当前 profile 刷新模型列表、默认模型与推理强度
async function refreshModels() {
  try {
    const res = await client.request('model/list', {})
    const models = (res.data || []).filter((m) => !m.hidden)
    state.models = models
    modelSelect.innerHTML = models
      .map((m) => `<option value="${escapeHtml(m.model)}">${escapeHtml(m.displayName || m.model)}</option>`)
      .join('')
    // config/read 返回 profile 同步到顶层的 model / model_reasoning_effort
    let config = null
    try {
      config = (await client.request('config/read', { includeLayers: false }))?.config
    } catch {
      // config/read 不可用时回落到 model/list 的默认模型
    }
    const preferred = models.find((m) => m.model === config?.model)
    const defaultModel = preferred ?? models.find((m) => m.isDefault) ?? models[0]
    if (defaultModel) {
      modelSelect.value = defaultModel.model
      state.model = defaultModel.model
    }
    state.effort = config?.model_reasoning_effort ?? null
    renderEffortOptions()
  } catch {
    // 模型列表失败时仍可使用默认模型
  }
}

async function init() {
  // 默认工作目录由 dev server 注入，用户可在侧边栏切换
  setCwd(document.querySelector('meta[name="codex-cwd"]')?.content ?? null)
  renderFavoriteList()
  client.loadFavorites(state.profileHash)
  renderTodoList()
  client.loadTodos()
  // 会话级角色流水线：启动时拉回全部进度，按 threadId 挂到对应会话上
  client.loadPipelines()
  renderFileChanges()
  // 模型与会话列表并行加载，缩短启动空白时间
  const [, , threads] = await Promise.all([refreshProfiles(), refreshModels(), refreshThreads()])
  // 刷新页面时自动打开最近一次历史会话，而不是新建会话
  if (threads.length) {
    try {
      await openThread(threads[0].id)
    } catch {
      // 历史会话加载失败时回落到欢迎屏，不阻塞输入
    }
  }
  state.booting = false
  // 只有没有可打开的历史会话时才显示新对话欢迎屏
  if (!state.threadId) {
    renderWelcome()
    setChatTitle(null)
  }
  input.focus()
}

init()

// 生产环境注册 Service Worker 支持 PWA；dev 下跳过，避免缓存干扰 HMR 与 WebSocket 桥接
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // 注册失败不影响页面使用，仅在控制台提示
    console.warn('[codex] Service Worker 注册失败')
  })
}
