/**
 * 本地用量错误代理：
 * codex 遇到上游 429 时会静默重试，最后只报 "exceeded retry limit, last status: 429 Too Many Requests"，
 * 把服务商响应体（含是否超限、恢复时间）整个丢掉。这里在本机起一个透明转发代理，
 * 只做一件事：把非 2xx 的上游响应体/响应头留一份给前端展示，其余请求原样流式转发。
 */
import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 只保留报错响应体的前 64KB，避免异常大响应占内存
const ERROR_BODY_LIMIT = 64 * 1024

/**
 * 从 codex config.toml 中读取当前生效的 model_provider 及其 base_url。
 * 只做够用的文本解析（不引第三方 toml 库）：顶层 model_provider + 对应 [model_providers.<id>] 段。
 * @param {string} configDir codex 配置目录（CODEX_HOME 或 ~/.codex）
 * @returns {{ id: string, baseUrl: string } | null}
 */
export function readActiveProviderBaseUrl(configDir) {
  let text
  try {
    text = readFileSync(join(configDir, 'config.toml'), 'utf8')
  } catch {
    return null
  }
  const providerMatch = text.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)
  if (!providerMatch) return null
  const id = providerMatch[1]
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sectionStart = text.search(new RegExp(`^\\[model_providers\\.${escaped}\\]\\s*$`, 'm'))
  if (sectionStart < 0) return null
  const rest = text.slice(sectionStart + 1)
  const nextSection = rest.search(/^\[[^\]]+\]\s*$/m)
  const section = nextSection >= 0 ? rest.slice(0, nextSection) : rest
  const baseMatch = section.match(/^\s*base_url\s*=\s*"([^"]+)"/m)
  if (!baseMatch) return null
  return { id, baseUrl: baseMatch[1] }
}

export class ProviderUsageProxy {
  /** @param {string} targetBaseUrl 上游 base_url（如 https://ark.cn-beijing.volces.com/api/plan/v3） */
  constructor(targetBaseUrl) {
    this.targetBaseUrl = String(targetBaseUrl || '').replace(/\/+$/, '')
    this.lastError = null
    this.server = null
  }

  /** 在 127.0.0.1 随机端口启动代理，返回端口号 */
  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#forward(req, res))
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        this.server = server
        resolve(server.address().port)
      })
    })
  }

  /** 最近一次上游错误响应：{ status, headers, body, url, at }；没发生过则为 null */
  getLastError() {
    return this.lastError
  }

  close() {
    this.server?.close()
    this.server = null
  }

  #forward(req, res) {
    let target
    try {
      // 不能直接 new URL(req.url, base)：绝对路径会丢掉 base 里的 /api/plan/v3 前缀
      target = new URL(this.targetBaseUrl + req.url)
    } catch {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('provider proxy: invalid upstream url')
      return
    }

    const transport = target.protocol === 'https:' ? https : http
    const headers = { ...req.headers, host: target.host }
    // 去掉压缩协商，保证错误响应体是可直接读的明文 JSON
    delete headers['accept-encoding']

    const upstream = transport.request(target, { method: req.method, headers }, (up) => {
      const status = up.statusCode || 0
      if (status < 400) {
        res.writeHead(status, up.headers)
        up.pipe(res)
        return
      }
      // 错误响应：先缓存完整 body 留给前端解析，再原样回给 codex
      const chunks = []
      let size = 0
      up.on('data', (chunk) => {
        if (size >= ERROR_BODY_LIMIT) return
        chunks.push(chunk)
        size += chunk.length
      })
      up.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        this.lastError = { status, headers: up.headers, body, url: target.href, at: Date.now() }
        console.error(`[provider-proxy] 上游返回 ${status}: ${body.slice(0, 300)}`)
        res.writeHead(status, up.headers)
        res.end(body)
      })
      up.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
    })

    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('provider proxy: upstream error')
    })
    req.pipe(upstream)
  }
}
