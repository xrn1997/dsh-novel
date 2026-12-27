import { Icon } from '../../ui/icons.js'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'
import { useCopy } from '../../copy/index.js'
import { findScrollport } from '../../reader/scrollport.js'

/** 「⋯」菜单的固定项数（验证/重验、试跑、登录态…、权限…、删除）——**加减菜单项改这里**。
 *  空间预算按它推导，测试钉「渲染出的 menuitem 数 = 此数」。 */
export const MENU_ITEM_COUNT = 5

/** 行：「⋯」菜单向下展开所需的最小可用高度 = 项数 × 单项行高（40px）+ 盒体余量 40px。
 *  判据是「下方够不够」而非「是不是最后一行」。 */
const MENU_SPACE_MIN = MENU_ITEM_COUNT * 40 + 40

export function SourceRowMenu({
  source: s,
  probing,
  onVerify,
  onProbe,
  onToggleAuth,
  onTogglePermissions,
  onDelete,
}: {
  source: SourcePublic
  probing: boolean
  onVerify: () => void
  onProbe: (id: string) => void
  onToggleAuth: () => void
  onTogglePermissions: () => void
  onDelete: (s: SourcePublic, opener: HTMLElement | null) => void
}): ReactNode {
  const t = useCopy()
  const [menuOpen, setMenuOpen] = useState(false)
  /** 菜单开合方向：false = 向下（默认），true = 向上。 */
  const [menuUp, setMenuUp] = useState(false)
  // ⋯ 钮本体：作为删除模态的焦点归还对象——菜单项点完即卸载，触发件是这颗钮不是菜单项
  const menuRef = useRef<HTMLButtonElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  /** 开菜单前定一次方向：判据用**真正会裁它的滚动口**而不是视口（宿主面板比视口小），
   *  量不到触发件时不翻转——默认方向就是原行为。 */
  const toggleMenu = (): void => {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    const trigger = menuRef.current
    const port = findScrollport(trigger)
    const box = (port ?? document.documentElement).getBoundingClientRect()
    const rect = trigger?.getBoundingClientRect()
    if (rect !== undefined) {
      const below = box.bottom - rect.bottom
      const above = rect.top - box.top
      setMenuUp(below < MENU_SPACE_MIN && above > below)
    }
    setMenuOpen(true)
  }
  // 菜单开着时点页面任意处收起（行内菜单是浮层，不设「点两次才关」的谜题）
  useEffect(() => {
    if (!menuOpen) return
    popupRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    const close = (): void => setMenuOpen(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [menuOpen])

  return (
    <span
      role="cell"
      className="novel-actions"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setMenuOpen(false)
      }}
      onKeyDown={(e) => {
        if (!menuOpen || e.key !== 'Escape') return
        e.stopPropagation()
        setMenuOpen(false)
        menuRef.current?.focus({ preventScroll: true })
      }}
    >
      {/* 低配动作全收进「⋯」：验证/重验、试跑、登录态、删除。菜单项数固定（MENU_ITEM_COUNT）。 */}
      <button
        className="novel-btn sm"
        aria-label={t('sources.row.more', { name: s.name })}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        ref={menuRef}
        onClick={(e) => {
          e.stopPropagation()
          toggleMenu()
        }}
      >
        <Icon name="more" />
      </button>
      {menuOpen && (
        <div
          ref={popupRef}
          className={menuUp ? 'novel-menu up' : 'novel-menu'}
          role="menu"
          data-novel-menu-side={menuUp ? 'top' : 'bottom'}
          aria-label={s.name}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            e.preventDefault()
            const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
            const index = items.findIndex((item) => item === e.target)
            items.at((index + (e.key === 'ArrowDown' ? 1 : -1)) % items.length)?.focus()
          }}
        >
          <button
            role="menuitem"
            disabled={probing}
            onClick={() => {
              setMenuOpen(false)
              onVerify()
            }}
          >
            {s.status === 'unverified' ? t('sources.row.verify') : t('sources.row.reverify')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setMenuOpen(false)
              onProbe(s.id)
            }}
          >
            {t('sources.menu.trace')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setMenuOpen(false)
              onToggleAuth()
            }}
          >
            {t('sources.menu.auth')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setMenuOpen(false)
              onTogglePermissions()
            }}
          >
            {t('sources.menu.capabilities')}
          </button>
          <button
            role="menuitem"
            className="danger"
            onClick={() => {
              setMenuOpen(false)
              onDelete(s, menuRef.current)
            }}
          >
            {s.hasAuth ? t('sources.menu.deleteAuth') : t('sources.menu.delete')}
          </button>
        </div>
      )}
    </span>
  )
}
