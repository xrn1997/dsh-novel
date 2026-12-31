import { Icon } from '../../ui/icons.js'
import { useCopy } from '../../copy/index.js'
import { firstLineOf } from '@dsh-novel/shared/message.js'
import { useEffect, useMemo, useRef } from 'react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { displayChapterTitle } from '../../app/util.js'
import { Dialog } from '../../ui/dialog.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { MOYU_COMPOSER_MAX_HEIGHT } from '../geometry.js'
import { permissionText, presetText } from '../choices.js'
import { exitMoyuPlanMode, setMoyuDraftText, openMoyuDraftSession } from '../draft.js'
import { moyuDraftSegments, moyuDraftTokens } from '../tokens.js'
import { clipboardSpanToDetect } from '../input.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { useComposerSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'

import { MoyuDraftAttachments } from './MoyuDraftAttachments.js'
import { MoyuComposerInput } from './MoyuComposerInput.js'
import { MoyuComposerDock } from './MoyuComposerDock.js'
import { MoyuCommandMenu } from './moyu-command-menu.js'
import { MoyuModelSelect } from './moyu-model-select.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import {
  PlusIcon,
  SendIcon,
  PresetIcon,
  PermissionModeIcon,
  PlanOutlineIcon,
  CloseCircleIcon,
  BookQuoteIcon,
} from './moyu-icons.js'

/** 输入座（吸收原 70-prop `MoyuComposerSeat` 中转）：只订阅输入域/外壳自己渲染的切片，
 *  发射、权限确认、附件与提交都走 `MoyuComposerSession` 语义命令。 */
export function MoyuComposer({ isOverlay }: { isOverlay: boolean }): ReactNode {
  const runtime = useMoyuRuntime()
  const { shell, refs, reader, composer } = runtime
  const t = useCopy()
  const menu = useShellSlice((s) => s.menu)
  const composing = useShellSlice((s) => s.composing)
  const notices = useShellSlice((s) => s.notices)
  const draftSnapshot = useComposerSlice((s) => s.draftSnapshot)
  const draft = draftSnapshot.draft
  const entryReady = useComposerSlice((s) => s.entryReady)
  const boundWorkspace = useComposerSlice((s) => s.boundWorkspace)
  const composerReady = useComposerSlice((s) => s.composerReady)
  const hasDraftContent = useComposerSlice((s) => s.hasDraftContent)
  const draftLocked = useComposerSlice((s) => s.draftLocked)
  const uploadsPending = useComposerSlice((s) => s.uploadsPending)
  const draftActx = useComposerSlice((s) => s.draftActx)
  const commandController = useComposerSlice((s) => s.commandController)
  const popupController = useComposerSlice((s) => s.popupController)
  const popupNav = useComposerSlice((s) => s.popupNav)
  const launching = useComposerSlice((s) => s.launching)
  const launchCatalog = useComposerSlice((s) => s.launchCatalog)
  const presetRow = useComposerSlice((s) => s.presetRow)
  const permissionRow = useComposerSlice((s) => s.permissionRow)
  const modelRow = useComposerSlice((s) => s.modelRow)
  const modelGroups = useComposerSlice((s) => s.modelGroups)
  const effectiveEffort = useComposerSlice((s) => s.effectiveEffort)
  const effortChoices = useComposerSlice((s) => s.effortChoices)
  const effortLabel = useComposerSlice((s) => s.effortLabel)

  const mirrorRef = useRef<HTMLDivElement | null>(null)
  const inputRef = composer.inputRef
  const fileInputRef = composer.fileInputRef
  const currentChapter = reader.state.currentChapter
  const rawChapterName = reader.state.toc?.[currentChapter]?.name ?? ''
  const currentChapterLabel = displayChapterTitle(rawChapterName, currentChapter, t)

  useIsomorphicLayoutEffect(() => {
    const el = inputRef.current
    if (el === null) return
    if (draft === '') {
      el.style.height = ''
      return
    }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MOYU_COMPOSER_MAX_HEIGHT)}px`
  }, [draft, inputRef])

  const sendButtonLabel = launching ? t('reader.moyu.composer.sending') : t('reader.moyu.composer.send')
  const conflictSessionId = draftSnapshot.status === 'conflict' ? draftSnapshot.sessionId : null
  const recoverySessionId =
    draftSnapshot.status === 'conflict' || draftSnapshot.status === 'accepted' ? draftSnapshot.sessionId : null
  const sendDisabled = !composerReady || launching || !hasDraftContent || uploadsPending
  const composerPlaceholder = !entryReady
    ? t('reader.moyu.composer.unavailable')
    : draftSnapshot.status === 'connecting'
      ? t('reader.moyu.draft.connecting')
      : draftSnapshot.status === 'conflict'
        ? t('reader.moyu.draft.conflict')
        : draftSnapshot.status === 'accepted'
          ? firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.retained'))
          : draftSnapshot.status === 'error'
            ? firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.unavailable'))
            : boundWorkspace !== null
              ? t('reader.moyu.composer.placeholderWorkspace', { title: boundWorkspace.title })
              : t('reader.moyu.composer.placeholderChoose')

  const claimToken = draftSnapshot.claim?.token ?? ''
  const draftSegments = useMemo(
    () =>
      moyuDraftSegments(
        draft,
        moyuDraftTokens(draft, {
          commandToken: draftSnapshot.claim?.token,
          occurrences: draftSnapshot.occurrences,
          lexicon: draftSnapshot.lexicon,
        }),
      ),
    [draft, draftSnapshot.claim?.token, draftSnapshot.occurrences, draftSnapshot.lexicon],
  )
  const claimActive =
    (draftSnapshot.phase === 'claimed' || draftSnapshot.phase === 'submitting') &&
    draftSnapshot.claim !== undefined &&
    draft.startsWith(claimToken)
  const claimHint =
    claimActive && draftSnapshot.claim?.hint !== undefined && draft.slice(claimToken.length).trim() === ''
      ? draftSnapshot.claim.hint
      : null

  /* 组合期间镜面层被撤下（`mirrorRef` 为空），重挂后把 textarea 的滚动位置补回去——
     否则长草稿在输入法结束的瞬间会短暂错位。 */
  useEffect(() => {
    const mirror = mirrorRef.current
    const box = inputRef.current
    if (mirror === null || box === null) return
    mirror.scrollTop = box.scrollTop
  }, [composing, draft, inputRef])

  const setToast = (message: string): void => shell.showToast(message)
  const addDraftFiles = (files: readonly File[]): void => composer.addFiles(files)
  const submitComposer = (): void => {
    void composer.submit()
  }
  const insertCurrentChapterRef = (): void => {
    composer.insertCurrentChapterRef()
  }
  const setComposing = (value: boolean): void => shell.markComposing(value)
  const setModelChoice = (selection: { provider: string; model: string; reasoningEffort?: string } | null): void => {
    composer.selectModel(selection)
  }
  const setPermissionChoice = (value: string | null): void => {
    void value
    composer.clearPermissionSelection()
  }
  const setMenu: Dispatch<SetStateAction<MoyuMenuKey>> = (next) => {
    const value = typeof next === 'function' ? next(shell.state.menu) : next
    if (value === null) shell.closeMenu()
    else shell.openMenu(value)
  }
  const workspaceBtnRef = refs.workspaceBtn
  const presetBtnRef = refs.presetBtn
  const permissionBtnRef = refs.permissionBtn
  const commandBtnRef = refs.commandBtn

  return (
    <div
      data-novel-moyu-seat
      className={isOverlay ? 'novel-moyu-composer-seat is-overlay' : 'novel-moyu-composer-seat'}
    >
      <div className="novel-moyu-composer-stack">
        <div className="novel-moyu-composer-root">
          {notices.map((notice) => (
            <div key={notice.id} className="novel-moyu-notice-row" role="status">
              {notice.text}
              <button
                type="button"
                className="novel-moyu-mini-btn"
                aria-label={t('common.close')}
                onClick={() => shell.dismissNotice(notice.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
          {entryReady && (
            <div className="novel-moyu-workspace-row">
              <MoyuTooltip label={t('reader.moyu.workspace.menuAria')} side="top">
                <button
                  ref={workspaceBtnRef}
                  type="button"
                  className={`novel-moyu-select novel-moyu-workspace-btn${boundWorkspace !== null ? ' is-bound' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'workspace'}
                  disabled={draftLocked || launching}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => shell.toggleMenu('workspace')}
                >
                  <span className="novel-moyu-select-icon" aria-hidden="true">
                    <Icon name={boundWorkspace !== null ? 'folderOpen' : 'folderClosed'} />
                  </span>
                  <span className="novel-moyu-select-label">
                    {boundWorkspace?.title ?? t('reader.moyu.workspace.choose')}
                  </span>
                  <span className="novel-moyu-select-chevron" aria-hidden="true">
                    <Icon name="down" />
                  </span>
                </button>
              </MoyuTooltip>
              {presetRow !== null && (
                <MoyuTooltip label={t('reader.moyu.launch.presetAria')} side="top">
                  <button
                    ref={presetBtnRef}
                    type="button"
                    className="novel-moyu-select novel-moyu-launch-select"
                    aria-haspopup="menu"
                    aria-expanded={menu === 'preset'}
                    aria-label={t('reader.moyu.launch.presetAria')}
                    disabled={launching}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => shell.toggleMenu('preset')}
                  >
                    <span className="novel-moyu-select-icon" aria-hidden="true">
                      <PresetIcon />
                    </span>
                    <span className="novel-moyu-select-label">{presetText(presetRow, t).name}</span>
                    <span className="novel-moyu-select-chevron" aria-hidden="true">
                      <Icon name="down" />
                    </span>
                  </button>
                </MoyuTooltip>
              )}
            </div>
          )}
          <div className="novel-moyu-composer-anchor">
            <div
              className="novel-moyu-composer-card"
              data-novel-moyu-composer
              onDragOver={(event) => {
                if (event.dataTransfer.types.includes('Files')) event.preventDefault()
              }}
              onDrop={(event) => {
                const files = [...event.dataTransfer.files]
                if (files.length === 0) return
                event.preventDefault()
                addDraftFiles(files)
              }}
              onMouseDown={(event) => {
                const target = event.target
                if (target instanceof Element && target.closest('button, a, input, textarea, [role="button"]') !== null)
                  return
                inputRef.current?.focus()
              }}
            >
              <div className="novel-moyu-composer-scroll">
                <MoyuDraftAttachments draftSnapshot={draftSnapshot} t={t} setToast={setToast} />
                <MoyuComposerInput
                  t={t}
                  draft={draft}
                  composing={composing}
                  setComposing={setComposing}
                  draftSegments={draftSegments}
                  claimHint={claimHint}
                  mirrorRef={mirrorRef}
                  inputRef={inputRef}
                  placeholder={composerPlaceholder}
                  disabled={!composerReady || launching}
                  showPlaceholder={
                    draft === '' && draftSnapshot.attachments.length === 0 && draftSnapshot.claim === undefined
                  }
                  menu={menu}
                  setMenu={setMenu}
                  setDraftText={setMoyuDraftText}
                  setToast={setToast}
                  addDraftFiles={addDraftFiles}
                  submitComposer={submitComposer}
                  commandController={commandController}
                  popupController={popupController}
                  popupNav={popupNav}
                  onModelPicked={() => composer.clearModelSelection()}
                  onPermissionPicked={() => composer.clearPermissionSelection()}
                />
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                disabled={!composerReady || launching}
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])]
                  event.target.value = ''
                  if (files.length > 0) addDraftFiles(files)
                }}
              />
              {recoverySessionId !== null && (
                <div className={conflictSessionId !== null ? 'novel-moyu-draft-conflict' : 'novel-moyu-draft-recovery'}>
                  <span>
                    {conflictSessionId !== null
                      ? t('reader.moyu.draft.conflict')
                      : firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.retained'))}
                  </span>
                  <button type="button" className="novel-moyu-draft-open-host" onClick={() => openMoyuDraftSession(t)}>
                    {t('reader.moyu.draft.openHost')}
                  </button>
                </div>
              )}
              <div className="novel-moyu-composer-row">
                <div className="novel-moyu-composer-tools">
                  <MoyuTooltip label={t('reader.moyu.composer.add')} side="top">
                    <button
                      ref={commandBtnRef}
                      type="button"
                      className="novel-moyu-composer-add"
                      aria-label={t('reader.moyu.composer.add')}
                      aria-haspopup="menu"
                      aria-expanded={menu === 'add'}
                      disabled={!composerReady || launching}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (menu === 'add') {
                          commandController?.dismiss()
                          setMenu(null)
                          return
                        }
                        if (commandController !== null && draftActx !== null) {
                          const rawStart = inputRef.current?.selectionStart ?? draft.length
                          const rawEnd = inputRef.current?.selectionEnd ?? rawStart
                          const detectSpan = clipboardSpanToDetect(
                            { start: rawStart, end: rawEnd },
                            draftSnapshot.draft,
                            draftSnapshot.occurrences,
                            draftSnapshot.claim?.token,
                          ) ?? {
                            start: draftSnapshot.draft.length,
                            end: draftSnapshot.draft.length,
                          }
                          const position = draftSnapshot.draft.slice(0, rawStart).trim() === '' ? 'leading' : 'inline'
                          commandController.toggleSource('command', {
                            trigger: '/',
                            query: '',
                            quoted: false,
                            position,
                            span: { ...detectSpan, draftRev: draftSnapshot.draftRev },
                          })
                        }
                        setMenu('add')
                        inputRef.current?.focus()
                      }}
                    >
                      <PlusIcon />
                    </button>
                  </MoyuTooltip>
                  {entryReady && permissionRow !== null && (
                    <MoyuTooltip
                      label={t('reader.moyu.launch.permissionAria', { name: permissionText(permissionRow, t) })}
                      side="top"
                    >
                      <button
                        ref={permissionBtnRef}
                        type="button"
                        className="novel-moyu-select novel-moyu-launch-select"
                        aria-haspopup="menu"
                        aria-expanded={menu === 'permission'}
                        aria-label={t('reader.moyu.launch.permissionAria', { name: permissionText(permissionRow, t) })}
                        disabled={launching}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => shell.toggleMenu('permission')}
                      >
                        <span className="novel-moyu-select-icon" aria-hidden="true">
                          <PermissionModeIcon value={permissionRow.value} />
                        </span>
                        <span className="novel-moyu-select-label">{permissionText(permissionRow, t)}</span>
                        <span className="novel-moyu-select-chevron" aria-hidden="true">
                          <Icon name="down" />
                        </span>
                      </button>
                    </MoyuTooltip>
                  )}
                  {entryReady && draftSnapshot.planActive && (
                    <button
                      type="button"
                      className="novel-moyu-plan-chip"
                      aria-label={t('reader.moyu.plan.exitAria')}
                      title={t('reader.moyu.plan.exitAria')}
                      disabled={launching}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        void exitMoyuPlanMode(t).then((err) => {
                          if (err !== null) setToast(err)
                        })
                      }}
                    >
                      <span className="novel-moyu-plan-chip-icon" aria-hidden="true">
                        <span className="is-rest">
                          <PlanOutlineIcon />
                        </span>
                        <span className="is-hover">
                          <CloseCircleIcon />
                        </span>
                      </span>
                      <span>{t('reader.moyu.plan.label')}</span>
                    </button>
                  )}
                </div>
                <div className="novel-moyu-composer-trailing">
                  {entryReady && launchCatalog.models !== null && (
                    <MoyuModelSelect
                      open={menu === 'model'}
                      onOpenChange={(next) => {
                        if (next) shell.openMenu('model')
                        else shell.closeMenu()
                      }}
                      disabled={launching}
                      groups={modelGroups}
                      current={modelRow}
                      effectiveEffort={effectiveEffort}
                      effortChoices={effortChoices}
                      effortLabel={effortLabel}
                      onSelect={(selection) => setModelChoice(selection)}
                    />
                  )}
                  <MoyuTooltip label={sendButtonLabel} side="top">
                    <button
                      type="button"
                      className="novel-moyu-send"
                      aria-label={sendButtonLabel}
                      disabled={sendDisabled}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={submitComposer}
                    >
                      <SendIcon />
                    </button>
                  </MoyuTooltip>
                </div>
              </div>
            </div>
            <MoyuCommandMenu
              open={menu === 'add'}
              triggerRef={commandBtnRef}
              controller={commandController}
              popup={popupController}
              onClose={() => shell.closeMenu()}
              onPickFiles={() => fileInputRef.current?.click()}
              onPopupSettled={(command) => {
                if (command === 'model') composer.clearModelSelection()
                if (command === 'permission') setPermissionChoice(null)
              }}
              novel={
                <button
                  type="button"
                  role="menuitem"
                  className="novel-moyu-menu-item novel-moyu-cmd-row"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={insertCurrentChapterRef}
                >
                  <span className="novel-moyu-menu-item-left">
                    <span className="novel-moyu-cmd-icon" aria-hidden="true">
                      <BookQuoteIcon />
                    </span>
                    <span className="novel-moyu-cmd-title">{t('reader.moyu.addmenu.insertBookRef')}</span>
                  </span>
                  <span className="novel-moyu-cmd-desc">{currentChapterLabel}</span>
                </button>
              }
            />
          </div>
          <MoyuComposerDock />
        </div>
      </div>
    </div>
  )
}

/** 危险访问模式确认：与宿主权限 chip 同款闸门，勾选确认后才落选择。 */
export function MoyuPermissionDialog(): ReactNode {
  const { composer } = useMoyuRuntime()
  const t = useCopy()
  const permissionConfirm = useComposerSlice((s) => s.permissionConfirm)
  const permissionAck = useComposerSlice((s) => s.permissionAck)
  if (permissionConfirm === null) return null
  const confirmation =
    permissionConfirm.value !== 'auto'
      ? 'confirmFull'
      : permissionConfirm.requiresConfirmation
        ? 'confirmAutoMode'
        : 'confirmAuto'
  const closeConfirmation = (): void => {
    composer.cancelPermission()
  }
  return (
    <Dialog
      title={t(`reader.moyu.launch.${confirmation}Title`)}
      onClose={closeConfirmation}
      actions={
        <>
          <button type="button" className="novel-btn" onClick={closeConfirmation}>
            {t('reader.moyu.launch.confirmCancel')}
          </button>
          <button
            type="button"
            className="novel-btn primary"
            disabled={!permissionAck}
            onClick={() => {
              composer.confirmPermission()
            }}
          >
            {t(`reader.moyu.launch.${confirmation}Enable`)}
          </button>
        </>
      }
    >
      <p className="novel-moyu-confirm-note">{t(`reader.moyu.launch.${confirmation}Desc`)}</p>
      <label className="novel-moyu-confirm-ack">
        <input
          type="checkbox"
          checked={permissionAck}
          onChange={(event) => composer.markPermissionAcknowledged(event.target.checked)}
        />
        <span>
          {permissionConfirm.value === 'auto'
            ? t('reader.moyu.launch.confirmAutoAck')
            : t('reader.moyu.launch.confirmFullAck')}
        </span>
      </label>
    </Dialog>
  )
}
