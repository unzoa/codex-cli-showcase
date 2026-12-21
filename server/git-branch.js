/**
 * Git 分支跟踪器：
 * 解析每个项目 cwd 所属仓库的 .git 目录，读取 HEAD 得到当前分支，
 * 并监听 .git 目录下 HEAD 的写入，分支切换后立即通知订阅方。
 */
import { readFileSync, statSync, watch } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

// 从 cwd 向上查找仓库根目录，兼容普通仓库与 worktree/submodule（.git 为文件）
function findGitDir(cwd) {
  let dir = resolve(cwd)
  while (true) {
    const dotGit = join(dir, '.git')
    let stat = null
    try {
      stat = statSync(dotGit)
    } catch {
      // 当前目录没有 .git，继续向上找
    }
    if (stat?.isDirectory()) return dotGit
    if (stat?.isFile()) {
      try {
        const match = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)
        if (match) {
          const target = match[1].trim()
          return isAbsolute(target) ? target : resolve(dir, target)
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

export class GitBranchTracker {
  constructor() {
    // cwd -> { branch, watcher, timer, listeners }
    this.entries = new Map()
  }

  #createEntry(cwd) {
    const entry = { branch: null, watcher: null, timer: null, listeners: new Set() }
    this.entries.set(cwd, entry)
    const gitDir = findGitDir(cwd)
    if (!gitDir) return entry
    entry.branch = readBranch(gitDir)
    try {
      // 监听 .git 目录而不是 HEAD 文件：git checkout 通过 rename 替换 HEAD，
      // 直接监听文件会在替换后丢失后续事件
      entry.watcher = watch(gitDir, { persistent: false }, (_event, filename) => {
        if (filename && filename !== 'HEAD') return
        clearTimeout(entry.timer)
        entry.timer = setTimeout(() => this.#refresh(cwd, gitDir, entry), 120)
      })
      entry.watcher.on('error', () => {})
    } catch {
      // 目录不可监听时退化为订阅时的快照
    }
    return entry
  }

  // HEAD 变化后重新读取分支，仅在分支名变化时通知订阅方
  #refresh(cwd, gitDir, entry) {
    const branch = readBranch(gitDir)
    if (branch === entry.branch) return
    entry.branch = branch
    for (const fn of entry.listeners) fn(cwd, branch)
  }

  // 订阅项目分支，返回当前快照；同一 cwd 多个订阅方共享一个文件监听
  subscribe(cwd, fn) {
    let entry = this.entries.get(cwd)
    if (!entry) entry = this.#createEntry(cwd)
    entry.listeners.add(fn)
    return entry.branch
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
    return this.entries.get(cwd)?.branch ?? null
  }

  stop() {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer)
      entry.watcher?.close()
    }
    this.entries.clear()
  }
}
