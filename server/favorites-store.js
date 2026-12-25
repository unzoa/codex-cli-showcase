/**
 * 共享收藏存储：Chrome PWA 与原生 WKWebView 的 localStorage 互相隔离，
 * 通过本地 Vite 服务把收藏统一落到同一个状态文件，保证两个窗口看到同一份数据。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

const stateFile = () => join(codexHome(), 'web-controller-state.json')

function readState() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { favorites: {} }
    if (!raw.favorites || typeof raw.favorites !== 'object' || Array.isArray(raw.favorites)) {
      return { ...raw, favorites: {} }
    }
    return raw
  } catch {
    return { favorites: {} }
  }
}

// 返回 null 表示服务端从未保存过该 profile，前端据此把 Chrome 现有 localStorage 收藏迁移上来
export function readProfileFavorites(profile) {
  const favorites = readState().favorites
  const key = profile || ''
  if (!Object.prototype.hasOwnProperty.call(favorites, key)) return null
  const list = favorites[key]
  return Array.isArray(list) ? list.filter((thread) => thread?.id) : []
}

export function writeProfileFavorites(profile, list) {
  const file = stateFile()
  const state = readState()
  const key = profile || ''
  state.favorites[key] = Array.isArray(list) ? list.filter((thread) => thread?.id) : []
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(state, null, 2))
  renameSync(temp, file)
  return state.favorites[key]
}
