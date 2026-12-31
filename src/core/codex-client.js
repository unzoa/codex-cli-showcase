/**
 * 浏览器端 Codex 客户端：
 * 通过 WebSocket 连接本地 Vite 插件，再由插件转发到 codex app-server。
 * 消息分三类：req/res（请求响应）、notify（事件流）、ask/answer（服务端审批请求）。
 */
export class CodexClient {
  constructor(token) {
    this.pending = new Map()
    this.notifyHandlers = new Set()
    this.askHandlers = new Set()
    this.profileHandlers = new Set()
    this.gitStateHandlers = new Set()
    this.favoriteHandlers = new Set()
    this.todoHandlers = new Set()
    this.pipelineHandlers = new Set()
    this.roleSkillHandlers = new Set()
    this.roleEnabledHandlers = new Set()
    this.skillRegistryHandlers = new Set()
    this.nextId = 1

    const protocol = location.protocol === 'https:' ? 'wss' : 'ws'
    this.ws = new WebSocket(`${protocol}://${location.host}/codex-ws?token=${token}`)

    // 连接就绪前禁止发送，避免 "Still in CONNECTING state" 错误
    this.opened = new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) {
        resolve()
        return
      }
      const fail = () =>
        reject(new Error('无法连接本地 Codex 服务，请确认 npm run dev 正在运行'))
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', fail, { once: true })
      this.ws.addEventListener('close', fail, { once: true })
    })

    this.ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }

      if (message.t === 'res') {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        if (message.error) {
          const error = new Error(message.error.message || 'codex 请求失败')
          error.code = message.error.code
          pending.reject(error)
        } else {
          pending.resolve(message.result)
        }
      }

      if (message.t === 'notify') {
        for (const fn of this.notifyHandlers) fn(message.method, message.params)
      }

      if (message.t === 'ask') {
        for (const fn of this.askHandlers) fn({ id: message.id, method: message.method, params: message.params })
      }

      if (message.t === 'profile-changed') {
        for (const fn of this.profileHandlers) fn({ hash: message.hash })
      }

      if (message.t === 'git-state') {
        for (const fn of this.gitStateHandlers) fn(message.states || {})
      }

      if (message.t === 'favorites') {
        for (const fn of this.favoriteHandlers) fn(message)
      }

      if (message.t === 'todos') {
        for (const fn of this.todoHandlers) fn(message.todos)
      }

      if (message.t === 'pipelines' || message.t === 'pipeline') {
        for (const fn of this.pipelineHandlers) fn(message)
      }

      if (message.t === 'role-skills') {
        for (const fn of this.roleSkillHandlers) fn(message.overrides || {})
      }

      if (message.t === 'role-enabled') {
        for (const fn of this.roleEnabledHandlers) fn(Array.isArray(message.disabled) ? message.disabled : [])
      }

      if (message.t === 'skills-registry') {
        for (const fn of this.skillRegistryHandlers) fn(Array.isArray(message.skills) ? message.skills : [])
      }
    }
  }

  async request(method, params) {
    // 等待握手完成；页面刚打开或服务重连时请求会先排队
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'req', id, method, params }))
    })
  }

  // 项目 git 分支操作（列出分支 / 切换分支）：由本地 Vite 服务处理，
  // 响应沿用 res 信封，因此直接复用 request 的 id 匹配与 Promise 机制
  async gitRequest(method, params) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'git-req', id, method, params }))
    })
  }

  // 回复服务端发起的审批 / 用户输入请求
  answer(id, result) {
    this.ws.send(JSON.stringify({ t: 'answer', id, result }))
  }

  // 用本机 VS Code 打开文件（工作流「结果」面板点击文件时调用）：
  // 本地 Vite 服务收到后执行 code -g <file>，响应沿用 res 信封复用 pending 匹配
  async openInEditor(filePath, line = null, column = null) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'open-file', id, params: { path: filePath, line, column } }))
    })
  }

  // 读取本机 ~/.codex/skills/<name>/SKILL.md 正文（工作流阶段 AI 判定用它的规则做指令）；
  // 读不到返回空字符串，调用方退回纯关键词判定
  async skillContent(name) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) return ''
    const id = this.nextId++
    return new Promise((resolve) => {
      const finish = (value) => {
        clearTimeout(timer)
        if (this.pending.get(id)) this.pending.delete(id)
        resolve(value)
      }
      const timer = setTimeout(() => finish(''), 2000)
      this.pending.set(id, { resolve: (result) => finish(result?.content || ''), reject: () => finish('') })
      this.ws.send(JSON.stringify({ t: 'skill-get', id, name }))
    })
  }

  onNotify(fn) {
    this.notifyHandlers.add(fn)
  }

  onAsk(fn) {
    this.askHandlers.add(fn)
  }

  onProfileChange(fn) {
    this.profileHandlers.add(fn)
  }

  // 订阅项目目录的 git 状态：服务端监听 .git，分支或未提交文件变化后主动推送；
  // 重复发送同一列表会触发服务端重新读取一次状态
  watchGit(cwds) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'git-watch', cwds }))
      })
      .catch(() => {})
  }

  onGitState(fn) {
    this.gitStateHandlers.add(fn)
  }

  // 取最近一次上游错误响应（含响应体/响应头）；没有或超时都返回 null，不打断报错展示
  async providerError() {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) return null
    const id = this.nextId++
    return new Promise((resolve) => {
      const finish = (value) => {
        clearTimeout(timer)
        if (this.pending.get(id)) this.pending.delete(id)
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), 2000)
      this.pending.set(id, { resolve: finish, reject: () => finish(null) })
      this.ws.send(JSON.stringify({ t: 'provider-error-get', id }))
    })
  }

  // 收藏同步：通过本地 Vite 服务共享存储，跨 Chrome PWA 与原生 WKWebView
  loadFavorites(profile) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'favorites-get', profile }))
      })
      .catch(() => {})
  }

  saveFavorites(profile, favorites) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'favorites-save', profile, favorites }))
      })
      .catch(() => {})
  }

  onFavorites(fn) {
    this.favoriteHandlers.add(fn)
  }

  // Todo 共享存储：与收藏一样落到本地 Vite 服务，跨 Chrome PWA 与原生 WKWebView 同步
  loadTodos() {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'todos-get' }))
      })
      .catch(() => {})
  }

  saveTodos(todos) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'todos-save', todos }))
      })
      .catch(() => {})
  }

  onTodos(fn) {
    this.todoHandlers.add(fn)
  }

  // 会话级角色流水线：页面启动时拉取全部，变更时按 threadId 落盘并广播给其它窗口
  loadPipelines() {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'pipeline-get' }))
      })
      .catch(() => {})
  }

  savePipeline(threadId, pipeline) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'pipeline-save', threadId, pipeline }))
      })
      .catch(() => {})
  }

  // 任务汇报 md 落盘：本轮所有角色汇报合并成一份文件，内容变化时整份覆盖，返回绝对路径
  async saveTaskReport(threadId, cycle, markdown) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) return null
    const id = this.nextId++
    return new Promise((resolve) => {
      // 写盘失败不阻塞角色流转，返回 null 由调用方稍后重试
      this.pending.set(id, {
        resolve: (result) => resolve(result || null),
        reject: () => resolve(null),
      })
      this.ws.send(JSON.stringify({ t: 'task-report-save', id, threadId, cycle, markdown }))
    })
  }

  onPipelines(fn) {
    this.pipelineHandlers.add(fn)
  }

  // 【人员】页可插拔 skill：列出本机 ~/.codex/skills 下的全部 skill（含用户下载的第三方 skill）
  // 超时或连接失败返回 null，调用方据此区分「读取失败」与「确实没有 skill」
  async skillList() {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) return null
    const id = this.nextId++
    return new Promise((resolve) => {
      const finish = (value) => {
        clearTimeout(timer)
        if (this.pending.get(id)) this.pending.delete(id)
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), 2000)
      this.pending.set(id, {
        resolve: (result) => finish(Array.isArray(result?.skills) ? result.skills : null),
        reject: () => finish(null),
      })
      this.ws.send(JSON.stringify({ t: 'skill-list', id }))
    })
  }

  // 角色 → skill 绑定覆盖：页面启动时拉取，保存后由服务端广播给其它窗口
  loadRoleSkills() {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'role-skills-get' }))
      })
      .catch(() => {})
  }

  saveRoleSkills(overrides) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'role-skills-save', overrides }))
      })
      .catch(() => {})
  }

  onRoleSkills(fn) {
    this.roleSkillHandlers.add(fn)
  }

  // 人员启用 / 禁用状态：页面启动时拉取，保存后由服务端广播给其它窗口
  loadRoleEnabled() {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'role-enabled-get' }))
      })
      .catch(() => {})
  }

  saveRoleEnabled(disabled) {
    this.opened
      .then(() => {
        if (this.ws.readyState !== WebSocket.OPEN) return
        this.ws.send(JSON.stringify({ t: 'role-enabled-save', disabled }))
      })
      .catch(() => {})
  }

  onRoleEnabled(fn) {
    this.roleEnabledHandlers.add(fn)
  }

  // 服务端监听 ~/.codex/skills 推送的最新 skill 注册表
  onSkillRegistry(fn) {
    this.skillRegistryHandlers.add(fn)
  }

  // 读取本机 profile 列表及当前选中项（对应终端 cx -s 的候选账号）
  async profileList() {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'profile-list', id }))
    })
  }

  // 切换 profile：服务端执行 cx -s 等价操作并重启 app-server
  async switchProfile(name) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'profile-switch', id, name }))
    })
  }

  // 读取 Codex CLI 路径解析结果：用户配置、实际生效路径、来源（env/config/detect/path）
  async getCodexCli() {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'codex-cli-get', id }))
    })
  }

  // 保存 Codex CLI 路径并重启 app-server；传空字符串表示恢复自动探测
  async saveCodexCli(path) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'codex-cli-save', id, path }))
    })
  }

  // Doc 页：列出 doc/ 下的 HTML 离线文档、读取正文、用系统默认浏览器打开；
  // 三类请求都走 res 信封，复用 request 的 id 匹配与 Promise 机制
  async docRequest(type, name = null) {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: type, id, name }))
    })
  }

  docList() {
    return this.docRequest('doc-list')
  }

  docContent(name) {
    return this.docRequest('doc-content', name)
  }

  openDocInBrowser(name) {
    return this.docRequest('doc-open-browser', name)
  }

  // 工作目录弹窗的「我的电脑」层：由本地 Vite 服务探测磁盘根（Windows 盘符 / Unix 根目录），
  // 响应沿用 res 信封复用 pending 的 id 匹配
  async fsRoots() {
    await this.opened
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('与本地 Codex 服务的连接已断开，请刷新页面重试')
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ t: 'fs-roots', id }))
    })
  }
}
