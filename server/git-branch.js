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

// 读取仓库尚未提交的文件（含暂存、工作区修改与未跟踪文件），返回绝对路径数组；
// 非 git 仓库或 git 不可用时返回 null，调用方据此回退为展示会话全部变更
export async function readUncommittedFiles(cwd) {
  const repo = findRepo(cwd)
  if (!repo) return null
  try {
    // --no-optional-locks：禁止 status 回写 .git/index，否则会触发目录监听形成循环
    const { stdout } = await execFileAsync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: repo.root, maxBuffer: 32 * 1024 * 1024 },
    )
    const paths = []
    const tokens = stdout.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token) continue
      const status = token.slice(0, 2)
      const file = token.slice(3)
      if (!file) continue
      paths.push(resolve(repo.root, file))
      // 重命名 / 复制条目后面紧跟原路径，跳过它，避免已不存在的旧路径继续命中历史变更
      if (status.includes('R') || status.includes('C')) i++
    }
    return paths
  } catch {
    return null
  }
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
    // cwd -> { branch, uncommitted, gitDir, seq, watcher, timer, listeners }
    this.entries = new Map()
  }

  #createEntry(cwd) {
    const entry = {
      branch: null,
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
    const uncommitted = await readUncommittedFiles(cwd)
    if (seq !== entry.seq) return null
    return { branch, uncommitted }
  }

  // 重新读取并在分支或未提交文件变化时通知订阅方
  async #refresh(cwd, entry) {
    const next = await this.#read(cwd, entry)
    if (!next) return
    if (next.branch === entry.branch && sameFiles(next.uncommitted, entry.uncommitted)) return
    entry.branch = next.branch
    entry.uncommitted = next.uncommitted
    this.#emit(cwd, entry)
  }

  #emit(cwd, entry) {
    for (const fn of entry.listeners) {
      fn(cwd, { branch: entry.branch, uncommitted: entry.uncommitted })
    }
  }

  // 订阅项目 git 状态并返回最新快照 { branch, uncommitted }；
  // 同一 cwd 多个订阅方共享一个文件监听，重复订阅会重新读取一次状态，用于前端主动刷新
  async subscribe(cwd, fn) {
    let entry = this.entries.get(cwd)
    if (!entry) entry = this.#createEntry(cwd)
    entry.listeners.add(fn)
    if (entry.gitDir) {
      const next = await this.#read(cwd, entry)
      if (next) {
        const changed = next.branch !== entry.branch || !sameFiles(next.uncommitted, entry.uncommitted)
        entry.branch = next.branch
        entry.uncommitted = next.uncommitted
        if (changed) this.#emit(cwd, entry)
      }
    }
    return { branch: entry.branch, uncommitted: entry.uncommitted ?? null }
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
    return { branch: entry.branch, uncommitted: entry.uncommitted ?? null }
  }

  stop() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer)
      entry.watcher?.close()
    }
    this.entries.clear()
  }
}
