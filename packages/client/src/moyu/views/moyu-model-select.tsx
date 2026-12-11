import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from './moyu-icons.js'
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { filterModelGroups } from '../choices.js'
import type { MoyuEffortChoice, MoyuModelRoute } from '../choices.js'
import { MoyuTooltip } from './moyu-tooltip.js'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

type Pane = 'root' | 'model' | 'effort'

export interface MoyuModelSelectProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled: boolean
  groups: ReadonlyArray<{ id: string; name: string; routes: readonly MoyuModelRoute[] }>
  current: MoyuModelRoute | null
  effectiveEffort: string | undefined
  effortChoices: readonly MoyuEffortChoice[]
  effortLabel: string | undefined
  onSelect: (selection: { provider: string; model: string; reasoningEffort?: string }) => void
}

function ChevronDownIcon(): ReactNode {
  return (
    <svg viewBox="1 1 14 14" aria-hidden="true">
      <path d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6" />
    </svg>
  )
}

function CloseFillIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="1 1 14 14" aria-hidden="true">
      <path d="M8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5ZM10.8536 5.85355L8.70711 8L10.8536 10.1464L10.1464 10.8536L8 8.70711L5.85355 10.8536L5.14645 10.1464L7.29289 8L5.14645 5.85355L5.85355 5.14645L8 7.29289L10.1464 5.14645L10.8536 5.85355Z" />
    </svg>
  )
}

function ModelChipIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 5.5H10.5V10.5H5.5Z" />
      <path d="M6.75 5.5V3.25M9.25 5.5V3.25M6.75 10.5V12.75M9.25 10.5V12.75M5.5 6.75H3.25M5.5 9.25H3.25M10.5 6.75H12.75M10.5 9.25H12.75" />
    </svg>
  )
}

export function MoyuModelSelect({
  open,
  onOpenChange,
  disabled,
  groups,
  current,
  effectiveEffort,
  effortChoices,
  effortLabel,
  onSelect,
}: MoyuModelSelectProps): ReactNode {
  const t = useCopy()
  const hasCurrent = current !== null
  const [pane, setPane] = useState<Pane>(hasCurrent ? 'root' : 'model')
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const paneFocusRef = useRef<'drill' | 'model' | 'effort' | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef<[HTMLButtonElement | null, HTMLButtonElement | null]>([null, null])
  const modelRefs = useRef<Array<HTMLButtonElement | null>>([])
  const id = useId()

  const totalRoutes = useMemo(() => groups.reduce((count, group) => count + group.routes.length, 0), [groups])
  const showSearch = totalRoutes > 4
  const filteredGroups = useMemo(() => filterModelGroups(groups, showSearch ? query : ''), [groups, query, showSearch])
  const visibleRoutes = useMemo(() => filteredGroups.flatMap((group) => group.routes), [filteredGroups])
  const currentVisibleIndex =
    current === null
      ? -1
      : visibleRoutes.findIndex((route) => route.provider === current.provider && route.model === current.model)
  const activeModelIndex =
    visibleRoutes.length === 0
      ? -1
      : Math.min(highlightedIndex ?? Math.max(0, currentVisibleIndex), visibleRoutes.length - 1)

  useEffect(() => {
    if (!open) {
      setPane(hasCurrent ? 'root' : 'model')
      setQuery('')
      setHighlightedIndex(null)
      return
    }
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && wrapRef.current?.contains(target) === true) return
      onOpenChange(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open, hasCurrent, onOpenChange])

  useEffect(() => {
    if (!open) return
    const intent = paneFocusRef.current
    paneFocusRef.current = null
    if (intent === null) return
    if (intent === 'drill') {
      if (pane === 'model' && showSearch) {
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]:not([disabled])',
      )
      const first = menuRef.current?.querySelector<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled])',
      )
      ;(checked ?? first)?.focus()
      return
    }
    const cell = cellRefs.current[intent === 'effort' ? 1 : 0]
    ;(cell !== null && !cell.disabled ? cell : triggerRef.current)?.focus()
  }, [open, pane, showSearch])

  useIsomorphicLayoutEffect(() => {
    if (!open || pane !== 'model' || activeModelIndex < 0) return
    const row = modelRefs.current[activeModelIndex]
    if (row !== null && row !== undefined && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' })
    }
  }, [open, pane, activeModelIndex, visibleRoutes])

  const placeholder = t('reader.moyu.launch.modelPlaceholder')
  const modelName = current?.name ?? placeholder
  const triggerTitle =
    current === null ? placeholder : effortLabel === undefined ? current.name : `${current.name} · ${effortLabel}`
  const triggerAria =
    current === null
      ? placeholder
      : effortLabel === undefined
        ? t('reader.moyu.launch.modelAria', { name: current.name })
        : t('reader.moyu.launch.modelAriaEffort', { name: current.name, effort: effortLabel })

  const openMenu = (): void => {
    setQuery('')
    setHighlightedIndex(null)
    if (current === null) {
      paneFocusRef.current = 'drill'
      setPane('model')
    } else {
      setPane('root')
    }
    onOpenChange(true)
  }

  const closeMenu = (restoreFocus = false): void => {
    onOpenChange(false)
    if (restoreFocus)
      queueMicrotask(() => {
        triggerRef.current?.focus()
      })
  }

  const drill = (next: Exclude<Pane, 'root'>): void => {
    setQuery('')
    setHighlightedIndex(null)
    paneFocusRef.current = 'drill'
    setPane(next)
  }

  const backToRoot = (from: Exclude<Pane, 'root'>): void => {
    setQuery('')
    setHighlightedIndex(null)
    paneFocusRef.current = from
    setPane('root')
  }

  const chooseModel = (route: MoyuModelRoute): void => {
    if (current?.provider === route.provider && current.model === route.model) {
      closeMenu(true)
      return
    }
    onSelect({
      provider: route.provider,
      model: route.model,
      ...(route.defaultEffort === undefined ? {} : { reasoningEffort: route.defaultEffort }),
    })
    closeMenu(true)
  }

  const chooseEffort = (effort: string | undefined): void => {
    if (current === null) return
    if (effectiveEffort === effort) {
      closeMenu(true)
      return
    }
    onSelect({
      provider: current.provider,
      model: current.model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
    closeMenu(true)
  }

  const moveRowFocus = (offset: number): void => {
    const rows = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled])',
      ) ?? [],
    )
    if (rows.length === 0) return
    const active = rows.findIndex((row) => row === document.activeElement)
    const next = active === -1 ? (offset > 0 ? 0 : rows.length - 1) : (active + offset + rows.length) % rows.length
    rows[next]?.focus()
  }

  const onWrapKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || !open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (pane !== 'root' && hasCurrent) backToRoot(pane)
      else closeMenu(true)
      return
    }
    if (pane === 'model' && showSearch && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (visibleRoutes.length > 0) {
        const direction = event.key === 'ArrowDown' ? 1 : -1
        const start = activeModelIndex < 0 ? 0 : activeModelIndex
        setHighlightedIndex((start + direction + visibleRoutes.length) % visibleRoutes.length)
        searchRef.current?.focus()
      }
      return
    }
    if (
      pane === 'model' &&
      showSearch &&
      event.target === searchRef.current &&
      (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))
    ) {
      const picked = activeModelIndex >= 0 ? visibleRoutes[activeModelIndex] : undefined
      if (event.key === 'Tab' && picked === undefined) return
      event.preventDefault()
      if (picked !== undefined) chooseModel(picked)
      return
    }
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (pane !== 'root' && hasCurrent) backToRoot(pane)
        else closeMenu(true)
        return
      }
      const focused = document.activeElement
      const rows = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled])',
        ) ?? [],
      )
      if (focused instanceof HTMLButtonElement && rows.includes(focused)) {
        event.preventDefault()
        focused.click()
        return
      }
      if (focused !== triggerRef.current) return
      event.preventDefault()
      if (pane === 'model' && showSearch) {
        setHighlightedIndex(null)
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]:not([disabled])',
      )
      ;(checked ?? rows[0])?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveRowFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onWrapBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (event.relatedTarget instanceof Node && wrapRef.current?.contains(event.relatedTarget) === true) return
    closeMenu(false)
  }

  let routeIndex = 0
  modelRefs.current = []

  return (
    <div
      ref={wrapRef}
      className="novel-moyu-model-wrap"
      onKeyDown={onWrapKeyDown}
      onBlur={onWrapBlur}
      onMouseDown={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('button') !== null &&
          event.target.closest('input') === null
        ) {
          event.preventDefault()
        }
      }}
    >
      <MoyuTooltip label={triggerAria} side="top">
        <button
          ref={triggerRef}
          type="button"
          className="novel-moyu-select novel-moyu-model-trigger"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? `${id}-menu` : undefined}
          aria-label={triggerAria}
          title={triggerTitle}
          disabled={disabled}
          onClick={() => {
            if (open) closeMenu(true)
            else openMenu()
          }}
        >
          <span className="novel-moyu-model-trigger-icon" aria-hidden="true">
            <ModelChipIcon />
          </span>
          <span className="novel-moyu-model-name">{modelName}</span>
          {effortLabel !== undefined && <span className="novel-moyu-model-effort">{effortLabel}</span>}
          <span className="novel-moyu-select-chevron" aria-hidden="true">
            <ChevronDownIcon />
          </span>
        </button>
      </MoyuTooltip>

      {open && (
        <div
          ref={menuRef}
          id={`${id}-menu`}
          className="novel-moyu-menu-surface novel-moyu-model-menu"
          role={pane === 'model' ? 'group' : 'menu'}
          aria-label={t('reader.moyu.launch.modelMenuAria')}
        >
          {pane === 'root' && (
            <>
              <button
                ref={(node) => {
                  cellRefs.current[0] = node
                }}
                type="button"
                role="menuitem"
                className="novel-moyu-menu-item novel-moyu-model-cell"
                onClick={() => drill('model')}
              >
                <span className="novel-moyu-model-cell-label">{t('reader.moyu.launch.modelPaneLabel')}</span>
                <span className="novel-moyu-model-cell-value">{modelName}</span>
                <span className="novel-moyu-model-cell-chevron" aria-hidden="true">
                  <ChevronRightIcon />
                </span>
              </button>
              {effortChoices.length > 0 && (
                <button
                  ref={(node) => {
                    cellRefs.current[1] = node
                  }}
                  type="button"
                  role="menuitem"
                  className="novel-moyu-menu-item novel-moyu-model-cell"
                  onClick={() => drill('effort')}
                >
                  <span className="novel-moyu-model-cell-label">{t('reader.moyu.launch.effortGroup')}</span>
                  <span className="novel-moyu-model-cell-value">{effortLabel}</span>
                  <span className="novel-moyu-model-cell-chevron" aria-hidden="true">
                    <ChevronRightIcon />
                  </span>
                </button>
              )}
            </>
          )}

          {pane === 'model' && (
            <>
              {hasCurrent && (
                <button
                  type="button"
                  className="novel-moyu-model-back"
                  aria-label={t('reader.moyu.launch.modelBack')}
                  onClick={() => backToRoot('model')}
                >
                  <ChevronLeftIcon />
                  <span>{t('reader.moyu.launch.modelPaneLabel')}</span>
                </button>
              )}
              {showSearch && (
                <div className="novel-moyu-model-search-row">
                  <input
                    ref={searchRef}
                    type="text"
                    role="searchbox"
                    className={`novel-moyu-model-search${query !== '' ? ' has-query' : ''}`}
                    aria-label={t('reader.moyu.launch.modelSearch')}
                    aria-controls={`${id}-models`}
                    aria-activedescendant={activeModelIndex < 0 ? undefined : `${id}-model-${activeModelIndex}`}
                    placeholder={t('reader.moyu.launch.modelSearch')}
                    value={query}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setQuery(event.target.value)
                      setHighlightedIndex(0)
                    }}
                  />
                  {query !== '' && (
                    <button
                      type="button"
                      className="novel-moyu-model-search-clear"
                      aria-label={t('reader.moyu.launch.modelSearchClear')}
                      onClick={() => {
                        setQuery('')
                        setHighlightedIndex(0)
                        searchRef.current?.focus()
                      }}
                    >
                      <CloseFillIcon />
                    </button>
                  )}
                </div>
              )}
              <div
                id={`${id}-models`}
                className="novel-moyu-model-list"
                role="menu"
                aria-label={t('reader.moyu.launch.modelPaneLabel')}
                hidden={filteredGroups.length === 0}
              >
                {filteredGroups.map((group) => (
                  <Fragment key={group.id}>
                    <div className="novel-moyu-menu-group">{group.name}</div>
                    {group.routes.map((route) => {
                      const index = routeIndex++
                      const checked = current?.provider === route.provider && current.model === route.model
                      const active = showSearch && index === activeModelIndex
                      return (
                        <button
                          key={`${route.provider}/${route.model}`}
                          ref={(node) => {
                            modelRefs.current[index] = node
                          }}
                          id={`${id}-model-${index}`}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          tabIndex={showSearch ? -1 : 0}
                          className={`novel-moyu-menu-item${checked ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
                          title={route.name}
                          onFocus={() => setHighlightedIndex(index)}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() => chooseModel(route)}
                        >
                          <span className="novel-moyu-menu-item-left">
                            <span>{route.name}</span>
                          </span>
                          {checked && <CheckIcon />}
                        </button>
                      )
                    })}
                  </Fragment>
                ))}
              </div>
              {filteredGroups.length === 0 && (
                <div className="novel-moyu-model-empty" role="status">
                  {totalRoutes === 0 ? t('reader.moyu.launch.modelEmpty') : t('reader.moyu.launch.modelSearchEmpty')}
                </div>
              )}
            </>
          )}

          {pane === 'effort' && (
            <>
              {hasCurrent && (
                <button
                  type="button"
                  className="novel-moyu-model-back"
                  aria-label={t('reader.moyu.launch.modelBack')}
                  onClick={() => backToRoot('effort')}
                >
                  <ChevronLeftIcon />
                  <span>{t('reader.moyu.launch.effortGroup')}</span>
                </button>
              )}
              <div className="novel-moyu-model-list">
                {effortChoices.length === 0 ? (
                  <div className="novel-moyu-model-empty" role="status">
                    {t('reader.moyu.launch.effortEmpty')}
                  </div>
                ) : (
                  effortChoices.map((choice) => {
                    const checked = effectiveEffort === choice.effort
                    return (
                      <button
                        key={choice.effort ?? 'provider-default'}
                        type="button"
                        role="menuitemradio"
                        aria-checked={checked}
                        className={`novel-moyu-menu-item${checked ? ' is-selected' : ''}`}
                        onClick={() => chooseEffort(choice.effort)}
                      >
                        <span className="novel-moyu-menu-item-left">
                          <span>{choice.label}</span>
                        </span>
                        {checked && <CheckIcon />}
                      </button>
                    )
                  })
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
