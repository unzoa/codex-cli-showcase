/**
 * 顶部员工折叠面板的 React 孤岛。
 *
 * 玻璃效果已切换为「纯 CSS 毛玻璃」：由 .workflow-panel-card 的 backdrop-filter + 半透明底色实现
 * （不再挂载 Liquid Glass UI 的 GlassCard，避免其 DOM 快照重拍带来的掉帧）。
 * 原版 GlassCard 组件仍保留在 ./liquid-glass/，需要时可切回。
 *
 * 三栏内容仍由 src/main.js 拼好 HTML 后通过 setContent 传进来，这里负责用 .workflow-panel-card
 * 把它包起来，并在内容变化导致高度变化时播放橡皮糖弹力动画；点击事件仍由 main.js 在 #workflow-panel 上做事件委托。
 */

import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'

const WORKFLOW_JELLY_DURATION = 520 // 高度弹力动画总时长（毫秒），足够看出回弹又不拖慢操作
const WORKFLOW_JELLY_ANIMATION_ID = 'workflow-panel-jelly'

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

/**
 * 判断系统是否开启「减少动态效果」：开启时不播放高度弹力动画，直接落位。
 * @returns {boolean} 需要减少动态效果时为 true
 */
function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/**
 * 找到当前卡片上尚未结束的高度动画；没有时返回 undefined。
 * @param {HTMLElement} card 折叠卡片根节点
 * @returns {Animation | undefined} 当前高度动画
 */
function currentWorkflowJelly(card) {
  return card.getAnimations().find((animation) => animation.id === WORKFLOW_JELLY_ANIMATION_ID)
}

/**
 * 取消上一轮尚未结束的高度动画，避免快速连续更新时多个动画叠加争抢 height。
 * @param {HTMLElement} card 折叠卡片根节点
 */
function cancelWorkflowJelly(card) {
  const animation = currentWorkflowJelly(card)
  if (animation) animation.cancel()
}

/**
 * 在旧高度与新高度之间播放橡皮糖式回弹：高度先越过目标再回弹收敛，同时配一点横向挤压。
 * 使用原生 Web Animations API，不引入额外依赖；动画结束后恢复 height: auto，后续仍可随内容自适应。
 * @param {HTMLElement} card 折叠卡片根节点
 * @param {number} fromHeight 动画起始高度（px）
 * @param {number} toHeight 内容稳定后的目标高度（px）
 */
function playWorkflowJelly(card, fromHeight, toHeight) {
  // 回弹幅度随高度差变化并限制在 6–18px，避免小变化没弹性、大变化甩得太夸张
  const delta = toHeight - fromHeight
  const bounce = Math.min(18, Math.max(6, Math.abs(delta) * 0.08))
  const direction = delta >= 0 ? 1 : -1
  // 同一条关键帧轨迹里先越过目标，再反向回弹两次，形成橡皮糖收住的余震
  const keyframes = [
    { height: `${fromHeight}px`, transform: 'scaleX(0.985)', offset: 0, easing: 'cubic-bezier(0.22, 1.18, 0.36, 1)' },
    { height: `${toHeight + direction * bounce}px`, transform: 'scaleX(1.012)', offset: 0.56, easing: 'cubic-bezier(0.34, 0, 0.42, 1)' },
    { height: `${toHeight - direction * bounce * 0.34}px`, transform: 'scaleX(0.995)', offset: 0.78, easing: 'cubic-bezier(0.32, 0, 0.64, 1)' },
    { height: `${toHeight + direction * bounce * 0.12}px`, transform: 'scaleX(1.003)', offset: 0.91, easing: 'cubic-bezier(0.32, 0, 0.64, 1)' },
    { height: `${toHeight}px`, transform: 'scaleX(1)', offset: 1 },
  ]

  // 动画期间裁掉超出高度的内容，结束后解除裁切，避免影响毛玻璃投影与后续内容展示
  card.style.overflow = 'hidden'
  const animation = card.animate(keyframes, {
    duration: WORKFLOW_JELLY_DURATION,
    fill: 'both',
    id: WORKFLOW_JELLY_ANIMATION_ID,
  })
  animation.addEventListener(
    'finish',
    () => {
      // 只清理当前动画，防止旧动画的收尾回调误伤新一轮动画
      if (currentWorkflowJelly(card) === animation) {
        card.style.overflow = ''
        animation.cancel()
      }
    },
    { once: true },
  )
}

/** 面板三栏内容：在纯 CSS 毛玻璃卡片里渲染 main.js 传入的 HTML 字符串 */
function WorkflowGlassPanel({ store }) {
  const html = useSyncExternalStore(store.subscribe, store.get, store.get)
  const cardRef = useRef(null)
  const previousHeightRef = useRef(0)

  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return undefined

    // 上一轮动画还没结束时，先读取它此刻的视觉高度，快速连续更新才能从动画中途自然接续
    const runningAnimation = currentWorkflowJelly(card)
    const fromHeight = runningAnimation ? card.getBoundingClientRect().height : previousHeightRef.current

    // 停掉上一轮动画并解除裁切，测出本次内容在自然布局下的真实目标高度
    cancelWorkflowJelly(card)
    card.style.overflow = ''
    const isEmpty = !html || !card.querySelector('.workflow-panel-content')?.childElementCount
    const hidden = !card.getClientRects().length
    const nextHeight = isEmpty || hidden ? 0 : card.getBoundingClientRect().height

    // 内容为空或面板隐藏时直接归零；否则仅在高度确实变化时播放弹力动画
    if (nextHeight === 0) {
      previousHeightRef.current = 0
    } else if (!prefersReducedMotion() && Math.abs(nextHeight - fromHeight) >= 1) {
      playWorkflowJelly(card, fromHeight, nextHeight)
      previousHeightRef.current = nextHeight
    } else {
      previousHeightRef.current = nextHeight
    }
  }, [html])

  return (
    // 纯 CSS 毛玻璃卡片：底色 / 模糊 / 圆角 / 高光 / 投影都在 .workflow-panel-card 里
    <div className="workflow-panel-card" ref={cardRef}>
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
