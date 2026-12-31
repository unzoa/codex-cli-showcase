/**
 * 本机 skill 注册表：扫描 Codex 配置目录下的 skills/ 每个 skill 目录的 SKILL.md，供【人员】页把任意本机 skill
 * （含用户自行下载的第三方 skill）绑定给角色。只做只读发现，不负责安装。
 */
import { readdirSync, readFileSync, watch } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

// skill 目录名白名单：与 skill-get 校验保持一致，防止路径穿越
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i

// 跟随 codexHome（优先 CODEX_HOME，否则 ~/.codex），与 codex app-server 读取 skill 的目录保持一致
const skillsRoot = () => join(codexHome(), 'skills')

// 解析 SKILL.md 头部 YAML frontmatter 的 name / description 两个字段（只需要这两个）
function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(raw || ''))
  if (!match) return {}
  const meta = {}
  const lines = match[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const pair = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!pair) continue
    const key = pair[1]
    let value = pair[2].trim()
    // YAML 块标量（description: > 或 |）：把后续缩进行拼成一段文本
    if (/^[>|][+-]?$/.test(value)) {
      const parts = []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        parts.push(lines[i + 1].trim())
        i++
      }
      value = parts.join(' ')
    } else if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    meta[key] = value
  }
  return meta
}

// 列出本机全部可用 skill：id 取目录名（与 roles.json 现有写法一致），附摘要与 SKILL.md 绝对路径
export function listSkills() {
  let dirs = []
  try {
    dirs = readdirSync(skillsRoot(), { withFileTypes: true })
  } catch {
    return []
  }
  const skills = []
  for (const entry of dirs) {
    if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue
    const path = join(skillsRoot(), entry.name, 'SKILL.md')
    let raw = ''
    try {
      raw = readFileSync(path, 'utf8')
    } catch {
      // 没有 SKILL.md 的目录不算 skill
      continue
    }
    const meta = parseFrontmatter(raw)
    skills.push({
      id: entry.name,
      name: meta.name || entry.name,
      description: meta.description || '',
      path,
    })
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id))
}

// 监听 ~/.codex/skills：新下载/删除 skill 目录或改写 SKILL.md 时回调最新列表，
// 前端据此实时刷新人员页选择器，不需要重启 dev server 或刷新页面
export function watchSkills(onChange) {
  const root = skillsRoot()
  const subWatchers = new Map()
  let rootWatcher = null
  let timer = null

  // 合并短时间内的多次文件事件，避免解压 skill 时触发一整串重扫与广播
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => onChange(listSkills()), 250)
  }

  // 给每个 skill 子目录挂监听：目录先建好、SKILL.md 后写入（解压 / git clone）时也能触发
  const syncSubWatchers = () => {
    let names = []
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && SKILL_NAME_RE.test(entry.name))
        .map((entry) => entry.name)
    } catch {
      return
    }
    for (const [name, watcher] of subWatchers) {
      if (!names.includes(name)) {
        watcher.close()
        subWatchers.delete(name)
      }
    }
    for (const name of names) {
      if (subWatchers.has(name)) continue
      try {
        subWatchers.set(
          name,
          watch(join(root, name), { persistent: false }, () => {
            syncSubWatchers()
            schedule()
          }),
        )
      } catch {
        // 目录刚被删除等瞬时错误忽略，下次事件会再次同步
      }
    }
  }

  const armRootWatcher = () => {
    if (rootWatcher) return true
    try {
      rootWatcher = watch(root, { persistent: false }, () => {
        syncSubWatchers()
        schedule()
      })
      rootWatcher.on('error', () => {
        rootWatcher = null
        armRootWatcher()
      })
      syncSubWatchers()
      return true
    } catch {
      // skills 根目录还不存在：返回 false，由父目录监听兜底
      return false
    }
  }

  // skills 根目录不存在时监听 ~/.codex，等它被创建后补挂根监听
  let parentWatcher = null
  if (!armRootWatcher()) {
    try {
      parentWatcher = watch(dirname(root), { persistent: false }, () => {
        if (armRootWatcher()) {
          parentWatcher?.close()
          parentWatcher = null
          schedule()
        }
      })
    } catch {
      // 连 ~/.codex 都不存在时放弃实时监听，前端仍可在打开选择器时重新拉取
    }
  }

  return () => {
    clearTimeout(timer)
    rootWatcher?.close()
    parentWatcher?.close()
    for (const watcher of subWatchers.values()) watcher.close()
    subWatchers.clear()
  }
}
