/**
 * Git 状态跟踪器：
 * 解析每个项目 cwd 所属仓库的 .git 目录，读取 HEAD 得到当前分支，
 * 查询尚未提交的文件列表，并监听 .git 目录下 HEAD / index 的写入，
 * 分支切换或提交状态变化后立即通知订阅方。
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync, watch } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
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
// conflicts 为存在合并冲突的文件绝对路径数组，merging 表示 MERGE_HEAD 是否存在，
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
    const conflicts = []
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
        if (file) conflicts.push(resolve(repo.root, file))
      } else if (kind === '?') {
        file = token.slice(2)
      }
      if (!file) continue
      paths.push(resolve(repo.root, file))
    }
    return {
      root: repo.root,
      uncommitted: paths,
      conflicts,
      merging: existsSync(join(repo.gitDir, 'MERGE_HEAD')),
      ahead,
      behind,
    }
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

// 读取指定本地分支配置的 upstream：remote 为远端名，branch 为远端分支名（去掉 refs/heads/ 前缀）；
// 未配置 upstream 时返回 null
async function readUpstream(repo, branch) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        'for-each-ref',
        '--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)',
        `refs/heads/${branch}`,
      ],
      { cwd: repo.root, maxBuffer: 1024 * 1024 },
    )
    // for-each-ref 是前缀匹配，可能带出 refs/heads/<branch>/xxx，这里只取精确匹配当前分支的那一行
    const line = stdout
      .split('\n')
      .find((item) => item.startsWith(`refs/heads/${branch}\0`))
    if (!line) return null
    const [, remote, ref] = line.split('\0')
    if (!remote || !ref) return null
    return { remote, branch: ref.replace(/^refs\/heads\//, '') }
  } catch {
    return null
  }
}

// 读取 push.default 配置；未配置时返回 git 的默认值 simple
async function readPushDefault(repo) {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--get', 'push.default'], {
      cwd: repo.root,
      maxBuffer: 1024 * 1024,
    })
    return stdout.trim() || 'simple'
  } catch {
    return 'simple'
  }
}

// 对当前项目执行 git push；禁用交互式终端提示，避免本地服务在等待输入时卡住
export async function pushGit(cwd) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  const branch = readBranch(repo.gitDir)
  let args = ['push']
  // 默认 push.default=simple 时，本地分支名与 upstream 分支名不一致会被 git 拒绝（常见于分支改名后
  // upstream 仍指向旧名字）；此时按 git 的提示显式推送到 upstream 分支，避免 push 按钮直接报错
  if (branch) {
    const upstream = await readUpstream(repo, branch)
    if (upstream && upstream.branch !== branch && (await readPushDefault(repo)) === 'simple') {
      args = ['push', upstream.remote, `HEAD:${upstream.branch}`]
    }
  }
  try {
    await execFileAsync('git', args, {
      cwd: repo.root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  } catch (error) {
    throw new Error(describeGitError(error, 'git push 失败'))
  }
  return { branch: readBranch(repo.gitDir) }
}

// 通过 git ls-files -u 读取当前所有未合并（冲突）文件，返回去重后的绝对路径数组
async function listConflictPaths(repo) {
  const { stdout } = await execFileAsync('git', ['ls-files', '-u', '-z'], {
    cwd: repo.root,
    maxBuffer: 32 * 1024 * 1024,
  })
  const seen = new Set()
  const paths = []
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const file = record.slice(tab + 1)
    if (!file || seen.has(file)) continue
    seen.add(file)
    paths.push(resolve(repo.root, file))
  }
  return paths
}

// 读取冲突文件各 stage 的 oid；stage 1 为共同祖先、2 为当前分支、3 为合入分支
async function readConflictStages(repo, relPath) {
  // :(literal) 避免文件名里的 * ? 等字符被 git 当成 pathspec 通配符
  const pathspec = `:(literal)${relPath}`
  const { stdout } = await execFileAsync('git', ['ls-files', '-u', '-z', '--', pathspec], {
    cwd: repo.root,
    maxBuffer: 16 * 1024 * 1024,
  })
  const stages = {}
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const [, oid, stage] = record.slice(0, tab).split(' ')
    if (oid && stage) stages[Number(stage)] = { oid }
  }
  if (!stages[1] && !stages[2] && !stages[3]) throw new Error('该文件当前没有合并冲突')
  return stages
}

// 把外部传入的文件路径规范到仓库内，兼容绝对路径与相对仓库根目录的写法
function resolveRepoPath(repo, file) {
  const raw = typeof file === 'string' ? file.trim() : ''
  if (!raw) throw new Error('冲突文件路径不合法')
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(repo.root, raw)
  const relPath = relative(repo.root, absolute)
  if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) {
    throw new Error('冲突文件路径不合法')
  }
  return { absolute, relPath }
}

// 读取 git 对象内容；encoding: buffer 保留原始字节，供二进制检测与逐字节写回
async function readGitBlob(repo, oid) {
  const { stdout } = await execFileAsync('git', ['cat-file', 'blob', oid], {
    cwd: repo.root,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  })
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
}

// 应用冲突某一侧的版本：checkout --ours/--theirs 恢复文件内容，并暂存为已解决
async function applyConflictSide(repo, relPath, side) {
  const flag = side === 'ours' ? '--ours' : '--theirs'
  const pathspec = `:(literal)${relPath}`
  try {
    await execFileAsync('git', ['checkout', flag, '--', pathspec], { cwd: repo.root })
    await execFileAsync('git', ['add', '--', pathspec], { cwd: repo.root })
  } catch (error) {
    throw new Error(describeGitError(error, '应用冲突版本失败'))
  }
}

// 使用 git merge-file --union 把当前分支与合入分支的改动都保留下来（即「融合」）
async function unionMergeBlobs(repo, ours, base, theirs) {
  if (ours.equals(theirs)) return ours
  const dir = await mkdtemp(join(tmpdir(), 'codex-merge-'))
  try {
    const currentFile = join(dir, 'current')
    const baseFile = join(dir, 'base')
    const incomingFile = join(dir, 'incoming')
    await Promise.all([
      writeFile(currentFile, ours),
      writeFile(baseFile, base),
      writeFile(incomingFile, theirs),
    ])
    const { stdout } = await execFileAsync(
      'git',
      ['merge-file', '-p', '--union', currentFile, baseFile, incomingFile],
      { cwd: repo.root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    )
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
  } catch (error) {
    throw new Error(describeGitError(error, '融合冲突文件失败'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 把指定分支合并到当前分支；产生冲突时不抛错，返回冲突文件列表供前端逐个选择解决方式
export async function mergeGitBranch(cwd, branch) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  const name = typeof branch === 'string' ? branch.trim() : ''
  if (!name || name.startsWith('-')) throw new Error('分支名不合法')
  const { branches } = await listGitBranches(cwd)
  if (!branches.includes(name)) throw new Error(`本地分支不存在：${name}`)
  const current = readBranch(repo.gitDir)
  if (name === current) throw new Error('不能将当前分支合并到自身')
  if (existsSync(join(repo.gitDir, 'MERGE_HEAD'))) {
    throw new Error('当前已有未完成的合并，请先解决冲突或放弃合并')
  }
  try {
    await execFileAsync('git', ['merge', '--no-edit', name], {
      cwd: repo.root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { branch: current, incoming: name, conflicts: [], merging: false }
  } catch (error) {
    // 冲突时 git merge 以非零退出码结束，但仓库会进入 MERGE_HEAD 状态并留下未合并条目；
    // 工作区脏、无关历史等失败不会留下冲突，仍按普通错误抛给调用方
    const conflicts = await listConflictPaths(repo).catch(() => [])
    const merging = existsSync(join(repo.gitDir, 'MERGE_HEAD'))
    if (conflicts.length || merging) {
      return { branch: current, incoming: name, conflicts, merging }
    }
    throw new Error(describeGitError(error, 'git merge 失败'))
  }
}

// 解决单个冲突文件：ours 保留当前分支、theirs 采用合入分支、both 融合双方改动；
// 解决后会暂存该文件，并返回剩余冲突列表与合并是否仍在进行
export async function resolveGitConflict(cwd, file, strategy) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  if (!['ours', 'theirs', 'both'].includes(strategy)) {
    throw new Error(`不支持的冲突解决方式：${strategy}`)
  }
  const { absolute, relPath } = resolveRepoPath(repo, file)
  // 只允许处理当前确实处于冲突状态的文件，避免借助路径参数改写其他文件
  const activeConflicts = await listConflictPaths(repo)
  if (!activeConflicts.includes(absolute)) throw new Error('该文件当前没有合并冲突')
  const stages = await readConflictStages(repo, relPath)
  const hasOurs = Boolean(stages[2])
  const hasTheirs = Boolean(stages[3])
  const pathspec = `:(literal)${relPath}`

  if (strategy === 'ours' || strategy === 'theirs') {
    const hasSide = strategy === 'ours' ? hasOurs : hasTheirs
    if (!hasSide) {
      // 该侧在合并中删除了文件，保留删除结果
      try {
        await execFileAsync('git', ['rm', '-f', '--', pathspec], { cwd: repo.root })
      } catch (error) {
        throw new Error(describeGitError(error, '应用冲突版本失败'))
      }
    } else {
      await applyConflictSide(repo, relPath, strategy)
    }
  } else if (hasOurs && hasTheirs) {
    const [ours, base, theirs] = await Promise.all([
      readGitBlob(repo, stages[2].oid),
      stages[1] ? readGitBlob(repo, stages[1].oid) : Promise.resolve(Buffer.alloc(0)),
      readGitBlob(repo, stages[3].oid),
    ])
    if (ours.includes(0) || base.includes(0) || theirs.includes(0)) {
      throw new Error('二进制文件无法自动融合，请选择「使用当前」或「使用合入」')
    }
    const merged = await unionMergeBlobs(repo, ours, base, theirs)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, merged)
    await execFileAsync('git', ['add', '--', pathspec], { cwd: repo.root })
  } else if (hasOurs) {
    // 合入分支删除了文件、当前分支有修改：融合保留修改后的内容
    await applyConflictSide(repo, relPath, 'ours')
  } else {
    await applyConflictSide(repo, relPath, 'theirs')
  }

  return {
    conflicts: await listConflictPaths(repo),
    merging: existsSync(join(repo.gitDir, 'MERGE_HEAD')),
  }
}

// 所有冲突解决后提交合并结果；禁用交互式编辑器，避免服务端等待输入
export async function finishGitMerge(cwd) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  if (!existsSync(join(repo.gitDir, 'MERGE_HEAD'))) throw new Error('当前没有进行中的合并')
  const conflicts = await listConflictPaths(repo)
  if (conflicts.length) throw new Error(`仍有 ${conflicts.length} 个冲突文件未解决`)
  try {
    await execFileAsync('git', ['commit', '--no-edit'], {
      cwd: repo.root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    })
  } catch (error) {
    throw new Error(describeGitError(error, '完成合并失败'))
  }
  return { branch: readBranch(repo.gitDir) }
}

// 放弃当前合并，恢复到合并前的工作区与分支状态
export async function abortGitMerge(cwd) {
  const repo = findRepo(cwd)
  if (!repo) throw new Error('当前项目不是 git 仓库')
  if (!existsSync(join(repo.gitDir, 'MERGE_HEAD'))) throw new Error('当前没有进行中的合并')
  try {
    await execFileAsync('git', ['merge', '--abort'], {
      cwd: repo.root,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  } catch (error) {
    throw new Error(describeGitError(error, '放弃合并失败'))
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
    // cwd -> { branch, ahead, behind, uncommitted, conflicts, merging, root, gitDir, seq, watcher, timer, listeners }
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
      // undefined 表示尚未读取，null 表示非 git 仓库，数组表示存在冲突的文件绝对路径
      conflicts: undefined,
      // 当前是否处于 merge 未完成状态（.git/MERGE_HEAD 存在）
      merging: false,
      // 仓库根目录；非 git 仓库为 null
      root: null,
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
      entry.conflicts = null
      return entry
    }
    entry.gitDir = repo.gitDir
    entry.root = repo.root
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
      conflicts: status?.conflicts ?? null,
      merging: status?.merging ?? false,
      root: entry.root,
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
      sameFiles(next.uncommitted, entry.uncommitted) &&
      sameFiles(next.conflicts, entry.conflicts) &&
      next.merging === entry.merging
    ) {
      return
    }
    entry.branch = next.branch
    entry.ahead = next.ahead
    entry.behind = next.behind
    entry.uncommitted = next.uncommitted
    entry.conflicts = next.conflicts
    entry.merging = next.merging
    this.#emit(cwd, entry)
  }

  #emit(cwd, entry) {
    for (const fn of entry.listeners) {
      fn(cwd, {
        branch: entry.branch,
        ahead: entry.ahead,
        behind: entry.behind,
        uncommitted: entry.uncommitted,
        conflicts: entry.conflicts ?? null,
        merging: entry.merging,
        root: entry.root,
      })
    }
  }

  // 订阅项目 git 状态并返回最新快照 { branch, ahead, behind, uncommitted, conflicts, merging, root }；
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
          !sameFiles(next.uncommitted, entry.uncommitted) ||
          !sameFiles(next.conflicts, entry.conflicts) ||
          next.merging !== entry.merging
        entry.branch = next.branch
        entry.ahead = next.ahead
        entry.behind = next.behind
        entry.uncommitted = next.uncommitted
        entry.conflicts = next.conflicts
        entry.merging = next.merging
        if (changed) this.#emit(cwd, entry)
      }
    }
    return {
      branch: entry.branch,
      ahead: entry.ahead,
      behind: entry.behind,
      uncommitted: entry.uncommitted ?? null,
      conflicts: entry.conflicts ?? null,
      merging: entry.merging,
      root: entry.root,
    }
  }

  // 主动重读并广播：切换分支后立即推送新状态，不用等 .git 文件监听的防抖
  async refresh(cwd) {
    const entry = this.entries.get(cwd)
    if (!entry) return null
    if (!entry.gitDir) {
      return { branch: null, ahead: 0, behind: 0, uncommitted: null, conflicts: null, merging: false, root: null }
    }
    const next = await this.#read(cwd, entry)
    if (next) {
      entry.branch = next.branch
      entry.ahead = next.ahead
      entry.behind = next.behind
      entry.uncommitted = next.uncommitted
      entry.conflicts = next.conflicts
      entry.merging = next.merging
      this.#emit(cwd, entry)
    }
    return {
      branch: entry.branch,
      ahead: entry.ahead,
      behind: entry.behind,
      uncommitted: entry.uncommitted ?? null,
      conflicts: entry.conflicts ?? null,
      merging: entry.merging,
      root: entry.root,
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
      conflicts: entry.conflicts ?? null,
      merging: entry.merging,
      root: entry.root,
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
