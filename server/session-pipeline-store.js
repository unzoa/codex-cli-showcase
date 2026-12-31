/**
 * 会话级角色流水线存储：
 * 一个会话（threadId）对应一份流水线状态（cycle / auto / fastMode / currentRole / roles …），
 * 由本地 Vite 服务统一落到 ~/.codex/session-pipeline.json，
 * 让 Chrome PWA 与原生 WKWebView 看到同一份流程进度。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { codexHome } from './codex-bridge.js'

const stateFile = () => join(codexHome(), 'session-pipeline.json')

function readState() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    // 只接受 threadId -> pipeline 的对象映射，文件损坏或格式不符时当作空
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw
  } catch {
    return {}
  }
}

// 原子写入：先写临时文件再 rename，避免写到一半被另一个窗口读到残缺 JSON
function writeState(state) {
  const file = stateFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, JSON.stringify(state, null, 2))
  renameSync(temp, file)
}

/** 读取全部会话的流水线状态：{ [threadId]: pipeline } */
export function readSessionPipelines() {
  return readState()
}

/** 写入单个会话的流水线状态；pipeline 传 null 表示删除该会话的记录 */
export function writeSessionPipeline(threadId, pipeline) {
  if (typeof threadId !== 'string' || !threadId) return null
  const state = readState()
  if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline)) {
    delete state[threadId]
    writeState(state)
    return null
  }
  state[threadId] = pipeline
  writeState(state)
  return pipeline
}

/**
 * 写入单个任务（会话 + 轮次）的汇报 md：本轮所有角色的汇报合并成这一份文件，
 * 角色完成 / 项目经理指派后由前端整份重写，路径固定便于刷新后或跨窗口追溯。
 *
 * @param {string} threadId 会话 id
 * @param {number} cycle 需求轮次（从 1 开始）
 * @param {string} markdown 汇报 md 全文
 * @returns {{ path: string }|null} 实际落盘路径；参数非法时返回 null
 */
export function writeTaskReport(threadId, cycle, markdown) {
  if (typeof threadId !== 'string' || !threadId) return null
  // threadId 来自前端，先过滤掉路径分隔符等危险字符再拼文件名
  const safeThread = threadId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const safeCycle = Math.max(1, Number(cycle) || 1)
  const dir = join(codexHome(), 'task-reports')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${safeThread}-c${safeCycle}.md`)
  writeFileSync(file, String(markdown ?? ''))
  return { path: file }
}
