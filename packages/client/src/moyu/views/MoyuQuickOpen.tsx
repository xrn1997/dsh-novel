import { Icon } from '../../ui/icons.js'
import { WindowedRows } from '../../app/WindowedRows.js'
/** 快速打开面板（原 `MoyuStage.tsx` 里的 `{quickOpen && (<div className="novel-moyu-quick">…)}` 子树）：
 *  输入过滤、↑↓ 选择、Enter 开预览、Esc / 点面板外收起。查询与选中状态随渲染树一起搬进本组件；
 *  舞台仍持有 `open`、坞盒（`anchor`）与名册（`entries`），并决定选中后开哪枚预览 tab。
 *  面板外点击放行 `addTabBtnRef` 命中的元素（坞的「＋」按钮不关面板）。 */
import type { ReactNode, RefObject } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useCopy } from '../../copy/index.js'
import { highlightName } from './moyu-parts.js'
import type { QuickEntry } from './types.js'

export interface MoyuQuickOpenProps {
  /** 条件挂载语义：`false` 时不渲染任何节点。 */
  open: boolean
  /** 面板实测盒（舞台算好；`null` = 不定位）。 */
  anchor: { left: number; top: number; width: number } | null
  /** 名册：README + 布景文件 + 全部章节（舞台按章目录算好）。 */
  entries: readonly QuickEntry[]
  /** 收起。`cause` 沿用原实现的还焦差异：Esc 还焦坞 tab，点面板外只收（焦点跟点击落点）。 */
  onClose: (cause?: 'escape' | 'outside') => void
  /** 选中一条（舞台负责开预览 tab、还焦点）。 */
  onPick: (entry: QuickEntry) => void
  /** 点这个元素不算「面板外」（原行为：坞的「+」按钮）。 */
  ignoreRef?: RefObject<HTMLElement | null>
}

export function MoyuQuickOpen(props: MoyuQuickOpenProps): ReactNode {
  const { open, anchor, entries, onClose, onPick, ignoreRef } = props
  const t = useCopy()
  const [quickQuery, setQuickQuery] = useState('')
  const [quickActive, setQuickActive] = useState(0)
  const quickPanelRef = useRef<HTMLDivElement | null>(null)
  const quickInputRef = useRef<HTMLInputElement | null>(null)
  const quickListRef = useRef<HTMLDivElement | null>(null)

  /** 按 `quickQuery` 过滤名册的 `keywords`（含章节名）；空查询返回全部。 */
  const quickMatches = useMemo(() => {
    const query = quickQuery.trim().toLowerCase()
    if (query === '') return entries
    return entries.filter((entry) => entry.keywords.toLowerCase().includes(query))
  }, [entries, quickQuery])
  const quickActiveSafe = Math.min(quickActive, Math.max(0, quickMatches.length - 1))

  /** 收起即复位查询与选中：原实现由「打开」菜单项复位（舞台的 `setQuickQuery('')` /
   *  `setQuickActive(0)`）；状态搬进组件后放在收起这一步，面板收起期间不渲染，重开看到的仍是空查询。 */
  useEffect(() => {
    if (open) return
    setQuickQuery('')
    setQuickActive(0)
  }, [open])

  useEffect(() => {
    if (!open) return
    quickInputRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (!open) return
    const node = quickListRef.current?.querySelector<HTMLElement>('[data-quick-active="true"]') ?? null
    if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [open, quickActiveSafe])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (quickPanelRef.current?.contains(target) === true) return
      if (ignoreRef?.current?.contains(target) === true) return
      onClose('outside')
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, ignoreRef, onClose])

  if (!open) return null

  const pick = (entry: QuickEntry): void => {
    onPick(entry)
    setQuickQuery('')
    setQuickActive(0)
  }

  return (
    <div
      ref={quickPanelRef}
      className="novel-moyu-quick"
      role="dialog"
      aria-label={t('reader.moyu.quickOpen.aria')}
      style={anchor ?? undefined}
    >
      <div className="novel-moyu-quick-head">
        <span className="novel-moyu-quick-icon">
          <Icon name="search" />
        </span>
        <input
          ref={quickInputRef}
          type="text"
          className="novel-moyu-quick-input"
          value={quickQuery}
          placeholder={t('reader.moyu.quickOpen.placeholder')}
          aria-label={t('reader.moyu.quickOpen.placeholder')}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setQuickQuery(event.target.value)
            setQuickActive(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setQuickActive((value) => (quickMatches.length === 0 ? 0 : Math.min(quickMatches.length - 1, value + 1)))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setQuickActive((value) => Math.max(0, value - 1))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              const entry = quickMatches[quickActiveSafe]
              if (entry !== undefined) pick(entry)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onClose('escape')
            }
          }}
        />
      </div>
      <div
        ref={quickListRef}
        className="novel-moyu-quick-list"
        role="listbox"
        aria-label={t('reader.moyu.quickOpen.aria')}
      >
        {quickMatches.length === 0 ? (
          <div className="novel-moyu-quick-empty">{t('reader.moyu.search.empty')}</div>
        ) : (
          <WindowedRows rows={quickMatches} active={quickActiveSafe} rowHeight={30}>
            {(entry, index) => (
              <button
                key={entry.key}
                type="button"
                role="option"
                aria-selected={index === quickActiveSafe}
                className={`novel-moyu-quick-row${index === quickActiveSafe ? ' is-active' : ''}`}
                data-quick-active={index === quickActiveSafe ? 'true' : undefined}
                onMouseEnter={() => setQuickActive(index)}
                onClick={() => pick(entry)}
              >
                <span className={`novel-moyu-quick-row-icon is-${entry.iconClass}`} aria-hidden="true">
                  {entry.icon}
                </span>
                <span className="novel-moyu-quick-row-name">{highlightName(entry.name, quickQuery)}</span>
                <span className="novel-moyu-quick-row-path">
                  {entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : ''}
                </span>
              </button>
            )}
          </WindowedRows>
        )}
      </div>
      <div className="novel-moyu-quick-foot">
        <span>{t('reader.moyu.quickOpen.hint')}</span>
        <span>{t('reader.moyu.quickOpen.count', { n: quickMatches.length })}</span>
      </div>
    </div>
  )
}
