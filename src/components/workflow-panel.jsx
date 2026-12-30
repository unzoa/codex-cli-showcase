/**
 * 顶部员工折叠面板的 React 孤岛。
 *
 * 玻璃效果已切换为「纯 CSS 毛玻璃」：由 .workflow-panel-card 的 backdrop-filter + 半透明底色实现
 * （不再挂载 Liquid Glass UI 的 GlassCard，避免其 DOM 快照重拍带来的掉帧）。
 * 原版 GlassCard 组件仍保留在 ./liquid-glass/，需要时可切回。
 *
 * 三栏内容仍由 src/main.js 拼好 HTML 后通过 setContent 传进来，这里只负责用 .workflow-panel-card
 * 把它包起来；点击事件仍由 main.js 在 #workflow-panel 上做事件委托。
 */

import { useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'

// 极简外部 store：main.js（非 React）把面板 HTML 写进来，React 侧订阅重渲染
function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    get: () => state,
    set(next) {
      if (next === state) return
      state = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** 面板三栏内容：在纯 CSS 毛玻璃卡片里渲染 main.js 传入的 HTML 字符串 */
function WorkflowGlassPanel({ store }) {
  const html = useSyncExternalStore(store.subscribe, store.get, store.get)
  return (
    // 纯 CSS 毛玻璃卡片：底色 / 模糊 / 圆角 / 高光 / 投影都在 .workflow-panel-card 里
    <div className="workflow-panel-card">
      <div className="workflow-panel-content" id="workflow-panel-content" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  )
}

/**
 * 把 #workflow-panel 挂成 React 孤岛。
 * @param {HTMLElement} host #workflow-panel
 * @returns {{ setContent: (html: string) => void }} setContent 替换面板三栏内容的 HTML
 */
export function mountWorkflowPanel(host) {
  if (!host) return { setContent() {} }
  const store = createStore('')
  const root = createRoot(host)
  root.render(<WorkflowGlassPanel store={store} />)
  return {
    setContent(html) {
      store.set(String(html ?? ''))
    },
  }
}
