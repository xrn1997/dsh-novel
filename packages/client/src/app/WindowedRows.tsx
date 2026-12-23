import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useCopy } from '../copy/index.js'

interface RowWindow<T> {
  rows: readonly T[]
  active?: number
  rowHeight: number
  list?: boolean
  children: (row: T, index: number) => ReactNode
}

const BLOCK = 40

let sharedObserverInstance: IntersectionObserver | null = null
const blockCallbacks = new Map<Element, (entry: IntersectionObserverEntry) => void>()

function sharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null
  sharedObserverInstance ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) blockCallbacks.get(entry.target)?.(entry)
    },
    { rootMargin: '480px' },
  )
  return sharedObserverInstance
}

/** 全表共用一个观察器：4,000 章目录 100 个分段各建一个 IntersectionObserver 的开销毫无必要。 */
function observeBlock(el: Element, cb: (entry: IntersectionObserverEntry) => void): () => void {
  const observer = sharedObserver()
  if (observer === null) return () => undefined
  blockCallbacks.set(el, cb)
  observer.observe(el)
  return () => {
    blockCallbacks.delete(el)
    observer.unobserve(el)
    // 全部目标卸载后断开并释放模块级单例：避免空闲观察器常驻或跨用例复用旧 stub。
    if (blockCallbacks.size === 0 && sharedObserverInstance === observer) {
      observer.disconnect()
      sharedObserverInstance = null
    }
  }
}

/** 长列表分段挂载。首段、当前项和键盘焦点所在段常驻；移出可视区后用实测高度占位。
 *  高度只作首次估计，真实行仍由 CSS 布局。缺少观察器时提供可直接展开的按钮。 */
export function WindowedRows<T>(props: RowWindow<T>): ReactNode {
  const { rows, children } = props
  if (rows.length <= BLOCK * 2) return rows.map(children)
  const blocks: ReactNode[] = []
  for (let start = 0; start < rows.length; start += BLOCK) {
    blocks.push(<RowBlock key={start} {...props} start={start} />)
  }
  return blocks
}

function RowBlock<T>({
  rows,
  start,
  active = -1,
  rowHeight,
  list = false,
  children,
}: RowWindow<T> & { start: number }): ReactNode {
  const t = useCopy()
  const root = useRef<HTMLElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [focused, setFocused] = useState(false)
  const count = Math.min(BLOCK, rows.length - start)
  // 实测高度连同当时的行数一起记：行数变过的段不再用旧高度占位，免得滚动位置跳变。
  const height = useRef<{ count: number; px: number } | null>(null)
  const pinned = start === 0 || (active >= start && active < start + count)
  const shown = pinned || visible || focused
  const observe = typeof IntersectionObserver !== 'undefined'
  useEffect(() => {
    const el = root.current
    if (!el || !observe) return
    return observeBlock(el, (entry) => {
      if (!entry.isIntersecting && entry.boundingClientRect.height > 0)
        height.current = { count, px: entry.boundingClientRect.height }
      setVisible(entry.isIntersecting)
    })
  }, [observe, count])
  const Tag = list ? 'li' : 'div'
  const content = shown ? rows.slice(start, start + count).map((row, index) => children(row, start + index)) : null
  return (
    <Tag
      role="presentation"
      className="novel-row-block"
      ref={(node: HTMLElement | null) => {
        root.current = node
      }}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
      style={
        shown || !observe
          ? undefined
          : { height: (height.current?.count === count ? height.current.px : 0) || count * rowHeight }
      }
    >
      {shown ? (
        list ? (
          <ul role="presentation">{content}</ul>
        ) : (
          content
        )
      ) : (
        !observe && (
          <button type="button" className="novel-btn" onClick={() => setVisible(true)}>
            {t('common.expandRange', { start: start + 1, end: start + count })}
          </button>
        )
      )}
    </Tag>
  )
}
