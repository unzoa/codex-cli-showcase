/**
 * 套餐用量限制（429 / usageLimitExceeded）识别与中文提示：
 * codex 对多数服务商的 429 会静默重试，最后只剩 "exceeded retry limit, last status: 429 Too Many Requests"。
 * 这里把「是不是超出限制」判定出来，并从 codex 报错文案或本地代理捕获的上游响应体/响应头里
 * 解析恢复时间（resets_at / retry_after / "try again at ..." 等），组织成可读提示。
 */

const USAGE_LIMIT_PATTERNS = [
  /usage limit/i,
  /rate limit/i,
  /too many requests/i,
  /\b429\b/,
  /quota/i,
  /额度|次数用尽|次数已用尽|超出限制|超出配额|限流|请求过于频繁/,
]

/** 是否属于用量限制/限流类报错（不包含上下文超限） */
export function isUsageLimitError(message, errorInfo) {
  if (errorInfo === 'usageLimitExceeded') return true
  if (errorInfo && typeof errorInfo === 'object') {
    const status =
      errorInfo.responseTooManyFailedAttempts?.httpStatusCode ??
      errorInfo.usageLimitExceeded?.httpStatusCode ??
      errorInfo.httpStatusCode
    if (status === 429) return true
  }
  return USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(String(message || '')))
}

/** 把日期字符串（含 "Dec 29th, 2025 7:00 AM" 这类序数写法）解析为毫秒时间戳 */
function parseDateText(text) {
  if (!text) return null
  const cleaned = String(text)
    .replace(/(\d+)(st|nd|rd|th)\b/gi, '$1')
    .replace(/[。.]\s*$/, '')
    .trim()
  const ts = Date.parse(cleaned)
  return Number.isFinite(ts) ? ts : null
}

/** 相对时长文案（"1 hour 2 minutes" / "1 小时 23 分钟"）换算成毫秒 */
function parseRelativeText(text) {
  if (!text) return null
  const unitMs = [
    [/(\d+(?:\.\d+)?)\s*(?:days?|天)/i, 86_400_000],
    [/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|小时|时)/i, 3_600_000],
    [/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|分钟|分)/i, 60_000],
    [/(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|秒)/i, 1_000],
  ]
  let total = 0
  for (const [re, ms] of unitMs) {
    const m = String(text).match(re)
    if (m) total += Number(m[1]) * ms
  }
  return total > 0 ? total : null
}

/** 从报错文案里兜底提取恢复时间（codex 自带提示、服务商 message 等） */
export function extractResetAtFromText(text) {
  const raw = String(text || '')
  if (!raw) return null

  // 1) ISO 风格时间：2026-12-28T10:00:00Z / 2026-12-28 18:00:00 / 带 +08:00
  const iso = raw.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/)
  if (iso) {
    const ts = parseDateText(iso[0])
    if (ts) return ts
  }

  // 2) codex 英文提示：try again at Dec 29th, 2025 7:00 AM / resets at ...
  const en = raw.match(/(?:try again|resets?|available again|recover(?:s|ed)?)\s*(?:at|on|in)?\s*([A-Za-z0-9,:./\- ]{4,40})/i)
  if (en) {
    const candidate = en[1].trim()
    const ts = parseDateText(candidate)
    if (ts) return ts
    const rel = parseRelativeText(candidate)
    if (rel) return Date.now() + rel
    const secs = candidate.match(/^(\d+)\s*(?:seconds?|secs?|s)$/i)
    if (secs) return Date.now() + Number(secs[1]) * 1000
  }

  // 3) 中文提示：请于 18:00 后重试 / 1 小时 23 分钟后恢复
  const zh = raw.match(/(?:恢复|重置|重试|解封)[^0-9]{0,6}([0-9]{1,2}:\d{2}(?::\d{2})?)/)
  if (zh) {
    const today = new Date()
    const [h, m, s] = zh[1].split(':').map(Number)
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate(), h, m, s || 0)
    if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  const zhRel = raw.match(/((?:\d+\s*(?:天|小时|分钟|秒))+)\s*(?:后|之后)/)
  if (zhRel) {
    const rel = parseRelativeText(zhRel[1])
    if (rel) return Date.now() + rel
  }
  return null
}

/** 把扁平化的 JSON 键值对整理成错误信息对象 */
function flattenPairs(value, out = [], depth = 0) {
  if (depth > 6 || value == null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) flattenPairs(item, out, depth + 1)
    return out
  }
  for (const [key, val] of Object.entries(value)) {
    if (val != null && typeof val === 'object') flattenPairs(val, out, depth + 1)
    else out.push([key, val])
  }
  return out
}

const RESET_KEY_RE = /(reset|recover|retry|resume|availab|expire|until|refresh)/i
const LIMIT_KEY_RE = /(quota|limit|rate|exceed|throttl|额度|限制|超限|用尽|次数|限流)/i

/** 根据键名与取值形态，把数值/文本解析成恢复时间戳（毫秒） */
function parseResetValue(key, value) {
  if (value == null) return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value
    if (value > 1e8) return value * 1000
    // 小数字：按相对秒数处理（如 retry_after: 300、resets_in_seconds: 1800）
    if (value > 0) return Date.now() + value * 1000
    return null
  }
  const text = String(value).trim()
  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text)
    return num > 1e12 ? num : num * 1000
  }
  if (/^\d+$/.test(text)) {
    const num = Number(text)
    if (num > 0) return Date.now() + num * 1000
  }
  const parsedDate = parseDateText(text)
  if (parsedDate) return parsedDate
  if (/retry-after|seconds|minutes|hours|after|in/i.test(key) || /^\d/.test(text)) {
    const rel = parseRelativeText(text)
    if (rel) return Date.now() + rel
  }
  return null
}

/**
 * 解析本地代理捕获的上游错误响应。
 * @param {{ status?: number, headers?: Record<string,string>, body?: string } | null} providerError
 * @returns {{ isLimit: boolean, status: number|null, code: string, message: string, resetAt: number|null } | null}
 */
export function parseProviderError(providerError) {
  if (!providerError) return null
  const status = typeof providerError.status === 'number' ? providerError.status : null
  let data = null
  try {
    data = JSON.parse(providerError.body)
  } catch {
    // 上游可能返回纯文本错误
  }

  const pairs = data ? flattenPairs(data) : []
  if (!data && providerError.body) pairs.push(['message', String(providerError.body).slice(0, 500)])

  let message = ''
  let code = ''
  let type = ''
  let resetAt = null

  for (const [key, val] of pairs) {
    if (!message && /^message$/i.test(key)) message = String(val)
    if (!code && /^code$/i.test(key)) code = String(val)
    if (!type && /^type$/i.test(key)) type = String(val)
    if (!resetAt && RESET_KEY_RE.test(key)) resetAt = parseResetValue(key, val)
  }

  // 响应头兜底：retry-after / x-ratelimit-reset / anthropic-ratelimit-unified-*-reset 等
  const headers = providerError.headers || {}
  for (const [key, rawVal] of Object.entries(headers)) {
    if (resetAt) break
    if (!RESET_KEY_RE.test(key) && !/retry-after/i.test(key)) continue
    const val = Array.isArray(rawVal) ? rawVal[0] : rawVal
    // retry-after 可能是 HTTP 日期
    if (/^retry-after$/i.test(key) && /^\D/.test(String(val))) {
      const ts = parseDateText(val)
      if (ts) resetAt = ts
      continue
    }
    const ts = parseResetValue(key, val)
    if (ts) resetAt = ts
  }

  if (!resetAt && message) resetAt = extractResetAtFromText(message)

  const signature = `${code} ${type} ${message}`
  const isLimit = status === 429 || LIMIT_KEY_RE.test(signature)

  return { isLimit, status, code: code || type, message, resetAt }
}

/** 把时间戳格式化成「2026-12-28 18:00（约 1 小时 23 分钟后）」 */
export function formatResetTime(ms, now = Date.now()) {
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  const diff = ms - now
  if (diff <= 0) return `${stamp}（已到恢复时间）`
  const minutes = Math.max(1, Math.round(diff / 60_000))
  const relative =
    minutes < 60
      ? `${minutes} 分钟后`
      : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟后`.replace(' 0 分钟后', ' 后')
  return `${stamp}（约 ${relative}）`
}

/**
 * 组织用量限制的中文提示。
 * @param {string} message codex 原始报错文案
 * @param {unknown} errorInfo codexErrorInfo
 * @param {object|null} providerError 本地代理捕获的上游错误响应（取不到时传 null）
 */
export function formatUsageLimitText(message, errorInfo, providerError) {
  const raw = String(message || 'Codex 发生错误')
  const parsed = parseProviderError(providerError)
  const lines = []

  if (parsed) {
    const statusText = parsed.status ? `HTTP ${parsed.status}` : ''
    const codeText = parsed.code ? ` ${parsed.code}` : ''
    if (parsed.isLimit) {
      lines.push(`已达到用量限制 / 次数用尽（上游返回${statusText ? ` ${statusText}` : ''}${codeText}，不是程序故障）。`)
    } else {
      lines.push(`请求被上游拒绝（${statusText || '错误'}${codeText}，不是程序故障）。`)
    }
  } else {
    lines.push('已达到用量限制 / 次数用尽（不是程序故障）。')
  }

  // 优先用上游响应里的恢复时间，其次从 codex 自身文案（如 try again at ...）兜底
  const resetAt = parsed?.resetAt || extractResetAtFromText(raw)
  if (resetAt) {
    lines.push(`预计恢复时间：${formatResetTime(resetAt)}。`)
  } else if (parsed) {
    lines.push('恢复时间：服务商未返回具体时间，请稍后重试。')
  } else {
    lines.push('恢复时间：未能获取服务商返回的时间，请稍后重试。')
  }

  if (parsed?.message) lines.push(`服务商说明：${parsed.message}`)
  lines.push(`原始报错：${raw}`)
  return lines.join('\n')
}
