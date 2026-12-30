/**
 * 共享状态存储（收藏 / Todo）：Chrome PWA 与原生 WKWebView 的 localStorage 互相隔离，
 * 通过本地 Vite 服务把收藏与 Todo 统一落到同一个状态文件，保证两个窗口看到同一份数据。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

const stateFile = () => join(codexHome(), 'web-controller-state.json')

function readState() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { favorites: {} }
    return raw
  } catch {
    return { favorites: {} }
  }
}

// Todo 条目校验：只保留带 id 的字符串文本，避免损坏数据写入前端
function isTodoItem(todo) {
  return Boolean(todo && typeof todo.id === 'string' && todo.id && typeof todo.text === 'string')
}

function normalizeTodos(list) {
  if (!Array.isArray(list)) return []
  return list.filter(isTodoItem).map((todo) => ({
    id: todo.id,
    text: todo.text.slice(0, 200),
    done: Boolean(todo.done),
    createdAt: Number(todo.createdAt) || Date.now(),
    updatedAt: Number(todo.updatedAt) || Number(todo.createdAt) || Date.now(),
  }))
}

// 原子写入：先写临时文件再 rename，避免写到一半被另一个窗口读到残缺 JSON
function writeState(state) {
  const file = stateFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(state, null, 2))
  renameSync(temp, file)
}

// 返回 null 表示服务端从未保存过该 profile，前端据此把 Chrome 现有 localStorage 收藏迁移上来
export function readProfileFavorites(profile) {
  const favorites = readState().favorites
  if (!favorites || typeof favorites !== 'object' || Array.isArray(favorites)) return null
  const key = profile || ''
  if (!Object.prototype.hasOwnProperty.call(favorites, key)) return null
  const list = favorites[key]
  return Array.isArray(list) ? list.filter((thread) => thread?.id) : []
}

export function writeProfileFavorites(profile, list) {
  const state = readState()
  if (!state.favorites || typeof state.favorites !== 'object' || Array.isArray(state.favorites)) {
    state.favorites = {}
  }
  const key = profile || ''
  state.favorites[key] = Array.isArray(list) ? list.filter((thread) => thread?.id) : []
  writeState(state)
  return state.favorites[key]
}

// Todo 列表不区分 profile；返回 null 表示服务端从未保存过，前端据此把本地缓存迁移上来
export function readTodos() {
  const state = readState()
  if (!Object.prototype.hasOwnProperty.call(state, 'todos')) return null
  return normalizeTodos(state.todos)
}

export function writeTodos(list) {
  const state = readState()
  state.todos = normalizeTodos(list)
  writeState(state)
  return state.todos
}
