import { Fragment, useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import type { InputTriggerCandidate, InputTriggerCrumb, MenuState } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import { useCopy } from '../../copy/index.js'
import { useStore } from '../../app/store.js'
import type { MoyuInputTriggerController, MoyuPopupController, MoyuSnapshotSource } from '../host.js'
import { popupNavOf, popupRows } from '../popup-nav.js'

export interface MoyuCommandMenuProps {
  open: boolean
  triggerRef?: RefObject<HTMLElement | null>
  controller: MoyuInputTriggerController | null
  popup: MoyuPopupController | null
  onClose: () => void
  onPickFiles: () => void
  onPopupSettled?: (command: string) => void
  novel: ReactNode
}

const CLOSED_MENU: MenuState = { open: false, hit: null, generation: 0, groups: [], highlight: null }
const CLOSED_POPUP: PopupState = {
  open: false,
  command: null,
  status: 'pending',
  options: [],
  search: '',
  searchLabels: null,
  active: 0,
  submitting: false,
  confirming: null,
  acknowledged: false,
  error: null,
}
const NO_HEADERS: ReadonlyMap<string, readonly InputTriggerCrumb[]> = new Map()
const ADD_SECTION_NAMES = new Set(['file', 'goal', 'plan', 'feedback'])

function useOptionalSnapshot<T>(source: MoyuSnapshotSource<T> | undefined, fallback: T): T {
  const subscribe = useCallback((listener: () => void) => source === undefined ? () => undefined : source.subscribe(listener), [source])
  const getSnapshot = useCallback(() => source === undefined ? fallback : source.getSnapshot(), [source, fallback])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function PaperclipIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M11.6 4.7L6.5 9.8C5.9 10.4 5 10.4 4.4 9.8C3.8 9.2 3.8 8.3 4.4 7.7L9.8 2.3C10.9 1.2 12.6 1.2 13.7 2.3C14.8 3.4 14.8 5.1 13.7 6.2L7.7 12.2C6 13.9 3.3 13.9 1.6 12.2C-0.1 10.5 -0.1 7.8 1.6 6.1L6.6 1.1" />
    </svg>
  )
}

function DocIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M9.5 1.75H4C3.31 1.75 2.75 2.31 2.75 3V13C2.75 13.69 3.31 14.25 4 14.25H12C12.69 14.25 13.25 13.69 13.25 13V5.5L9.5 1.75Z" />
      <path d="M9.5 1.75V5.5H13.25" />
    </svg>
  )
}

function FolderSmallIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.75 3.5C1.75 2.95 2.2 2.5 2.75 2.5H6L7.5 4H13.25C13.8 4 14.25 4.45 14.25 5V12.5C14.25 13.05 13.8 13.5 13.25 13.5H2.75C2.2 13.5 1.75 13.05 1.75 12.5V3.5Z" />
    </svg>
  )
}

function ChatBubbleIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.25H13C13.69 3.25 14.25 3.81 14.25 4.5V10.5C14.25 11.19 13.69 11.75 13 11.75H6.25L3.25 14V11.75H3C2.31 11.75 1.75 11.19 1.75 10.5V4.5C1.75 3.81 2.31 3.25 3 3.25Z" />
    </svg>
  )
}

function ChevronRightIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4" />
    </svg>
  )
}

function CheckIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" />
    </svg>
  )
}

function CandidateGlyph({ icon }: { icon: NonNullable<InputTriggerCandidate['icon']> }): ReactNode {
  if (icon === 'file') return <span className="novel-moyu-cmd-icon" aria-hidden="true"><DocIcon /></span>
  if (icon === 'folder') return <span className="novel-moyu-cmd-icon" aria-hidden="true"><FolderSmallIcon /></span>
  if (icon === 'session') return <span className="novel-moyu-cmd-icon" aria-hidden="true"><ChatBubbleIcon /></span>
  const Icon = icon
  return (
    <span className="novel-moyu-cmd-icon" aria-hidden="true">
      <Icon size={16} />
    </span>
  )
}

export function MoyuCommandMenu(props: MoyuCommandMenuProps): ReactNode {
  const { open, triggerRef, controller, popup, novel, onClose, onPickFiles } = props
  const t = useCopy()
  const menu = useOptionalSnapshot(controller?.menu, CLOSED_MENU)
  const headers = useOptionalSnapshot(controller?.headers, NO_HEADERS)
  const popupState = useOptionalSnapshot(popup?.state, CLOSED_POPUP)
  // 显示行、行序与高亮归本地（`ADR-0165`）：宿主搜索恒空，两边只交换 baseIndex。
  const popupNav = popupNavOf(popup)
  const popupNavState = useStore(popupNav.state)
  const popupRowsShown = popupRows(popupState.options, popupNavState.search)
  const popupActive = popupRowsShown.length === 0
    ? 0
    : Math.min(popupNavState.active, popupRowsShown.length - 1)
  const cmdSurfaceRef = useRef<HTMLDivElement | null>(null)
  const popupSurfaceRef = useRef<HTMLDivElement | null>(null)
  const popupSearchRef = useRef<HTMLInputElement | null>(null)

  const commandOpen = (open || (menu.open && menu.groups.length > 0)) && !popupState.open
  const popupOpen = popupState.open
  const launcherMode = open

  // 打开 / 切换命令时回到「无搜索词、第一行」；关闭后也复位，下次打开不继承上一轮。
  useEffect(() => {
    popupNav.reset()
  }, [popupNav, popupState.command, popupState.open])
  // 选项就绪后把高亮对到宿主当前值：初次 open 时宿主 `active` 还是 0，load 完成后才指向「当前值」那一行。
  useEffect(() => {
    popupNav.adoptHostActive()
  }, [popupNav, popupState.open, popupState.status, popupState.options])

  useEffect(() => {
    if (!commandOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node) {
        if (cmdSurfaceRef.current?.contains(target) === true) return
        if (triggerRef?.current?.contains(target) === true) return
        if (target instanceof Element && target.closest('.novel-moyu-input') !== null) return
      }
      controller?.dismiss()
      onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [commandOpen, controller, onClose, triggerRef])

  useEffect(() => {
    if (!popupOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node) {
        if (popupSurfaceRef.current?.contains(target) === true) return
        if (triggerRef?.current?.contains(target) === true) return
      }
      popup?.dismiss({ focusComposer: true })
      onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [popupOpen, popup, onClose, triggerRef])

  useEffect(() => {
    if (!popupOpen || popupState.confirming !== null) return
    if (popupState.searchLabels !== null) popupSearchRef.current?.focus()
    else popupSurfaceRef.current?.focus()
  }, [popupOpen, popupState.confirming, popupState.searchLabels])

  const settlePopup = async (settle: () => Promise<void>): Promise<void> => {
    // 宿主 settle 成功会写回 CLOSED（`command` 也清空）：命令必须在收口前取。
    const command = popup?.state.getSnapshot().command ?? null
    await settle()
    const state = popup?.state.getSnapshot()
    if (state?.open === false && command !== null) props.onPopupSettled?.(command)
  }

  const onCommandKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (controller === null) return
    if (event.key === 'ArrowDown') controller.arbitrate('down', false)
    else if (event.key === 'ArrowUp') controller.arbitrate('up', false)
    else if (event.key === 'Enter') controller.arbitrate('enter', false)
    else if (event.key === 'Tab') controller.arbitrate(event.shiftKey ? 'tabBack' : 'tab', false)
    else if (event.key === 'Escape') {
      controller.dismiss()
      onClose()
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  const onPopupKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (popup === null) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (popupState.confirming !== null) popup.cancelConfirmation()
      else {
        popup.dismiss({ focusComposer: true })
        onClose()
      }
      return
    }
    if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      if (popupState.confirming !== null) popup.cancelConfirmation()
      else {
        popup.dismiss({ focusComposer: true })
        onClose()
      }
      return
    }
    if (popupState.confirming !== null) return
    if (event.key === 'ArrowDown') popupNav.move(1)
    else if (event.key === 'ArrowUp') popupNav.move(-1)
    else if (event.key === 'Enter' || event.key === 'Tab') void settlePopup(() => popupNav.pick())
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const hasHostFile = menu.groups.some((group) => group.items.some((item) => item.name === 'file'))
  const addSectionHeading = (() => {
    for (const group of menu.groups) {
      for (const item of group.items) {
        if (item.section !== undefined && ADD_SECTION_NAMES.has(item.name)) return item.section
      }
    }
    return t('reader.moyu.addmenu.sectionAdd')
  })()
  const injectFileRow = launcherMode && !hasHostFile
  let lastRenderedSection: string | undefined = injectFileRow ? addSectionHeading : undefined

  const renderCandidate = (groupSource: string, candidate: InputTriggerCandidate, index: number): ReactNode => {
    const title = candidate.label ?? candidate.name
    const showAlias = candidate.label !== undefined && candidate.label.toLowerCase() !== candidate.name.toLowerCase()
    const highlighted = menu.highlight?.source === groupSource && menu.highlight.index === index
    const sectionTitle = candidate.section
      ?? (launcherMode && groupSource === 'command' && candidate.name !== 'file' ? t('reader.moyu.addmenu.sectionCommands') : undefined)
    const showSectionHeader = sectionTitle !== undefined && sectionTitle !== lastRenderedSection
    if (sectionTitle !== undefined) lastRenderedSection = sectionTitle

    const pickButton = (
      <button
        type="button"
        role="menuitem"
        className={`novel-moyu-menu-item novel-moyu-cmd-row${highlighted && candidate.drill !== true ? ' is-active' : ''}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          controller?.pick(groupSource, index)
          if (open) onClose()
        }}
        onMouseEnter={() => controller?.hover(groupSource, index)}
      >
        <span className="novel-moyu-menu-item-left">
          {candidate.icon === undefined ? null : <CandidateGlyph icon={candidate.icon} />}
          <span className="novel-moyu-cmd-title">{title}</span>
          {showAlias && <span className="novel-moyu-cmd-alias">{candidate.name}</span>}
        </span>
        {candidate.description === undefined ? null : <span className="novel-moyu-cmd-desc">{candidate.description}</span>}
      </button>
    )

    return (
      <Fragment key={`${groupSource}-${candidate.name}-${index}`}>
        {showSectionHeader && <div className="novel-moyu-cmd-section-title">{sectionTitle}</div>}
        {candidate.drill === true ? (
          <div className={`novel-moyu-cmd-row-wrap${highlighted ? ' is-active' : ''}`}>
            {pickButton}
            <button
              type="button"
              className="novel-moyu-cmd-drill"
              tabIndex={-1}
              aria-label={t('reader.moyu.command.drillHint')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => controller?.pick(groupSource, index, 'drill')}
            >
              <span className="novel-moyu-cmd-tab-hint">{t('reader.moyu.command.drillHint')}</span>
              <ChevronRightIcon />
            </button>
          </div>
        ) : pickButton}
      </Fragment>
    )
  }

  return (
    <>
      {commandOpen && (
        <div
          ref={cmdSurfaceRef}
          className="novel-moyu-cmd-surface"
          role="menu"
          aria-label={t('reader.moyu.addmenu.aria')}
          onKeyDown={onCommandKeyDown}
        >
          {injectFileRow && (
            <div className="novel-moyu-menu-section">
              <div className="novel-moyu-cmd-section-title">{addSectionHeading}</div>
              <button
                type="button"
                role="menuitem"
                className="novel-moyu-menu-item novel-moyu-cmd-row"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  controller?.dismiss()
                  onClose()
                  onPickFiles()
                }}
              >
                <span className="novel-moyu-menu-item-left">
                  <span className="novel-moyu-cmd-icon" aria-hidden="true"><PaperclipIcon /></span>
                  <span className="novel-moyu-cmd-title">{t('reader.moyu.addmenu.file')}</span>
                </span>
              </button>
            </div>
          )}

          {menu.groups.map((group) => {
            const groupHeaders = headers.get(group.source) ?? []
            const showEmpty = group.status === 'ready'
              && group.items.length === 0
              && !(injectFileRow && group.source === 'command')
            return (
              <div key={group.source} className="novel-moyu-menu-section">
                {groupHeaders.length > 0 && (
                  <div className="novel-moyu-cmd-crumbs">
                    {groupHeaders.map((crumb, crumbIndex) => (
                      <Fragment key={`${group.source}-crumb-${crumb.value}-${crumbIndex}`}>
                        {crumbIndex > 0 && <span className="novel-moyu-cmd-crumb-sep" aria-hidden="true">/</span>}
                        {crumb.current === true ? (
                          <span className="novel-moyu-cmd-crumb is-current">{crumb.label}</span>
                        ) : (
                          <button
                            type="button"
                            className="novel-moyu-cmd-crumb"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => controller?.pickCrumb(group.source, crumbIndex)}
                          >
                            {crumb.label}
                          </button>
                        )}
                      </Fragment>
                    ))}
                  </div>
                )}
                {group.status === 'pending' && group.items.length === 0 && (
                  <div className="novel-moyu-cmd-status">{t('reader.moyu.command.loading')}</div>
                )}
                {showEmpty && (
                  <div className="novel-moyu-cmd-status">{t('reader.moyu.command.empty')}</div>
                )}
                {group.items.map((candidate, index) => renderCandidate(group.source, candidate, index))}
              </div>
            )
          })}

          {launcherMode && novel !== null && (
            <div className="novel-moyu-menu-section">
              <div className="novel-moyu-menu-sep" role="separator" />
              <div className="novel-moyu-cmd-section-title">{t('reader.moyu.addmenu.novel')}</div>
              {novel}
            </div>
          )}
        </div>
      )}

      {popupOpen && (
        <div
          ref={popupSurfaceRef}
          tabIndex={-1}
          className="novel-moyu-popup-surface"
          role="dialog"
          aria-label={t('reader.moyu.addmenu.aria')}
          onKeyDown={onPopupKeyDown}
        >
          {popupState.confirming === null ? (
            <>
              {popupState.searchLabels !== null && (
                <div className="novel-moyu-popup-search-wrap">
                  <input
                    ref={popupSearchRef}
                    className="novel-moyu-menu-search"
                    role="searchbox"
                    value={popupNavState.search}
                    placeholder={popupState.searchLabels.placeholder}
                    aria-label={popupState.searchLabels.placeholder}
                    readOnly={popupState.submitting}
                    onChange={(event) => popupNav.setSearch(event.currentTarget.value)}
                  />
                </div>
              )}
              <div className="novel-moyu-popup-list">
                {popupState.status === 'pending' && (
                  <div className="novel-moyu-cmd-status">{t('reader.moyu.command.loading')}</div>
                )}
                {popupState.status === 'failed' && (
                  <div className="novel-moyu-popup-error">
                    <span>{popupState.error ?? popupState.searchLabels?.empty ?? t('reader.moyu.popup.empty')}</span>
                    <button type="button" className="novel-moyu-popup-retry" onClick={() => popup?.retry()}>
                      {t('reader.moyu.popup.retry')}
                    </button>
                  </div>
                )}
                {popupState.status === 'ready' && popupRowsShown.length === 0 && (
                  <div className="novel-moyu-cmd-status">
                    {popupNavState.search === ''
                      ? popupState.searchLabels?.empty ?? t('reader.moyu.popup.empty')
                      : popupState.searchLabels?.noResults ?? t('reader.moyu.popup.noResults')}
                  </div>
                )}
                {popupRowsShown.map(({ option }, index) => (
                  <Fragment key={option.id}>
                    {option.group !== undefined && (index === 0 || popupRowsShown[index - 1]?.option.group?.name !== option.group.name) && (
                      <div className="novel-moyu-menu-group">{option.group.label}</div>
                    )}
                    <button
                      type="button"
                      role="button"
                      className={`novel-moyu-menu-item novel-moyu-popup-option${index === popupActive ? ' is-active' : ''}`}
                      disabled={popupState.submitting}
                      onMouseEnter={() => popupNav.hover(index)}
                      onClick={() => { void settlePopup(() => popupNav.pick(index)) }}
                    >
                      <span className="novel-moyu-popup-option-main">
                        <span className="novel-moyu-popup-option-label">{option.label}</span>
                        {option.badge !== undefined && <span className="novel-moyu-menu-badge">{option.badge}</span>}
                      </span>
                      {option.detail !== undefined && <span className="novel-moyu-menu-item-desc">{option.detail}</span>}
                      {option.active === true && (
                        <span className="novel-moyu-popup-check" aria-hidden="true"><CheckIcon /></span>
                      )}
                    </button>
                  </Fragment>
                ))}
              </div>
            </>
          ) : (
            <div className="novel-moyu-menu-confirm">
              <strong>{popupState.confirming.confirmation?.title}</strong>
              <p>{popupState.confirming.confirmation?.description}</p>
              <label className="novel-moyu-confirm-ack">
                <input
                  type="checkbox"
                  checked={popupState.acknowledged}
                  onChange={(event) => popup?.acknowledge(event.target.checked)}
                />
                <span>{popupState.confirming.confirmation?.acknowledgeLabel}</span>
              </label>
              <div className="novel-moyu-menu-confirm-actions">
                <button type="button" className="novel-btn" onClick={() => popup?.cancelConfirmation()}>
                  {popupState.confirming.confirmation?.cancelLabel ?? t('reader.moyu.popup.cancel')}
                </button>
                <button
                  type="button"
                  className="novel-btn primary"
                  disabled={!popupState.acknowledged || popupState.submitting}
                  onClick={() => { void settlePopup(() => popup?.confirm() ?? Promise.resolve()) }}
                >
                  {popupState.confirming.confirmation?.confirmLabel ?? t('reader.moyu.popup.confirm')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}
