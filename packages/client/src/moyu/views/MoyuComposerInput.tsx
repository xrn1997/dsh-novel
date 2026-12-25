import { skipKey } from '../../app/util.js'
import { Fragment, useEffect } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import { attachMoyuInputEggs } from '../input-eggs.js'
import type { MoyuMenuKey } from '../stage-chrome.js'

/** 输入触发的命令菜单（宿主 `inputTriggers`）：只声明舞台用到的四个动作。 */
export interface ComposerCommandController {
  menu: { getSnapshot(): { open: boolean } }
  arbitrate(
    action: 'down' | 'up' | 'tab' | 'tabBack' | 'enter' | 'escape',
    wrap: boolean,
  ): 'pass' | 'pick-highlighted' | 'consumed'
  onSpace?(): boolean
  dismiss(): void
}

/** 宿主命令弹窗（`commandUi.popupFor`）：快照里的 `command` 决定关闭时清哪一格选择。 */
export interface ComposerPopupController {
  state: { getSnapshot(): { open: boolean; command?: string | null } }
  dismiss(opts: { focusComposer?: boolean }): void
}

export interface ComposerPopupNav {
  move(delta: 1 | -1): void
  pick(): Promise<void>
}

export interface MoyuComposerInputProps {
  t: Translate
  draft: string
  composing: boolean
  setComposing: (composing: boolean) => void
  draftSegments: ReadonlyArray<{ kind: string; text: string }>
  claimHint: string | null
  mirrorRef: RefObject<HTMLDivElement | null>
  inputRef: RefObject<HTMLTextAreaElement | null>
  placeholder: string
  disabled: boolean
  showPlaceholder: boolean
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setDraftText: (text: string) => boolean
  setToast: (message: string) => void
  addDraftFiles: (files: readonly File[]) => void
  submitComposer: () => void
  commandController: ComposerCommandController | null
  popupController: ComposerPopupController | null
  popupNav: ComposerPopupNav
  onModelPicked: () => void
  onPermissionPicked: () => void
}

/** 输入框本体：镜面分段层、textarea、粘贴附件与命令/弹窗键盘仲裁。 */
export function MoyuComposerInput(props: MoyuComposerInputProps) {
  const {
    t,
    draft,
    composing,
    setComposing,
    draftSegments,
    claimHint,
    mirrorRef,
    inputRef,
    placeholder,
    disabled,
    showPlaceholder,
    menu,
    setMenu,
    setDraftText,
    setToast,
    addDraftFiles,
    submitComposer,
    commandController,
    popupController,
    popupNav,
    onModelPicked,
    onPermissionPicked,
  } = props
  useEffect(() => {
    const input = inputRef.current
    if (input === null) return
    return attachMoyuInputEggs(input)
  }, [inputRef])
  return (
    <div className="novel-moyu-composer-grow">
      {/* 镜面层：textarea 染不了分段，token 的颜色（宿主的 CommandChip 与纯文本引用
          共用 business 色）由这一层画，textarea 自己的字透明、只留光标与选区。 */}
      {!composing && draftSegments.length > 0 && (
        <div ref={mirrorRef} className="novel-moyu-input-mirror" aria-hidden="true">
          {draftSegments.map((segment, index) =>
            segment.kind === 'plain' ? (
              <Fragment key={index}>{segment.text}</Fragment>
            ) : (
              <span
                key={index}
                className={segment.kind === 'command' ? 'novel-moyu-input-token is-command' : 'novel-moyu-input-token'}
              >
                {segment.text}
              </span>
            ),
          )}
          {claimHint !== null && <span className="novel-moyu-input-hint">{claimHint}</span>}
        </div>
      )}
      <textarea
        ref={inputRef}
        className={composing || draftSegments.length === 0 ? 'novel-moyu-input' : 'novel-moyu-input is-mirrored'}
        aria-label={placeholder}
        rows={1}
        disabled={disabled}
        value={draft}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={(event) => {
          setComposing(false)
          if (!setDraftText(event.currentTarget.value)) setToast(t('reader.moyu.draft.chipPartial'))
        }}
        onBlur={() => setComposing(false)}
        onScroll={() => {
          const mirror = mirrorRef.current
          if (mirror === null || inputRef.current === null) return
          mirror.scrollTop = inputRef.current.scrollTop
        }}
        onChange={(event) => {
          if (menu === 'add') setMenu(() => null)
          if (!setDraftText(event.target.value)) setToast(t('reader.moyu.draft.chipPartial'))
        }}
        onPaste={(event) => {
          const files = [...event.clipboardData.files]
          if (files.length === 0) return
          event.preventDefault()
          addDraftFiles(files)
        }}
        onKeyDown={(event) => {
          if (skipKey(event.nativeEvent)) return
          const activePopup =
            popupController !== null && popupController.state.getSnapshot().open ? popupController : null
          const activeCommand =
            commandController !== null && commandController.menu.getSnapshot().open ? commandController : null
          if (activePopup !== null) {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              popupNav.move(1)
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              popupNav.move(-1)
              return
            }
            if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
              event.preventDefault()
              // 宿主 settle 成功会写回 CLOSED（`command` 也清空）：命令必须在收口前取。
              const settledCommand = activePopup.state.getSnapshot().command
              void popupNav.pick().then(() => {
                const st = activePopup.state.getSnapshot()
                if (!st.open) {
                  if (settledCommand === 'model') onModelPicked()
                  if (settledCommand === 'permission') onPermissionPicked()
                }
              })
              return
            }
            if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
              event.preventDefault()
              event.stopPropagation()
              activePopup.dismiss({ focusComposer: true })
              setMenu(() => null)
              return
            }
          }
          if (activeCommand !== null) {
            if (event.key === 'ArrowDown') {
              if (activeCommand.arbitrate('down', false) !== 'pass') {
                event.preventDefault()
                return
              }
            } else if (event.key === 'ArrowUp') {
              if (activeCommand.arbitrate('up', false) !== 'pass') {
                event.preventDefault()
                return
              }
            } else if (event.key === 'Tab') {
              const outcome = activeCommand.arbitrate(event.shiftKey ? 'tabBack' : 'tab', false)
              if (outcome !== 'pass') {
                if (outcome === 'pick-highlighted') setMenu(() => null)
                event.preventDefault()
                return
              }
            } else if (event.key === 'Enter' && !event.shiftKey) {
              const outcome = activeCommand.arbitrate('enter', false)
              if (outcome !== 'pass') {
                if (outcome === 'pick-highlighted') setMenu(() => null)
                event.preventDefault()
                return
              }
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              activeCommand.arbitrate('escape', false)
              setMenu(() => null)
              return
            }
          }
          if (event.key === ' ' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
            if (commandController?.onSpace?.() === true) {
              event.preventDefault()
              return
            }
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            submitComposer()
          } else if (event.key === 'Escape') {
            if (menu !== null || activeCommand !== null || activePopup !== null) {
              event.stopPropagation()
              commandController?.dismiss()
              popupController?.dismiss({})
              setMenu(() => null)
            }
          }
        }}
      />
      {showPlaceholder && (
        <div className="novel-moyu-placeholder" aria-hidden="true">
          {placeholder}
        </div>
      )}
    </div>
  )
}
