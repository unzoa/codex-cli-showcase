/**
 * Codex app-server 桥接器：
 * 1. 以 stdio JSON-RPC 启动 `codex app-server --stdio`
 * 2. 提供 request/respond 通道，并把服务端通知与审批请求转发给订阅方
 * 3. 监听 ~/.codex 下 auth.json / config.toml 变化，profile 切换后自动重启子进程
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  watch,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ProviderUsageProxy, readActiveProviderBaseUrl } from './provider-proxy.js'
import { resolveCodexCli } from './codex-cli.js'

// codex 配置目录：优先 CODEX_HOME，否则 ~/.codex
export const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex')

const execFileAsync = promisify(execFile)

// profile 列表与 cx -s 保持一致：取 ~/.codex/auth/*.json 的文件名（去后缀），按版本号顺序排序
export function listProfiles() {
  const dir = join(codexHome(), 'auth')
  let names = []
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
  } catch {
    // auth 目录不存在时返回空列表
  }
  return names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

// 当前 profile：auth.json 软链指向 ~/.codex/auth/<name>.json 时取 <name>，否则返回 null
export function currentProfile() {
  try {
    const authDir = realpathSync(join(codexHome(), 'auth'))
    const target = realpathSync(join(codexHome(), 'auth.json'))
    if (dirname(target) !== authDir) return null
    return basename(target).replace(/\.json$/, '')
  } catch {
    return null
  }
}

// 等价于终端执行 `cx -s <name>`：把 auth.json 软链切到目标账号，并同步顶层 config.toml
export async function switchProfile(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error('无效的 profile 名称')
  }
  const authDir = join(codexHome(), 'auth')
  const authPath = join(authDir, `${name}.json`)
  let target
  try {
    target = realpathSync(authPath)
  } catch {
    throw new Error(`profile 不存在：${name}`)
  }
  // 防止名称校验之外仍通过软链逃出 auth 目录
  if (dirname(target) !== realpathSync(authDir)) {
    throw new Error(`无效的 profile：${name}`)
  }

  // 与 cx 函数一致：用 cx-sync.py 把 profile 的 model / provider / 推理强度写回顶层配置
  // 先同步配置再切软链：避免文件监听在 auth.json 已变、config.toml 还没写完时提前重启 app-server
  const syncScript = join(codexHome(), 'cx-sync.py')
  if (existsSync(syncScript)) {
    // cx-sync.py 用 Path.home() 定位 ~/.codex；CODEX_HOME 指向自定义的 .codex 目录时同步修正 HOME
    const env = { ...process.env }
    if (basename(codexHome()) === '.codex') env.HOME = dirname(codexHome())
    await execFileAsync('python3', [syncScript, name], { env })
  }

  // 先建临时软链再 rename 覆盖，避免先删后建出现 auth.json 短暂缺失
  const authJson = join(codexHome(), 'auth.json')
  const tempLink = join(codexHome(), `.auth.json.${process.pid}.${Date.now()}`)
  symlinkSync(target, tempLink)
  renameSync(tempLink, authJson)
  return { profiles: listProfiles(), current: currentProfile() }
}

// 当前 profile 指纹：只看 auth.json（软链指向 + 文件内容）
// 不能把 config.toml 算进来：codex 会往里写项目信任等无关配置，文件一变指纹就变，
// 会被误判成 profile 切换，前端按新 key 读收藏/隐藏项目时就读到空
export function codexProfileHash() {
  const dir = codexHome()
  const hash = createHash('sha1')
  try {
    hash.update(realpathSync(join(dir, 'auth.json')))
  } catch {
    // auth.json 不存在时仍用剩余内容计算
  }
  try {
    hash.update(readFileSync(join(dir, 'auth.json')))
  } catch {
    // auth.json 缺失或不可读时忽略
  }
  return hash.digest('hex')
}

export class CodexBridge {
  constructor() {
    this.pending = new Map()
    this.notifyListeners = new Set()
    this.requestListeners = new Set()
    this.exitListeners = new Set()
    this.profileListeners = new Set()
    this.nextId = 1
    this.child = null
    this.ready = null
    this.profileHash = null
    this.profileWatcher = null
    this.profileTimer = null
    this.proxy = null
    this.launching = false
  }

  start() {
    // #launch 需要先等本地代理监听端口，期间可能被再次调用，用 launching 防止重复拉起子进程
    if (this.child || this.launching) return this.ready

    this.profileHash = codexProfileHash()
    this.launching = true
    this.ready = this.#launch()
    // 仅用于复位 launching 标记，避免把 #launch 的失败吞掉或产生未处理的 rejection
    this.ready.then(
      () => {
        this.launching = false
      },
      () => {
        this.launching = false
      },
    )
    return this.ready
  }

  // 启动 app-server。若 config.toml 里配置了自定义 model_provider 且能解析出 base_url，
  // 则起一个本地转发代理并通过 -c 临时覆盖 base_url（不改用户的 config.toml），
  // 用来留住 codex 自己会丢弃的上游 429 响应体（服务商返回的超限说明与恢复时间）。
  async #launch() {
    this.#closeProxy()
    const args = await this.#prepareProxyArgs()
    // 可执行文件路径可配置（设置页 / CODEX_CLI_PATH / 自动探测），不再假定固定路径
    const cliPath = resolveCodexCli()
    const child = spawn(cliPath, [...args, 'app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Windows 下 npm 全局安装的是 codex.cmd，必须经 shell 才能启动
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath),
    })
    this.child = child

    // 可执行文件不存在（换机器后路径不同）时 spawn 不会抛异常，只发 error 事件；
    // 这里转成可读错误并清空 child，避免初始化请求一直挂起，也让后续调用可以重新尝试启动
    const spawnFailure = new Promise((_, reject) => {
      child.once('error', (error) => {
        const reason =
          error.code === 'ENOENT'
            ? `找不到 Codex CLI（${cliPath}），请在 App「设置」页填写本机 codex 路径，或设置环境变量 CODEX_CLI_PATH`
            : `启动 Codex CLI 失败（${cliPath}）：${error.message}`
        const failure = new Error(reason)
        if (this.child === child) {
          this.child = null
          this.ready = null
          this.#closeProxy()
          for (const { reject: rejectPending, timer } of this.pending.values()) {
            clearTimeout(timer)
            rejectPending(failure)
          }
          this.pending.clear()
        }
        reject(failure)
      })
    })

    child.stderr.on('data', (d) => {
      console.error('[codex app-server]', String(d).trim())
    })

    // stdout 按行切分 JSON-RPC 消息
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        this.#handleMessage(message)
      }
    })

    child.on('exit', (code) => {
      // 主动重启时旧进程的 exit 晚于新进程创建，不能误清掉新 child
      if (this.child !== child) return
      const error = new Error(`codex app-server exited with code ${code}`)
      for (const { reject } of this.pending.values()) reject(error)
      this.pending.clear()
      this.child = null
      this.ready = null
      for (const fn of this.exitListeners) fn(code)
    })

    this.#watchProfile()
    // 初始化握手与启动失败赛跑：spawn 失败时立即暴露错误，而不是等 180s 超时
    await Promise.race([this.#initialize(), spawnFailure])
  }

  // 返回传给 codex 的 -c 覆盖参数；解析失败或代理起不来时返回空数组，退化为直连上游
  async #prepareProxyArgs() {
    const provider = readActiveProviderBaseUrl(codexHome())
    if (!provider?.baseUrl) return []
    const proxy = new ProviderUsageProxy(provider.baseUrl)
    try {
      const port = await proxy.start()
      this.proxy = proxy
      return ['-c', `model_providers.${provider.id}.base_url="http://127.0.0.1:${port}"`]
    } catch (error) {
      proxy.close()
      console.error('[provider-proxy] 启动失败，本次直连上游', error)
      return []
    }
  }

  // 最近一次上游错误响应（含响应体与响应头），供前端解析用量限制与恢复时间
  getProviderError() {
    return this.proxy?.getLastError() ?? null
  }

  #closeProxy() {
    this.proxy?.close()
    this.proxy = null
  }

  // 监听 ~/.codex 目录，仅关心 auth.json / config.toml；防抖合并 cx -s 的连续改动
  // 指纹只算 auth.json，config.toml 变动会在 ensureFresh 里发现指纹没变，不会重启
  #watchProfile() {
    if (this.profileWatcher) return
    try {
      this.profileWatcher = watch(codexHome(), { persistent: false }, (_event, filename) => {
        if (filename && filename !== 'auth.json' && filename !== 'config.toml') return
        clearTimeout(this.profileTimer)
        this.profileTimer = setTimeout(() => {
          this.ensureFresh().catch((error) => console.error('[codex] profile 刷新失败', error))
        }, 300)
      })
      this.profileWatcher.on('error', () => {})
    } catch {
      // 目录不存在或平台不支持 watch 时退化为每次 call 前校验
    }
  }

  // 校验 profile 指纹，变化则重启 app-server 并通知订阅方
  async ensureFresh() {
    if (!this.child) return
    const current = codexProfileHash()
    if (current === this.profileHash) return
    this.profileHash = current
    await this.restart()
    for (const fn of this.profileListeners) fn(this.profileHash)
  }

  // 杀掉旧子进程并启动新进程，让新的 config.toml / auth.json 生效
  restart() {
    const old = this.child
    this.child = null
    this.ready = null
    const error = new Error('Codex profile 已切换，app-server 正在重启')
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.pending.clear()
    old?.kill()
    return this.start()
  }

  async #initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'codex-web', title: 'Codex Web', version: '0.1.0' },
      capabilities: null,
    })
    this.notify('initialized', {})
  }

  #handleMessage(message) {
    // 客户端请求的响应：id + result/error
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        const error = new Error(message.error.message || 'codex app-server error')
        error.code = message.error.code
        pending.reject(error)
      } else {
        pending.resolve(message.result)
      }
      return
    }

    // 服务端发起的请求（审批、用户输入等）：需要客户端回包
    if (message.id !== undefined && message.method) {
      for (const fn of this.requestListeners) {
        fn({ id: message.id, method: message.method, params: message.params })
      }
      return
    }

    // 普通通知：事件流
    if (message.method) {
      for (const fn of this.notifyListeners) {
        fn({ method: message.method, params: message.params })
      }
    }
  }

  // 发送请求并等待响应，带超时避免界面永久挂起
  request(method, params) {
    if (!this.child?.stdin.writable) {
      return Promise.reject(new Error('codex app-server 未运行'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`请求超时: ${method}`))
      }, 180_000)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  // 对外调用入口：确保 initialize 握手完成后再发业务请求
  async call(method, params) {
    // 每次请求前校验一次 profile，保证重启页面/应用后也能用上新配置
    await this.ensureFresh()
    await this.start()
    return this.request(method, params)
  }

  // 回应服务端发起的审批/输入请求
  respond(id, result) {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  notify(method, params) {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  onNotification(fn) {
    this.notifyListeners.add(fn)
    return () => this.notifyListeners.delete(fn)
  }

  onServerRequest(fn) {
    this.requestListeners.add(fn)
    return () => this.requestListeners.delete(fn)
  }

  onExit(fn) {
    this.exitListeners.add(fn)
    return () => this.exitListeners.delete(fn)
  }

  onProfileChange(fn) {
    this.profileListeners.add(fn)
    return () => this.profileListeners.delete(fn)
  }

  stop() {
    clearTimeout(this.profileTimer)
    this.profileWatcher?.close()
    this.profileWatcher = null
    this.#closeProxy()
    this.child?.kill()
  }
}
