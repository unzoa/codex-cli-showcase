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

// 流式光标需要放在最后一个文本块内部：如果挂在块级 .markdown 容器上，
// 浏览器会为伪元素额外生成一个匿名行盒，光标显隐时整段高度会跳动。
const STREAM_CURSOR_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, pre'

function appendStreamCursor(html) {
  if (!html) return html
  const template = document.createElement('template')
  template.innerHTML = html
  const roots = [...template.content.children]
  for (let i = roots.length - 1; i >= 0; i--) {
    const root = roots[i]
    // 同时收集根节点和内部文本块，优先取文档顺序里最后一个：
    // blockquote > p、嵌套 li、td > p 都会落到最深处的文本块，而不是块级容器本身
    const candidates = [...root.querySelectorAll(STREAM_CURSOR_SELECTOR)]
    if (root.matches(STREAM_CURSOR_SELECTOR)) candidates.unshift(root)
    const target = candidates[candidates.length - 1]
    if (!target) continue
    // 代码块优先把光标放进 code 内，避免 pre 的块级排版把光标挤到下一行
    const holder = target.tagName === 'PRE' ? target.querySelector('code') || target : target
    const cursor = document.createElement('span')
    cursor.className = 'stream-cursor'
    cursor.setAttribute('aria-hidden', 'true')
    holder.appendChild(cursor)
    return template.innerHTML
  }
  // 纯图片、分割线等没有可承载文本的节点时不强行插入光标，避免额外撑高布局
  return html
}

export function renderMarkdown(raw, { highlight = true, streaming = false } = {}) {
  const previous = highlightEnabled
  highlightEnabled = highlight
  try {
    const html = DOMPurify.sanitize(marked.parse(raw ?? ''), {
      ADD_ATTR: ['target', 'rel', 'disabled', 'type'],
    })
    return streaming ? appendStreamCursor(html) : html
  } finally {
    highlightEnabled = previous
  }
}
