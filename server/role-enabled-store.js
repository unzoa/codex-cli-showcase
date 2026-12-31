/**
 * 人员启用 / 禁用状态存储：只保存被禁用的角色 id，未出现的角色默认启用。
 * 落到 ~/.codex/role-enabled.json（原子写），不改源码里的 roles.json 以免前端打包缓存不一致。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

const storeFile = () => join(codexHome(), 'role-enabled.json')
const ROLE_ID_RE = /^[a-z0-9_-]+$/i

// 读禁用表：文件不存在或损坏时返回空数组（全部启用）
export function readDisabledRoles() {
  try {
    const raw = JSON.parse(readFileSync(storeFile(), 'utf8'))
    if (!Array.isArray(raw)) return []
    return normalizeDisabled(raw)
  } catch {
    return []
  }
}

// 入参来自页面：只保留合法且去重的角色 id，避免脏数据影响前端判断
function normalizeDisabled(input) {
  const ids = []
  for (const id of Array.isArray(input) ? input : []) {
    if (typeof id === 'string' && ROLE_ID_RE.test(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

export function writeDisabledRoles(disabled) {
  const normalized = normalizeDisabled(disabled)
  const file = storeFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(normalized, null, 2))
  renameSync(temp, file)
  return normalized
}
