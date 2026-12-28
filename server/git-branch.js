/**
 * Git 状态跟踪器：
 * 解析每个项目 cwd 所属仓库的 .git 目录，读取 HEAD 得到当前分支，
 * 查询尚未提交的文件列表，并监听 .git 目录下 HEAD / index 的写入，
 * 分支切换或提交状态变化后立即通知订阅方。
 */
import { execFile } from 'node:child_process'
import { readFileSync, statSync, watch } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// .git 目录内与分支 / 提交状态相关的文件，其余文件变化不触发重新计算
const GIT_STATE_FILES = new Set([
  'HEAD',
  'index',
  'index.lock',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
])

// 从 cwd 向上查找仓库根目录与 .git 路径，兼容普通仓库与 worktree/submodule（.git 为文件）
function findRepo(cwd) {
  let dir = resolve(cwd)
  while (true) {
    const dotGit = join(dir, '.git')
    let stat = null
    try {
      stat = statSync(dotGit)
    } catch {
      // 当前目录没有 .git，继续向上找
    }
    if (stat?.isDirectory()) return { root: dir, gitDir: dotGit }
    if (stat?.isFile()) {
      try {
        const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)
        if (match) {
          const target = match[1].trim()
          return { root: dir, gitDir: isAbsolute(target) ? target : resolve(dir, target) }
        }
      } catch {
        // .git 文件不可读时视为非仓库
      }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// 读取 HEAD：分支返回分支名（如 feature/foo），游离 HEAD 返回短哈希
function readBranch(gitDir) {
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim()
      return ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : ref.replace(/^refs\//, '')
    }
    return head ? head.slice(0, 7) : null
  } catch {
    return null
  }
}

// 读取仓库状态：
// uncommitted 为尚未提交的文件（含暂存、工作区修改与未跟踪文件）绝对路径数组，
// behind 为落后 upstream 的提交数（待拉取），ahead 为领先 upstream 的提交数。
// 非 git 仓库或 git 不可用时返回 null，调用方据此回退为展示会话全部变更
export async function readGitStatus(cwd) {
  const repo = findRepo(cwd)
  if (!repo) return null
  try {
    // --no-optional-locks：禁止 status 回写 .git/index，否则会触发目录监听形成循环
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
      { cwd: repo.root, maxBuffer: 32 * 1024 * 1024 },
    )
    const paths = []
    let ahead = 0
    let behind = 0
    const tokens = stdout.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token) continue
      // 分支信息行：# branch.ab +A -B 表示领先 / 落后 upstream 的提交数
      if (token.startsWith('# branch.ab ')) {
        const match = token.match(/\+(\d+)\s+-(\d+)/)
        if (match) {
          ahead = Number(match[1]) || 0
          behind = Number(match[2]) || 0
        }
        continue
      }
      if (token.startsWith('# ')) continue
      // porcelain=v2 每条记录以类型开头：
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>（普通修改）
      // 2 同 1，末尾 <path> 后紧跟一个 NUL 分隔的原路径（重命名 / 复制）
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>（冲突）
      // ? <path>（未跟踪）
      const kind = token[0]
      let file = ''
      if (kind === '1' || kind === '2') {
        file = token.split(' ').slice(8).join(' ')
        // 重命名 / 复制条目后面紧跟原路径，跳过它，避免已不存在的旧路径继续命中历史变更
        if (kind === '2') i++
      } else if (kind === 'u') {
        file = token.split(' ').slice(10).join(' ')
      } else if (kind === '?') {
        file = token.slice(2)
      }
      if (!file) continue
      paths.push(resolve(repo.root, file))
    }
    return { uncommitted: paths, ahead, behind }
  } catch {
    return null
  }
}

// 列出当前仓库的本地分支与当前分支；非 git 仓库返回空列表
export async function listGitBranches(cwd) {
  const repo = findRepo(cwd)
  if (!repo || typeof cwd !== 'string' || !cwd) return { current: null, branches: [] }
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
      { cwd: repo.root, maxBuffer: 4 * 1024 * 1024 },
    )
    const branches = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return { current: readBranch(repo.gitDir), branches }
  } catch {
    return { current: readBranch(repo.gitDir), branches: [] }
  }
}

// 从 git 的 stderr / message 中提取一行可展示的错误，优先 fatal/error 行而非上下文（如 To ...）
function describeGitError(error, fallback) {
  const lines = String(error?.stderr || error?.message || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const detail = lines.find((line) => /^(?:fatal|error):\s*/i.test(line)) || lines[0] || ''
  return detail ? detail.replace(/^(?:fatal|error):\s*/i, '') : fallback
}

// 切换到指定本地分支；分支名先校验存在性，避免把任意参数当 ref / 路径传给 git
export async function checkoutGitBranch(cwd, branch) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  const name = typeof branch === 'string' ? branch.trim() : ''
  if (!name || name.startsWith('-')) throw new Error('分支名不合法')
  const { branches } = await listGitBranches(cwd)
  if (!branches.includes(name)) throw new Error(`本地分支不存在：${name}`)
  try {
    await execFileAsync('git', ['checkout', name], { cwd: repo.root, maxBuffer: 4 * 1024 * 1024 })
  } catch (error) {
    throw new Error(describeGitError(error, '切换分支失败'))
  }
  return { branch: readBranch(repo.gitDir) }
}

// 对当前项目执行 git push；禁用交互式终端提示，避免本地服务在等待输入时卡住
export async function pushGit(cwd) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  try {
    await execFileAsync('git', ['push'], {
      cwd: repo.root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  } catch (error) {
    throw new Error(describeGitError(error, 'git push 失败'))
  }
  return { branch: readBranch(repo.gitDir) }
}

// 比较两次未提交文件列表是否一致（忽略顺序）
function sameFiles(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((file) => set.has(file))
}

export class GitBranchTracker {
  constructor() {
    // cwd -> { branch, ahead, behind, uncommitted, gitDir, seq, watcher, timer, listeners }
    this.entries = new Map()
  }

  #createEntry(cwd) {
    const entry = {
      branch: null,
      // 待拉取提交数（落后 upstream 的数量），没有 upstream 时为 0
      behind: 0,
      // 待推送提交数（领先 upstream 的数量），没有 upstream 时为 0
      ahead: 0,
      // undefined 表示尚未读取，null 表示非 git 仓库，数组表示未提交文件的绝对路径
      uncommitted: undefined,
      gitDir: null,
      // 读取序号：并发刷新时只采纳最后一次发起的结果
      seq: 0,
      watcher: null,
      timer: null,
      listeners: new Set(),
    }
    this.entries.set(cwd, entry)
    const repo = findRepo(cwd)
    if (!repo) {
      entry.uncommitted = null
      return entry
    }
    entry.gitDir = repo.gitDir
    entry.branch = readBranch(repo.gitDir)
    try {
      // 监听 .git 目录而不是单个文件：git checkout / commit 通过 rename 替换 HEAD、index，
      // 直接监听文件会在替换后丢失后续事件
      entry.watcher = watch(repo.gitDir, { persistent: false }, (_event, filename) => {
        if (filename && !GIT_STATE_FILES.has(filename)) return
        clearTimeout(entry.timer)
        entry.timer = setTimeout(() => this.#refresh(cwd, entry), 120)
      })
      entry.watcher.on('error', () => {})
    } catch {
      // 目录不可监听时退化为订阅与主动刷新时的快照
    }
    return entry
  }

  // 读取最新分支与未提交文件；期间有更新的读取发起时丢弃过期结果
  async #read(cwd, entry) {
    const seq = ++entry.seq
    const branch = readBranch(entry.gitDir)
    const status = await readGitStatus(cwd)
    if (seq !== entry.seq) return null
    return {
      branch,
      ahead: status?.ahead ?? 0,
      behind: status?.behind ?? 0,
      uncommitted: status?.uncommitted ?? null,
    }
  }

  // 重新读取并在分支或未提交文件变化时通知订阅方
  async #refresh(cwd, entry) {
    const next = await this.#read(cwd, entry)
    if (!next) return
    if (
      next.branch === entry.branch &&
      next.ahead === entry.ahead &&
      next.behind === entry.behind &&
      sameFiles(next.uncommitted, entry.uncommitted)
    ) {
      return
    }
    entry.branch = next.branch
    entry.ahead = next.ahead
    entry.behind = next.behind
    entry.uncommitted = next.uncommitted
    this.#emit(cwd, entry)
  }

  #emit(cwd, entry) {
    for (const fn of entry.listeners) {
      fn(cwd, {
        branch: entry.branch,
        ahead: entry.ahead,
        behind: entry.behind,
        uncommitted: entry.uncommitted,
      })
    }
  }

  // 订阅项目 git 状态并返回最新快照 { branch, ahead, behind, uncommitted }；
  // 同一 cwd 多个订阅方共享一个文件监听，重复订阅会重新读取一次状态，用于前端主动刷新
  async subscribe(cwd, fn) {
    let entry = this.entries.get(cwd)
    if (!entry) entry = this.#createEntry(cwd)
    entry.listeners.add(fn)
    if (entry.gitDir) {
      const next = await this.#read(cwd, entry)
      if (next) {
        const changed =
          next.branch !== entry.branch ||
          next.ahead !== entry.ahead ||
          next.behind !== entry.behind ||
          !sameFiles(next.uncommitted, entry.uncommitted)
        entry.branch = next.branch
        entry.ahead = next.ahead
        entry.behind = next.behind
        entry.uncommitted = next.uncommitted
        if (changed) this.#emit(cwd, entry)
      }
    }
    return {
      branch: entry.branch,
      ahead: entry.ahead,
      behind: entry.behind,
      uncommitted: entry.uncommitted ?? null,
    }
  }

  // 主动重读并广播：切换分支后立即推送新状态，不用等 .git 文件监听的防抖
  async refresh(cwd) {
    const entry = this.entries.get(cwd)
    if (!entry) return null
    if (!entry.gitDir) {
      return { branch: null, ahead: 0, behind: 0, uncommitted: null }
    }
    const next = await this.#read(cwd, entry)
    if (next) {
      entry.branch = next.branch
      entry.ahead = next.ahead
      entry.behind = next.behind
      entry.uncommitted = next.uncommitted
      this.#emit(cwd, entry)
    }
    return {
      branch: entry.branch,
      ahead: entry.ahead,
      behind: entry.behind,
      uncommitted: entry.uncommitted ?? null,
    }
  }

  unsubscribe(cwd, fn) {
    const entry = this.entries.get(cwd)
    if (!entry) return
    entry.listeners.delete(fn)
    if (entry.listeners.size) return
    clearTimeout(entry.timer)
    entry.watcher?.close()
    this.entries.delete(cwd)
  }

  get(cwd) {
    const entry = this.entries.get(cwd)
    if (!entry) return null
    return {
      branch: entry.branch,
      ahead: entry.ahead,
      behind: entry.behind,
      uncommitted: entry.uncommitted ?? null,
    }
  }

  stop() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer)
      entry.watcher?.close()
    }
    this.entries.clear()
  }
}
