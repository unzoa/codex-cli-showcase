/**
 * Doc 页数据源：扫描项目根目录 doc/ 下的离线 HTML 说明文档。
 * 只允许读取 doc/ 目录内的 *.html（禁止路径穿越），并支持用系统默认浏览器打开。
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** doc 目录的绝对路径：项目根目录下的 doc/（不是 docs/，docs/ 放 workflow.json 等数据） */
export const docDir = resolve(process.cwd(), 'doc')

/**
 * 把前端传来的文档名解析成 doc/ 目录内的绝对路径。
 * 只接受纯文件名（无路径分隔符）且必须以 .html 结尾，避免读取目录外文件。
 *
 * @param {string} name 文档文件名，如 workflow-step-cards-guide.html
 * @returns {string} 绝对路径
 */
export function resolveDocPath(name) {
  const raw = String(name || '').trim()
  if (!raw || raw !== basename(raw) || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/i.test(raw)) {
    throw new Error('非法的文档名')
  }
  const absPath = resolve(docDir, raw)
  if (!absPath.startsWith(docDir + sep)) throw new Error('非法的文档名')
  if (!existsSync(absPath)) throw new Error(`文档不存在：${raw}`)
  return absPath
}

/** 从 HTML 正文里取 <title>，取不到时回落到文件名 */
function readDocTitle(html, fallback) {
  const matched = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = matched ? matched[1].replace(/\s+/g, ' ').trim() : ''
  return title || fallback
}

/**
 * 列出 doc/ 下的全部 HTML 文档，按修改时间倒序（最新生成的排在最上面）。
 *
 * @returns {{ name: string, title: string, size: number, mtime: number }[]}
 */
export function listDocs() {
  if (!existsSync(docDir)) return []
  const rows = []
  for (const entry of readdirSync(docDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.html?$/i.test(entry.name)) continue
    const absPath = join(docDir, entry.name)
    try {
      const stat = statSync(absPath)
      const html = readFileSync(absPath, 'utf8')
      rows.push({
        name: entry.name,
        title: readDocTitle(html, entry.name),
        size: stat.size,
        mtime: stat.mtimeMs,
      })
    } catch {
      // 单个文件读取失败不影响其它文档
    }
  }
  return rows.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name))
}

/**
 * 读取单篇文档的 HTML 正文（Doc 页用 iframe srcdoc 本应用内预览）。
 *
 * @param {string} name 文档文件名
 * @returns {{ name: string, html: string }}
 */
export function readDoc(name) {
  const absPath = resolveDocPath(name)
  return { name: basename(absPath), html: readFileSync(absPath, 'utf8') }
}

/**
 * 用系统默认浏览器打开 doc/ 下的文档（离线 file:// 预览，不依赖 dev server 地址）。
 *
 * @param {string} name 文档文件名
 * @returns {Promise<{ ok: boolean, path: string }>}
 */
export async function openDocInSystemBrowser(name) {
  const absPath = resolveDocPath(name)
  if (process.platform === 'darwin') {
    await execFileAsync('open', [absPath])
  } else if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', absPath])
  } else {
    await execFileAsync('xdg-open', [absPath])
  }
  return { ok: true, path: absPath }
}
