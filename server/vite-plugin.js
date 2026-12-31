/**
 * Vite 插件：在 dev server 上挂一个带令牌校验的 WebSocket，
 * 把浏览器消息桥接到 codex app-server。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import {
  CodexBridge,
  codexHome,
  codexProfileHash,
  currentProfile,
  listProfiles,
  switchProfile,
} from './codex-bridge.js'
import { getCodexCliStatus, writeCodexCliConfig } from './codex-cli.js'
import {
  readProfileFavorites,
  readTodos,
  writeProfileFavorites,
  writeTodos,
} from './favorites-store.js'
import { openInVsCode } from './open-in-editor.js'
import { listDocs, openDocInSystemBrowser, readDoc } from './doc-registry.js'
import { readRoleSkills, writeRoleSkills } from './role-skills-store.js'
import { readDisabledRoles, writeDisabledRoles } from './role-enabled-store.js'
import { readSessionPipelines, writeSessionPipeline, writeTaskReport } from './session-pipeline-store.js'
import { listSkills, watchSkills } from './skill-registry.js'
import {
  GitBranchTracker,
  abortGitMerge,
  checkoutGitBranch,
  finishGitMerge,
  listGitBranches,
  mergeGitBranch,
  pushGit,
  resolveGitConflict,
} from './git-branch.js'

// 工作目录弹窗的「我的电脑」层：Windows 盘符不固定，逐个探测 A-Z 收集存在的磁盘根；
// 其它平台只有 / 一个根目录，直接返回它
function listFsRoots() {
  if (process.platform !== 'win32') return ['/']
  const roots = []
  for (let code = 65; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return roots
}

export function codexAppServer() {
  const token = randomBytes(24).toString('hex')
  let bridge = null
  let wss = null

  const broadcast = (payload) => {
    const data = JSON.stringify(payload)
    for (const client of wss?.clients ?? []) {
      if (client.readyState === WebSocket.OPEN) client.send(data)
    }
  }

  const getBridge = () => {
    if (!bridge) {
      bridge = new CodexBridge()
      // profile 切换导致 app-server 重启后，通知所有页面刷新模型与配置
      bridge.onProfileChange((hash) => broadcast({ t: 'profile-changed', hash }))
      bridge.start().catch((error) => console.error('[codex]', error))
    }
    return bridge
  }

  return {
    name: 'codex-app-server',
    // 令牌注入与 WebSocket 桥接只在 dev server 下有意义
    apply: 'serve',

    configureServer(server) {
      // 不使用 ws 的 server 模式：它会监听 httpServer 上的所有 upgrade，
      // 对非 /codex-ws 路径（如 Vite HMR 的 ws://host/）直接 400 中断握手，
      // 导致 HMR 客户端不断重连、页面反复刷新。
      // 改用 noServer 模式，只接管 /codex-ws，其余 upgrade 原样放行。
      wss = new WebSocketServer({ noServer: true })

      // 项目目录的 git 状态跟踪：前端订阅 cwd 列表，分支或未提交文件变化后推送最新快照
      const gitTracker = new GitBranchTracker()
      const gitClients = new Map()
      // 监听 ~/.codex/skills：新下载的 skill 落盘后立即广播最新注册表，无需重启或刷新页面
      const stopSkillWatch = watchSkills((skills) => broadcast({ t: 'skills-registry', skills }))

      server.httpServer?.on('upgrade', (req, socket, head) => {
        const { pathname } = new URL(req.url, 'http://localhost')
        if (pathname !== '/codex-ws') return
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req)
        })
      })

      wss.on('connection', (ws, req) => {
        const url = new URL(req.url, 'http://localhost')
        // 令牌不匹配直接断开，避免本机其他程序接管 codex
        if (url.searchParams.get('token') !== token) {
          ws.close(4001, 'unauthorized')
          return
        }

        const codex = getBridge()
        const send = (payload) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload))
        }

        // 每个连接一个监听器：状态变化只推给订阅了该 cwd 的页面
        const onGitState = (cwd, snapshot) =>
          send({ t: 'git-state', states: { [cwd]: snapshot } })
        const gitState = { cwds: new Set(), listener: onGitState }
        gitClients.set(ws, gitState)

        const offNotify = codex.onNotification(({ method, params }) =>
          send({ t: 'notify', method, params }),
        )
        const offRequest = codex.onServerRequest(({ id, method, params }) =>
          send({ t: 'ask', id, method, params }),
        )

        ws.on('message', async (raw) => {
          let message
          try {
            message = JSON.parse(String(raw))
          } catch {
            return
          }

          if (message.t === 'req') {
            try {
              const result = await codex.call(message.method, message.params)
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error.message, code: error.code ?? null },
              })
            }
          }

          if (message.t === 'answer') {
            codex.respond(message.id, message.result)
          }

          // 工作流「结果」里点击文件：用本机 VS Code 打开（code -g <file>），响应沿用 res 信封
          if (message.t === 'open-file') {
            try {
              const result = await openInVsCode(
                message.params?.path,
                process.cwd(),
                message.params?.line,
                message.params?.column,
              )
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '打开 VS Code 失败' },
              })
            }
          }

          // 读取本机 Codex skill 正文：工作流阶段 AI 判定用 workflow-stage-judge 的规则做指令
          if (message.t === 'skill-get') {
            const name = String(message.name || '')
            let content = ''
            // 只允许合法的 skill 目录名，避免任意路径读取
            if (/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
              try {
                content = readFileSync(join(codexHome(), 'skills', name, 'SKILL.md'), 'utf8')
              } catch {
                content = ''
              }
            }
            send({ t: 'res', id: message.id, result: { content } })
          }

          // Codex CLI 可执行文件路径：不同机器安装位置不同，「设置」页读取并保存
          if (message.t === 'codex-cli-get') {
            send({ t: 'res', id: message.id, result: getCodexCliStatus() })
          }

          if (message.t === 'codex-cli-save') {
            try {
              writeCodexCliConfig(message.path)
              // 保存后立即用新路径重启 app-server；启动失败不吞掉，随结果返回给设置页提示
              let startError = null
              try {
                await codex.restart()
              } catch (error) {
                startError = error?.message || 'Codex CLI 启动失败'
              }
              send({
                t: 'res',
                id: message.id,
                result: { ...getCodexCliStatus(), startError },
              })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '保存 Codex CLI 路径失败', code: null },
              })
            }
          }

          // 【人员】页的可插拔 skill：列出本机全部 skill、读取/保存角色绑定覆盖，保存后广播给其它窗口
          if (message.t === 'skill-list') {
            send({ t: 'res', id: message.id, result: { skills: listSkills() } })
          }

          // Doc 页：列出 doc/ 下的 HTML 离线文档、读取正文（iframe srcdoc 本应用内预览）、系统浏览器打开
          if (message.t === 'doc-list') {
            try {
              send({ t: 'res', id: message.id, result: { docs: listDocs() } })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '读取文档列表失败', code: null },
              })
            }
          }

          // 工作目录弹窗「上一级」退到顶时的磁盘列表：由本地服务探测，不经过 codex app-server
          if (message.t === 'fs-roots') {
            send({ t: 'res', id: message.id, result: { roots: listFsRoots() } })
          }

          if (message.t === 'doc-content') {
            try {
              send({ t: 'res', id: message.id, result: readDoc(message.name) })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '读取文档失败', code: null },
              })
            }
          }

          if (message.t === 'doc-open-browser') {
            try {
              send({ t: 'res', id: message.id, result: await openDocInSystemBrowser(message.name) })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '系统浏览器打开失败', code: null },
              })
            }
          }

          if (message.t === 'role-skills-get') {
            send({ t: 'role-skills', overrides: readRoleSkills() })
          }

          if (message.t === 'role-skills-save') {
            const overrides = writeRoleSkills(message.overrides)
            broadcast({ t: 'role-skills', overrides })
          }

          if (message.t === 'role-enabled-get') {
            send({ t: 'role-enabled', disabled: readDisabledRoles() })
          }

          if (message.t === 'role-enabled-save') {
            const disabled = writeDisabledRoles(message.disabled)
            broadcast({ t: 'role-enabled', disabled })
          }

          // 输入框顶部的 git 操作：分支列表 / 切换分支 / merge / 冲突解决 / push，
          // 响应沿用 req/res 的 id 匹配
          if (message.t === 'git-req') {
            try {
              let result
              if (message.method === 'branches') {
                result = await listGitBranches(message.params?.cwd)
              } else if (message.method === 'checkout') {
                result = await checkoutGitBranch(message.params?.cwd, message.params?.branch)
                // 切换成功后立即重读并向订阅该项目的所有页面推送最新分支与计数
                await gitTracker.refresh(message.params?.cwd)
              } else if (message.method === 'merge') {
                result = await mergeGitBranch(message.params?.cwd, message.params?.branch)
                // 合并可能成功、产生冲突或被拒绝，统一刷新一次，让冲突文件与计数立即同步
                await gitTracker.refresh(message.params?.cwd)
              } else if (message.method === 'resolve-conflict') {
                result = await resolveGitConflict(
                  message.params?.cwd,
                  message.params?.file,
                  message.params?.strategy,
                )
                await gitTracker.refresh(message.params?.cwd)
              } else if (message.method === 'finish-merge') {
                result = await finishGitMerge(message.params?.cwd)
                await gitTracker.refresh(message.params?.cwd)
              } else if (message.method === 'abort-merge') {
                result = await abortGitMerge(message.params?.cwd)
                await gitTracker.refresh(message.params?.cwd)
              } else if (message.method === 'push') {
                result = await pushGit(message.params?.cwd)
                await gitTracker.refresh(message.params?.cwd)
              } else {
                throw new Error(`未知 git 操作：${message.method}`)
              }
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || 'git 操作失败' },
              })
            }
          }

          // 收藏由本地服务共享存储：Chrome PWA 与原生 WKWebView 读写同一份数据
          if (message.t === 'favorites-get') {
            const profile = typeof message.profile === 'string' ? message.profile : ''
            send({ t: 'favorites', profile, favorites: readProfileFavorites(profile) })
          }

          // 最近一次上游错误响应（429 等）：codex 会丢弃响应体，由本地代理捕获后按需取回，
          // 复用 res 信封走请求-响应匹配
          if (message.t === 'provider-error-get') {
            send({ t: 'res', id: message.id, result: codex.getProviderError() ?? null })
          }

          if (message.t === 'favorites-save') {
            const profile = typeof message.profile === 'string' ? message.profile : ''
            const favorites = writeProfileFavorites(profile, message.favorites)
            broadcast({ t: 'favorites', profile, favorites })
          }

          // Todo 待办由本地服务共享存储：不区分 profile，跨窗口读写同一份数据
          if (message.t === 'todos-get') {
            send({ t: 'todos', todos: readTodos() })
          }

          if (message.t === 'todos-save') {
            const todos = writeTodos(message.todos)
            broadcast({ t: 'todos', todos })
          }

          // 会话级角色流水线：读取全部会话进度；单条保存后广播给其它已打开的窗口
          if (message.t === 'pipeline-get') {
            send({ t: 'pipelines', pipelines: readSessionPipelines() })
          }

          if (message.t === 'pipeline-save') {
            const threadId = typeof message.threadId === 'string' ? message.threadId : ''
            const pipeline = writeSessionPipeline(threadId, message.pipeline ?? null)
            if (threadId) broadcast({ t: 'pipeline', threadId, pipeline })
          }

          // 任务汇报 md：同一轮需求所有角色汇报合并成一份文件，前端内容有变化时整份覆盖写入
          if (message.t === 'task-report-save') {
            try {
              const result = writeTaskReport(message.threadId, message.cycle, message.markdown)
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({ t: 'res', id: message.id, error: { message: error?.message || '任务汇报 md 写入失败' } })
            }
          }

          // 底部 profile 下拉：列出 ~/.codex/auth 下的账号
          if (message.t === 'profile-list') {
            send({
              t: 'res',
              id: message.id,
              result: { profiles: listProfiles(), current: currentProfile() },
            })
          }

          // 等价于 cx -s：切换软链 + 同步顶层配置，随后让桥接器重启 app-server 并广播新指纹
          if (message.t === 'profile-switch') {
            try {
              const result = await switchProfile(message.name)
              await codex.ensureFresh()
              send({ t: 'res', id: message.id, result })
            } catch (error) {
              send({
                t: 'res',
                id: message.id,
                error: { message: error?.message || '切换 profile 失败', code: null },
              })
            }
          }

          // 前端同步当前可见项目的 cwd 列表：退订已消失的项目，订阅新增项目并返回最新状态；
          // 列表未变时重复发送等价于主动刷新（新增未跟踪文件不会改动 .git）
          if (message.t === 'git-watch') {
            const next = new Set(
              (Array.isArray(message.cwds) ? message.cwds : []).filter(
                (cwd) => typeof cwd === 'string' && cwd,
              ),
            )
            for (const cwd of gitState.cwds) {
              if (!next.has(cwd)) gitTracker.unsubscribe(cwd, onGitState)
            }
            gitState.cwds = next
            const states = {}
            await Promise.all(
              [...next].map(async (cwd) => {
                states[cwd] = await gitTracker.subscribe(cwd, onGitState)
              }),
            )
            send({ t: 'git-state', states })
          }
        })

        ws.on('close', () => {
          offNotify()
          offRequest()
          const state = gitClients.get(ws)
          if (state) {
            for (const cwd of state.cwds) gitTracker.unsubscribe(cwd, state.listener)
            gitClients.delete(ws)
          }
        })
      })

      server.httpServer?.on('close', () => {
        wss.close()
        gitTracker.stop()
        stopSkillWatch()
        bridge?.stop()
      })
    },

    // 把一次性令牌注入页面，前端用它建立 WebSocket
    transformIndexHtml() {
      return [
        { tag: 'meta', attrs: { name: 'codex-token', content: token }, inject: 'head' },
        // 默认工作目录取 dev server 的启动目录，侧边栏可再切换
        { tag: 'meta', attrs: { name: 'codex-cwd', content: process.cwd() }, inject: 'head' },
        // 当前 profile 指纹，页面加载时用来判断本地会话偏好是否已过期
        { tag: 'meta', attrs: { name: 'codex-profile', content: codexProfileHash() }, inject: 'head' },
      ]
    },
  }
}
