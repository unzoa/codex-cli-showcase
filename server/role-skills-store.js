/**
 * 人员 → skill 绑定覆盖存储：只保存用户改过的角色绑定，未覆盖的角色沿用 docs/roles.json 默认值。
 * 落到 ~/.codex/role-skills.json（原子写），不改源码里的 roles.json 以免前端打包缓存不一致。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

const storeFile = () => join(codexHome(), 'role-skills.json')
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i

// 读覆盖表：形如 { pm: [], dev: ['reuse-first'] }；文件不存在或损坏时返回空表
export function readRoleSkills() {
  try {
    const raw = JSON.parse(readFileSync(storeFile(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return normalizeOverrides(raw)
  } catch {
    return {}
  }
}

// 入参来自页面：只保留 roleId -> 合法 skillId 数组，去重并丢弃非法项
function normalizeOverrides(input) {
  const result = {}
  for (const [roleId, list] of Object.entries(input || {})) {
    if (!/^[a-z0-9_-]+$/i.test(roleId) || !Array.isArray(list)) continue
    const ids = []
    for (const id of list) {
      if (typeof id === 'string' && SKILL_NAME_RE.test(id) && !ids.includes(id)) ids.push(id)
    }
    result[roleId] = ids
  }
  return result
}

export function writeRoleSkills(overrides) {
  const normalized = normalizeOverrides(overrides)
  const file = storeFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(normalized, null, 2))
  renameSync(temp, file)
  return normalized
}
