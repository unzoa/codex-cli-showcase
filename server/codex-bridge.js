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
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ProviderUsageProxy, readActiveProviderBaseUrl } from './provider-proxy.js'
import { resolveCodexCli } from './codex-cli.js'

// codex 配置目录：优先 CODEX_HOME，否则 ~/.codex
export const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex')

const execFileAsync = promisify(execFile)

// Windows 下把可执行文件 + 参数解析成 spawn 真正要用的命令。
// npm 全局安装的 codex 是 codex.cmd/.bat 包装，遇到带空格路径时经 cmd 启动会被按空格拆开，
// 这里解析 shim 底层调用的 node 脚本，直接 spawn node.exe + 脚本，绕开 cmd 引号规则。
function resolveSpawnTarget(cliPath, args) {
  const isWinShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath)
  if (isWinShim) {
    const nodeTarget = resolveWindowsShim(cliPath)
    if (nodeTarget) {
      return { command: nodeTarget.node, args: [nodeTarget.script, ...args], shell: false }
    }
  }
  // 非 shim 或 shim 解析失败时，保留原逻辑：.cmd/.bat 经 shell 启动，其余直接 spawn
  return { command: cliPath, args, shell: isWinShim }
}

// 解析 npm 生成的 .cmd/.bat shim，取出它最终要执行的 node 脚本与 node 可执行文件。
// shim 形如：IF EXIST "%dp0%\node.exe" (...) & "%_prog%" "%dp0%\node_modules\<pkg>\bin\<file>.js" %*
function resolveWindowsShim(cliPath) {
  try {
    const content = readFileSync(cliPath, 'utf8')
    const rel = content.match(/node_modules[\\/][^"\s]+\.js/)
    if (!rel) return null
    const script = join(dirname(cliPath), rel[0])
    if (!existsSync(script)) return null
    const node = join(dirname(cliPath), 'node.exe')
    return { node: existsSync(node) ? node : 'node', script }
  } catch {
    return null
  }
}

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

// 当前 profile：auth.json 以软链（macOS/Linux）或以路径文本（Windows 原生）指向
// ~/.codex/auth/<name>.json，能解析出指向 auth 目录下的文件时取 <name>，否则返回 null

// Windows 上 codex CLI 的 profile 切换依赖符号链接，但普通 Windows 用户
// （未开开发者模式 / 非管理员）创建符号链接会 EPERM，终端 `cx -s` 同样会失败。
// 因此 Windows 上退而求其次：把目标 profile 的 JSON 凭据直接写入 auth.json
// （codex 按 JSON 读取 key，等价于软链效果），另存一个 sidecar 记录当前 profile 名，
// 供本 App 在 currentProfile() 里回显与按 profile 隔离会话偏好。
function activeProfileFile() {
  return join(codexHome(), '.active-profile')
}

// 读取 sidecar 里记录的当前 profile 名；不存在或名字不合法时返回 null
function readActiveProfileFromSidecar() {
  try {
    const raw = readFileSync(activeProfileFile(), 'utf8').trim()
    return raw && listProfiles().includes(raw) ? raw : null
  } catch {
    return null
  }
}

export function currentProfile() {
  // 1) 软链模式：auth.json 是符号链接，realpath 直接落到 auth/<name>.json
  try {
    const authDir = realpathSync(join(codexHome(), 'auth'))
    const target = realpathSync(join(codexHome(), 'auth.json'))
    if (dirname(target) === authDir && basename(target).endsWith('.json')) {
      return basename(target).replace(/\.json$/, '')
    }
  } catch {
    // auth.json 缺失或不是软链时，继续尝试路径文本 / sidecar 模式
  }
  // macOS/Linux 只有软链一种语义：软链不在就说明当前没有选中 profile（例如用户直接
  // 跑 codex login 把 auth.json 写成了普通 JSON），不能再用 sidecar 回显旧的 profile 名
  if (process.platform !== 'win32') return null
  // 2) Windows 原生路径文本模式：auth.json 内容是 auth/<name>.json 的绝对路径
  const fromPathText = currentProfileFromPathText()
  if (fromPathText) return fromPathText
  // 3) sidecar 记录：Windows 把凭据 JSON 写入 auth.json 后，靠它回显当前 profile 名
  return readActiveProfileFromSidecar()
}

// Windows 上 codex CLI 的原生 profile 机制：把当前 profile 的绝对路径以文本写入 auth.json
// （无权限创建符号链接也能工作）。这里读取该文本并校验它确实指向 auth/ 下的某个 profile。
function currentProfileFromPathText() {
  try {
    const authDir = realpathSync(join(codexHome(), 'auth'))
    const raw = readFileSync(join(codexHome(), 'auth.json'), 'utf8').trim()
    if (!raw) return null
    const target = realpathSync(raw)
    if (dirname(target) === authDir && basename(target).endsWith('.json')) {
      return basename(target).replace(/\.json$/, '')
    }
    return null
  } catch {
    return null
  }
}

// Windows 上把 auth.json 从「路径文本」（旧版不可读）自愈为「凭据 JSON」+ sidecar。
// 旧版曾把目标 profile 的绝对路径以文本写入 auth.json，而 codex 按 JSON 解析该文件会失败、
// 读不到任何 key，直接向上游返回 401。这里在启动时检测并迁移：若 auth.json 是指向
// auth/ 下某个 profile 的路径文本，就改写为凭据 JSON 并同步 sidecar，让 codex 真正读到 key。
function healWindowsAuthIfPathText() {
  if (process.platform !== 'win32') return
  const authJson = join(codexHome(), 'auth.json')
  // 已是软链指向 auth/<name>.json（正常语义，codex 能读）则不动
  try {
    const authDir = realpathSync(join(codexHome(), 'auth'))
    const target = realpathSync(authJson)
    if (dirname(target) === authDir && basename(target).endsWith('.json')) return
  } catch {
    // 非软链，继续走路径文本判断
  }
  const name = currentProfileFromPathText()
  if (!name) return // 不是路径文本模式，无需迁移
  const profilePath = join(codexHome(), 'auth', `${name}.json`)
  try {
    const content = readFileSync(profilePath, 'utf8')
    const tmp = join(codexHome(), `.auth.json.${process.pid}.${Date.now()}`)
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, authJson)
    const sidecar = activeProfileFile()
    const sidecarTmp = `${sidecar}.tmp-${process.pid}`
    writeFileSync(sidecarTmp, name, 'utf8')
    renameSync(sidecarTmp, sidecar)
  } catch {
    // 迁移失败则保持现状，不阻塞启动
  }
}

// 依据 profile 的 key 格式推断它属于哪个供应商，用于切换时同步 config.toml 的 model_provider。
// 只识别有把握的格式；识别不出时返回 null（保持现状，不强改配置）。
//   DeepSeek：sk- 后跟 32 位十六进制（共 35 位）
//   Ark/Volcengine：ark- 开头
function providerForProfile(name) {
  let key = ''
  try {
    const j = JSON.parse(readFileSync(join(codexHome(), 'auth', `${name}.json`), 'utf8'))
    key = String(j.OPENAI_API_KEY || j.api_key || '').trim()
  } catch {
    return null
  }
  if (/^sk-[0-9a-f]{32}$/i.test(key)) return 'deepseek'
  if (/^ark-/i.test(key)) return 'volcengine-coding-plan'
  return null
}

// 只改 config.toml 顶层的 model_provider 一行，其余内容（注释、model、各 provider 段）原样保留。
// 找不到该行或写入失败时不报错，不影响切换本身。
function syncModelProviderTo(providerId) {
  const file = join(codexHome(), 'config.toml')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return
  }
  const lineRe = /^(\s*)model_provider\s*=\s*"[^"]*"\s*(?=\r?\n|$)/m
  if (!lineRe.test(text)) return
  text = text.replace(lineRe, (m, indent) => `${indent}model_provider = "${providerId}"`)
  try {
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch {
    // 写入失败则忽略，保持原配置
  }
}

// 读取 profile 对应的独立 <name>.config.toml（Mac 上 cx-sync.py 用的就是这份），
// 提取切换该 profile 时应写回主配置的目标值：顶层 model / model_provider /
// model_reasoning_effort，以及对应 [model_providers.<id>] 段的 base_url。
// 个人版（qiye-old）与 企业版（qiye / qiye-Mr-Tian）的 base_url 不同
// （coding/v3 vs plan/v3），只有按 profile 各自读这份文件才能拿到正确的端点。
// 文件不存在时返回 null，由调用方退回按 key 格式推断的 providerForProfile 逻辑。
function readProfileTarget(name) {
  const file = join(codexHome(), `${name}.config.toml`)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const top = {}
  const topKey = (k) => {
    const m = text.match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]*)"`, 'm'))
    if (m) top[k] = m[1]
  }
  topKey('model')
  topKey('model_provider')
  topKey('model_reasoning_effort')
  if (!top.model_provider) return null
  // 取该 profile 所用 provider 段里的 base_url（存在才带回）
  const id = top.model_provider
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const secStart = text.search(new RegExp(`^\\[model_providers\\.${escaped}\\]\\s*$`, 'm'))
  if (secStart >= 0) {
    const rest = text.slice(secStart + 1)
    const nextSec = rest.search(/^\[[^\]]+\]\s*$/m)
    const sec = nextSec >= 0 ? rest.slice(0, nextSec) : rest
    const bm = sec.match(/^\s*base_url\s*=\s*"([^"]+)"/m)
    if (bm) top.baseUrl = bm[1]
  }
  return top
}

// 把 profile 的目标配置有选择地写回主 config.toml：只改顶层的 model /
// model_provider / model_reasoning_effort，以及对应 [model_providers.<id>] 段的 base_url，
// 其余内容（MCP、项目信任、tui、注释等）原样保留。找不到目标行或写入失败时不报错。
function syncProfileConfigToMain(target) {
  const file = join(codexHome(), 'config.toml')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return
  }
  // 顶层键值替换
  for (const k of ['model', 'model_provider', 'model_reasoning_effort']) {
    if (typeof target[k] !== 'string') continue
    const re = new RegExp(`^(\\s*)${k}\\s*=\\s*"[^"]*"`, 'm')
    if (!re.test(text)) continue
    text = text.replace(re, (m, indent) => `${indent}${k} = "${target[k]}"`)
  }
  // 供应商段内 base_url 替换
  if (target.baseUrl && target.model_provider) {
    const id = target.model_provider
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const headerRe = new RegExp(`^(\\[model_providers\\.${escaped}\\]\\s*$)`, 'm')
    const headerMatch = text.match(headerRe)
    if (headerMatch) {
      const start = text.indexOf(headerMatch[1]) + headerMatch[1].length
      const after = text.slice(start)
      const nextSec = after.search(/^\[[^\]]+\]\s*$/m)
      const secText = nextSec >= 0 ? after.slice(0, nextSec) : after
      const baseRe = /^(\s*)base_url\s*=\s*"[^"]*"/m
      if (baseRe.test(secText)) {
        const replaced = secText.replace(baseRe, (m2, indent) => `${indent}base_url = "${target.baseUrl}"`)
        text = text.slice(0, start) + replaced + text.slice(start + secText.length)
      }
    }
  }
  try {
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch {
    // 写入失败则忽略，保持原配置
  }
}

// 等价于终端执行 `cx -s <name>`：把 auth.json 指向目标账号，并同步顶层 config.toml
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
  const hasSyncScript = existsSync(syncScript)
  if (hasSyncScript) {
    // cx-sync.py 用 Path.home() 定位 ~/.codex；CODEX_HOME 指向自定义的 .codex 目录时同步修正 HOME
    const env = { ...process.env }
    if (basename(codexHome()) === '.codex') env.HOME = dirname(codexHome())
    await execFileAsync('python3', [syncScript, name], { env })
  }

  // 依据 profile 的独立 <name>.config.toml（等价 cx-sync.py 的结果）同步主配置：
  // 顶层 model / model_provider / model_reasoning_effort，以及对应供应商段的 base_url。
  // 企业版（plan/v3）与个人版（coding/v3）端点不同，必须按 profile 各自取这份配置。
  // 没有独立配置文件时，退回按 key 格式推断供应商（providerForProfile）。
  // 先同步配置再切 auth.json，避免文件监听在 auth.json 已变、config.toml 还没写完时提前重启。
  // 只在没有 cx-sync.py 时才用这套 JS 兜底：macOS 上 cx-sync.py 已是权威实现，
  // 再跑一遍可能把脚本刚写好的 model_provider 按 key 前缀误判改掉，也会把软链形式的
  // config.toml 覆盖成普通文件
  if (!hasSyncScript) {
    const profileTarget = readProfileTarget(name)
    if (profileTarget) {
      syncProfileConfigToMain(profileTarget)
    } else {
      const providerId = providerForProfile(name)
      if (providerId) syncModelProviderTo(providerId)
    }
  }

  const authJson = join(codexHome(), 'auth.json')
  const tempLink = join(codexHome(), `.auth.json.${process.pid}.${Date.now()}`)
  if (process.platform === 'win32') {
    // Windows 上创建符号链接会 EPERM（普通用户 / 未开开发者模式）。
    // 直接把目标 profile 的 JSON 凭据写入 auth.json：codex 按 JSON 读取 key，
    // 效果等价于软链指向 auth/<name>.json，先写临时文件再 rename 保证原子覆盖。
    writeFileSync(tempLink, readFileSync(target, 'utf8'), 'utf8')
  } else {
    // macOS/Linux 与终端 cx -s 一致：把 auth.json 软链切到目标账号
    symlinkSync(target, tempLink)
  }
  renameSync(tempLink, authJson)
  // 记录当前 profile 名，仅 Windows 需要：那边 auth.json 写的是凭据 JSON，没有软链可认，
  // 靠 sidecar 供 currentProfile 回显与前端按 profile 隔离；macOS/Linux 软链已能识别
  if (process.platform === 'win32') {
    const sidecar = activeProfileFile()
    const sidecarTmp = `${sidecar}.tmp-${process.pid}`
    writeFileSync(sidecarTmp, name, 'utf8')
    renameSync(sidecarTmp, sidecar)
  }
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

    // 启动前自愈：Windows 上把旧版「路径文本」auth.json 迁移为凭据 JSON，
    // 避免 codex 读不到 key 直接返回 401（详见 healWindowsAuthIfPathText 注释）
    healWindowsAuthIfPathText()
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
    // Windows 下 npm 全局安装的是 codex.cmd/.bat 包装。带空格的路径（如 "C:\Program Files\..."）
    // 经 shell 启动时会被 cmd 按空格拆开（'C:\Program' 不是内部或外部命令），而 node 的
    // spawn 又会把命令里内嵌的引号转义成 \"，导致手动加引号也失效。
    // 可靠做法：解析 shim 底层真正调用的 node 脚本，直接 spawn node.exe + 脚本，绕开 cmd 引号规则。
    const target = resolveSpawnTarget(cliPath, [...args, 'app-server', '--stdio'])
    const child = spawn(target.command, target.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: target.shell,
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
