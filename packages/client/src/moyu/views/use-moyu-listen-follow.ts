import { useEffect } from 'react'
import type { RefObject } from 'react'
import { moyuComposerInsetOf, moyuFollowScrollTopOf } from '../geometry.js'
import type { ListenScope } from '../../tts/listen-scope.js'

/**
 * 摸鱼台的听书跟段：播放推进把舞台视口带到正在念的那一段。
 *
 * 章级的「自然推进 / 显式跳转」判据仍归 `follow-controller` 的 classification，这里只做段级的
 * 视口动作：段落离开安全带才滚、已在带内不动（不跟每个揭示 tick 抖）。读者滚走即让位——让位
 * 状态仍归 `follow-controller`，与「换章跟读」共用一枚；「定位到正在念的段」接回。程序写入
 * `scrollTop` 不经过滚轮 / 触摸 / 滚动键，所以自动跟随不会被自己误判成读者接管。
 */
export interface MoyuListenFollowInput {
  /** 对话流滚动区：跟段与接管判据的唯一载体。 */
  conversationRef: RefObject<HTMLDivElement | null>
  /** 本书的听书范围；`showing` 才装接管监听（不在听时滚对话流不改变跟随状态）。 */
  listen: ListenScope
  /** 揭示 tick：正在念的段可能还没揭示出来，等它进 DOM 再滚。 */
  revealed: number
  /** 跟段所有权：本书在听 ∧ 舞台就在播放章 ∧ 读者没让位。由舞台算一次，三处共用。 */
  owns: boolean
  /** 读者接管（让位 + 撤销在途落位）。 */
  takeOver: () => void
}

/** 正在念的段的 DOM 钩子：`MoyuBody` 按播放段号标的那一枚。 */
const LIVE_PARAGRAPH = '.novel-moyu-p.is-tts-live'

/** 滚动键 = 读者自己把视口带走。Space 不在内：舞台上它用于补完揭示，不是滚动。 */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'])

export function useMoyuListenFollow(input: MoyuListenFollowInput): void {
  const { conversationRef, listen, revealed, owns, takeOver } = input
  const showing = listen.showing

  // 读者接管：滚轮 / 触摸 / 滚动键落在对话流里才算（浮层、输入卡与坞里滚自己的列表不算）。
  // 判据与阅读器滚动模式同源，差别只在载体——舞台没有 `reader-binding` 的视口喂入。
  useEffect(() => {
    if (!showing) return
    const inside = (target: EventTarget | null): boolean => {
      const node = conversationRef.current
      return node !== null && target instanceof Node && node.contains(target)
    }
    const onWheel = (event: WheelEvent): void => {
      if (inside(event.target)) takeOver()
    }
    const onTouch = (event: TouchEvent): void => {
      if (inside(event.target)) takeOver()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (!SCROLL_KEYS.has(event.key)) return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
        if (target.closest('button, a[href], [role="button"], [role="link"]') !== null) return
      }
      if (inside(event.target)) takeOver()
    }
    document.addEventListener('wheel', onWheel, { capture: true, passive: true })
    document.addEventListener('touchstart', onTouch, { capture: true, passive: true })
    document.addEventListener('touchmove', onTouch, { capture: true, passive: true })
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('wheel', onWheel, { capture: true })
      document.removeEventListener('touchstart', onTouch, { capture: true })
      document.removeEventListener('touchmove', onTouch, { capture: true })
      document.removeEventListener('keydown', onKey)
    }
  }, [showing, conversationRef, takeOver])

  // 跟段：目标段离开安全带就居中，已在带内不动；`revealed` 也进依赖——流式揭示时段可能后到。
  useEffect(() => {
    if (!owns) return
    const node = conversationRef.current
    if (node === null || node.clientHeight <= 0 || node.scrollHeight <= 0) return
    const live = node.querySelector<HTMLElement>(LIVE_PARAGRAPH)
    if (live === null) return
    const rect = live.getBoundingClientRect()
    const top = rect.top - node.getBoundingClientRect().top
    const next = moyuFollowScrollTopOf({
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
      top,
      height: rect.height,
      bottomInset: moyuComposerInsetOf(node),
    })
    if (next === null || next === node.scrollTop) return
    node.scrollTop = next
  }, [owns, conversationRef, listen.chapterIndex, listen.paragraphIndex, revealed])
}
