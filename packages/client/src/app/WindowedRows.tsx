import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { useCopy } from '../copy/index.js'

interface RowWindow<T> {
  rows: readonly T[]
  active?: number
  rowHeight: number
  list?: boolean
  children: (row: T, index: number) => ReactNode
}

const MAX_ROWS = 40
const BLOCK_HEIGHT = 960
const BlockPins = createContext<Dispatch<SetStateAction<number>> | null>(null)

/** 编辑中、尚在保存或有待定位错误的行随段常驻。多行可分别释放，短列表无需登记。 */
export function useKeepRowMounted(keep: boolean): void {
  const setPins = useContext(BlockPins)
  useLayoutEffect(() => {
    if (!keep || !setPins) return
    setPins((n) => n + 1)
    return () => setPins((n) => n - 1)
  }, [keep, setPins])
}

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

/** 同一观察器按目标分派，最后一段卸载时释放。 */
function observeBlock(el: Element, cb: (entry: IntersectionObserverEntry) => void): () => void {
  const observer = sharedObserver()
  if (observer === null) return () => undefined
  blockCallbacks.set(el, cb)
  observer.observe(el)
  return () => {
    blockCallbacks.delete(el)
    observer.unobserve(el)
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
  // 高行（书源的操作区等）按一屏估算挂载量。无观察器时保留整批展开，减少手动点击。
  const size =
    typeof IntersectionObserver === 'undefined'
      ? MAX_ROWS
      : Math.max(1, Math.min(MAX_ROWS, Math.ceil(BLOCK_HEIGHT / props.rowHeight)))
  if (rows.length <= size * 2) return rows.map(children)
  const blocks: ReactNode[] = []
  for (let start = 0; start < rows.length; start += size) {
    blocks.push(<RowBlock key={start} {...props} start={start} count={Math.min(size, rows.length - start)} />)
  }
  return blocks
}

function RowBlock<T>({
  rows,
  start,
  count,
  active = -1,
  rowHeight,
  list = false,
  children,
}: RowWindow<T> & { start: number; count: number }): ReactNode {
  const t = useCopy()
  const root = useRef<HTMLElement | null>(null)
  const [visible, setVisible] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pins, setPins] = useState(0)
  // 实测高度连同当时的行数一起记：行数变过的段不再用旧高度占位，免得滚动位置跳变。
  const height = useRef<{ count: number; px: number } | null>(null)
  const pinned = start === 0 || (active >= start && active < start + count)
  const shown = pinned || visible || focused || pins > 0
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
        <BlockPins.Provider value={setPins}>
          {list ? <ul role="presentation">{content}</ul> : content}
        </BlockPins.Provider>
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
