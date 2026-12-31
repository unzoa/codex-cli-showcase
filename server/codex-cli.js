/**
 * Codex CLI 可执行文件路径解析与配置：
 * 不同机器上 codex 的安装位置不同（nvm / Homebrew / 手动安装 / Windows npm 全局），不能写死，
 * 也不能只依赖启动进程的 PATH（GUI 启动的 App 常拿不到 nvm 的 PATH）。
 * 生效优先级：环境变量 CODEX_CLI_PATH → 应用配置文件 → 自动探测 → 直接交给 PATH 解析的 'codex'。
 * 配置文件落在 ~/.codex/web-controller-config.json（与收藏、待办等本地状态同目录）。
 */
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'

const isWindows = process.platform === 'win32'

// 与 codex-bridge.js 的 codexHome 保持一致；不直接 import 以避免两个模块循环依赖
const storeDir = () => process.env.CODEX_HOME || join(homedir(), '.codex')
const configFile = () => join(storeDir(), 'web-controller-config.json')

// 把 ~ / ~/xxx 展开成当前用户主目录
function expandHome(input) {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return input
}

// Windows 下 node 的 spawn 只能直接启动 .exe/.cmd/.bat/.com；
// .ps1 和无扩展名的 sh 脚本（npm 生成的 unix 包装）都不能被直接 spawn。
// 若不按可执行扩展名过滤，自动探测或设置页会保存一个必然启动失败的路径。
const WINDOWS_EXEC_EXT = new Set(['.exe', '.cmd', '.bat', '.com'])

// 可执行文件校验：存在、是文件、非 Windows 下还要有执行权限
function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false
    if (isWindows && !WINDOWS_EXEC_EXT.has(extname(file).toLowerCase())) return false
    if (!isWindows) accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// 查找命令对应的真实路径：带路径分隔符的按文件路径校验，裸命令名按 PATH 逐目录查找
function findCodexCli(command) {
  const raw = String(command || '').trim()
  if (!raw) return null
  if (raw.includes('/') || raw.includes('\\') || raw.startsWith('~')) {
    const expanded = expandHome(raw)
    const abs = isAbsolute(expanded) ? expanded : resolve(expanded)
    return isExecutableFile(abs) ? abs : null
  }
  // Windows 下裸命令名可能是 codex / codex.cmd / codex.exe，逐个尝试
  const names =
    isWindows && !/\.[a-z0-9]+$/i.test(raw)
      ? [raw, 'codex.exe', 'codex.cmd', 'codex.bat']
      : [raw]
  for (const dir of String(process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

// 自动探测常见安装位置：PATH 优先命中后，再兜底 GUI 启动时拿不到的目录
function detectCodexCli() {
  const onPath = findCodexCli('codex')
  if (onPath) return onPath
  const home = homedir()
  const direct = isWindows
    ? [process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'codex.cmd') : '']
    : [
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        join(home, '.local', 'bin', 'codex'),
        join(home, '.volta', 'bin', 'codex'),
        join(home, '.bun', 'bin', 'codex'),
        join(home, '.npm-global', 'bin', 'codex'),
      ]
  for (const candidate of direct) {
    if (candidate && isExecutableFile(candidate)) return candidate
  }
  // nvm 安装的 node 全局 bin 带版本号，按版本号倒序取最新的一个
  try {
    const root = join(home, '.nvm', 'versions', 'node')
    const versions = readdirSync(root).sort((a, b) =>
      b.localeCompare(a, 'en', { numeric: true }),
    )
    for (const version of versions) {
      const candidate = join(root, version, isWindows ? 'codex.cmd' : 'bin/codex')
      if (isExecutableFile(candidate)) return candidate
    }
  } catch {
    // ~/.nvm 不存在时忽略
  }
  return null
}

// 读配置文件：不存在或损坏时返回空对象，不影响自动探测
function readConfigFile() {
  try {
    // Windows 下不少编辑器/脚本会用带 BOM 的 UTF-8 写 JSON，BOM 会让 JSON.parse 直接抛错，
    // 导致已保存的 codexCliPath 读不出来（静默回落到自动探测）。这里先剥掉开头的 BOM。
    const raw = JSON.parse(readFileSync(configFile(), 'utf8').replace(/^\uFEFF/, ''))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

// 用户在「设置」页显式保存的路径（未配置返回空字符串）
function readConfiguredPath() {
  const value = readConfigFile().codexCliPath
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 当前解析结果，供设置页展示和桥接器启动子进程共用。
 * @returns {{configured: string, envPath: string, resolved: string, source: 'env'|'config'|'detect'|'path', exists: boolean, configFile: string}}
 */
export function getCodexCliStatus() {
  const envPath = String(process.env.CODEX_CLI_PATH || '').trim()
  const configured = readConfiguredPath()
  let resolved = 'codex'
  let source = 'path'
  let exists = false

  if (envPath) {
    source = 'env'
    const found = findCodexCli(envPath)
    resolved = found || envPath
    exists = Boolean(found)
  } else if (configured) {
    source = 'config'
    const found = findCodexCli(configured)
    resolved = found || configured
    exists = Boolean(found)
  } else {
    const detected = detectCodexCli()
    if (detected) {
      source = 'detect'
      resolved = detected
      exists = true
    } else {
      // 探测不到时保留 'codex' 交给 spawn 按 PATH 解析（同时 exists 标记为 false 供前端提示）
      exists = Boolean(findCodexCli('codex'))
    }
  }

  return { configured, envPath, resolved, source, exists, configFile: configFile() }
}

// 实际传给 spawn 的可执行文件路径
export function resolveCodexCli() {
  return getCodexCliStatus().resolved
}

/**
 * 保存用户在设置页填写的路径。空字符串表示清除自定义路径、恢复自动探测。
 * 保存前校验可执行性，避免保存一个必然启动失败的路径。
 * @param {string} input
 */
export function writeCodexCliConfig(input) {
  const value = String(input ?? '').trim()
  if (/[\r\n\0]/.test(value)) throw new Error('路径中不能包含换行或空字符')
  const looksLikePath =
    value.includes('/') || value.includes('\\') || value.startsWith('~') || value.includes(':')
  let stored = ''
  if (value) {
    const found = findCodexCli(value)
    if (!found) {
      throw new Error(
        looksLikePath
          ? `找不到可执行的 Codex CLI 文件：${value}`
          : `PATH 中找不到命令「${value}」，请填写 codex 的完整路径`,
      )
    }
    // 填的是路径就存展开后的绝对路径；填的是裸命令名则原样保存，避免 nvm 升级版本后写死旧路径
    stored = looksLikePath ? found : value
  }

  const file = configFile()
  const next = readConfigFile()
  if (stored) next.codexCliPath = stored
  else delete next.codexCliPath
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(next, null, 2))
  renameSync(temp, file)
  return getCodexCliStatus()
}
