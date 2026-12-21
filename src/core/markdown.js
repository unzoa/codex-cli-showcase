/**
 * Markdown 渲染封装：marked 解析 + highlight.js 高亮 + DOMPurify 清洗。
 * 对外只暴露 renderMarkdown(raw) -> 安全的 HTML 字符串。
 */
import { marked } from 'marked'
import hljs from 'highlight.js/lib/common'
import DOMPurify from 'dompurify'

// 大代码块高亮耗时随字符数线性增长，超过阈值时直接按纯文本展示，避免阻塞主线程
const MAX_HIGHLIGHT_CHARS = 20_000

// 流式渲染期间关闭高亮：每 100ms 重渲染一次时没必要重复执行语法分析，完成后再高亮一次
let highlightEnabled = true

// 转义 HTML 特殊字符，防止代码块内容被当成标签执行
function escapeHtml(str) {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    // 自定义代码块：加语言标签和复制按钮，复制内容取自 code 节点的 textContent
    code({ text, lang }) {
      const language = (lang || '').trim().split(/\s+/)[0]
      let highlighted
      try {
        // 不再回退 highlightAuto：它会逐个尝试所有内置语言，大代码块上非常慢
        highlighted = highlightEnabled && language && hljs.getLanguage(language) && text.length <= MAX_HIGHLIGHT_CHARS
          ? hljs.highlight(text, { language }).value
          : escapeHtml(text)
      } catch {
        highlighted = escapeHtml(text)
      }
      return `
        <div class="code-block">
          <div class="code-head">
            <span class="code-lang">${escapeHtml(language || 'text')}</span>
            <button class="btn-copy" type="button">复制</button>
          </div>
          <pre><code class="hljs">${highlighted}</code></pre>
        </div>`
    },
  },
})

// 清洗白名单：只放开渲染所需的标签与 class，链接强制新窗口打开
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  }
  if (node.tagName === 'INPUT') {
    node.setAttribute('disabled', '')
  }
})

export function renderMarkdown(raw, { highlight = true } = {}) {
  const previous = highlightEnabled
  highlightEnabled = highlight
  try {
    return DOMPurify.sanitize(marked.parse(raw ?? ''), {
      ADD_ATTR: ['target', 'rel', 'disabled', 'type'],
    })
  } finally {
    highlightEnabled = previous
  }
}
