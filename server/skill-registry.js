/**
 * 本机 skill 注册表：扫描 ~/.codex/skills 下每个 skill 目录的 SKILL.md，供【人员】页把任意本机 skill
 * （含用户自行下载的第三方 skill）绑定给角色。只做只读发现，不负责安装。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// skill 目录名白名单：与 skill-get 校验保持一致，防止路径穿越
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i

const skillsRoot = () => join(homedir(), '.codex', 'skills')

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
