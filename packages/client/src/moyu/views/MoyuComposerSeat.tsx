import type { Dispatch, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import type { TtsPlayerState } from '../../tts/listen-session-types.js'
import type { AgentContext } from '@deepseek-ai/dsh-api-session-controller/client'
import type { MoyuInputTriggerController, MoyuPopupController } from '../host.js'
import type { MoyuDraftSegment } from '../tokens.js'
import type { MoyuDraftSnapshot } from '../draft.js'
import type { MoyuEffortChoice, MoyuModelRoute, MoyuPresetOption } from '../choices.js'
import type { PopupNav } from '../popup-nav.js'
import type { ReactNode, RefObject } from 'react'

import { firstLineOf } from '@dsh-novel/shared/message.js'

import { MoyuDraftAttachments } from './MoyuDraftAttachments.js'
import { MoyuComposerInput } from './MoyuComposerInput.js'
import { MoyuComposerDock } from './MoyuComposerDock.js'

import type { ReadingPosition } from '../../reader/reading-probe.js'
import { permissionText, presetText } from '../choices.js'
import type { MoyuLaunchCatalog, MoyuPermissionOption } from '../choices.js'
import type { MoyuWorkspaceOption } from '../host.js'
import { exitMoyuPlanMode, openMoyuDraftSession, setMoyuDraftText } from '../draft.js'
import { clipboardSpanToDetect } from '../input.js'

import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession } from '../../reader/reader-session.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import { MoyuCommandMenu } from './moyu-command-menu.js'
import { MoyuModelSelect } from './moyu-model-select.js'

import type { ListenStartOptions } from '../../tts/player.js'
import { miniSegmentLabel } from '../../tts/listen-readout.js'

import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { MoyuTooltip } from './moyu-tooltip.js'

import {
  CloseIcon,
  FolderIcon,
  PlusIcon,
  SendIcon,
  ChevronDownIcon,
  PresetIcon,
  PermissionModeIcon,
  PlanOutlineIcon,
  CloseCircleIcon,
  BookQuoteIcon,
} from './moyu-icons.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect } from '../stage-chrome.js'
import type { MoyuMenuKey } from '../stage-chrome.js'

export { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect }
export type { MoyuEscAction, MoyuEscState, MoyuLayerSource, MoyuMenuKey, MoyuStageRect } from '../stage-chrome.js'
export { MoyuOverlayLayer } from './moyu-parts.js'

/** 跟读让位的窄口：状态机住 `tts/follow-controller`，三种阅读方式共用同一枚；
 *  `yielded` = 已让位（播放推进不许再把舞台拉回正在念的章），另两枚是视图唯一要调的动词。 */
export interface MoyuFollowPort {
  readonly yielded: boolean
  readonly takeOver: () => void
  readonly resume: () => void
}

export interface MoyuStageProps {
  /** 舞台只调跳章这一个会话动词；整个 ReaderSession 的声明会把可调用面放大成「什么都能做」。 */
  session: Pick<ReaderSession, 'requestJump'>
  sourceId: string
  bookKey: string
  title: string
  state: ReaderSessionState
  prefs: Prefs
  /** 舞台只调退出与开浮层两个场景动词。 */
  scene: Pick<ReaderScene, 'exitToShelf' | 'toggle'>
  sceneState: ReaderSceneState
  listen: ListenScope
  importNotesCount: number
  onOpenExport: () => void
  onListen: (options?: ListenStartOptions) => void
  onClose: () => void
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
  onTtsError: (cause: unknown) => void
  /** 听书设置卡的引擎清单读面（宿主 /novel-api；与阅读器听书条同一束）。 */
  apiGet: <T>(path: string) => Promise<T>
  overlays?: ReactNode
  /** 文件坞初值（测试缝）：缺省恒收起，不看屏宽——章节列表类导航面在三种阅读方式里都是按需面。 */
  defaultDockOpen?: boolean
  /** 阅读位置量法的出口（与翻页模式的 `BookStage.probeParagraphRef` 同一形态）：舞台把
   *  「此刻在哪一章哪一段」写进来，阅读器在同一个探针槽里注册——三种阅读方式都由阅读器回答
   *  「你在哪」，播放层不按模式分支。 */
  probePositionRef?: RefObject<(() => ReadingPosition | null) | null>
  /** 跟读让位状态的窄口（见 `MoyuFollowPort`）：舞台不自己存「用户接管过没有」。 */
  follow: MoyuFollowPort
}

interface MoyuNotice {
  id: string
  text: string
}

export interface MoyuComposerSeatProps {
  isOverlay: boolean
  addDraftFiles: (files: readonly File[]) => void
  bookChars: number | null
  bookProgress: number
  bookProgressAria: string
  bookProgressLabel: string
  boundWorkspace: MoyuWorkspaceOption | null
  chapterBtnRef: RefObject<HTMLButtonElement | null>
  chapterChars: number
  chapterDetailBtnRef: RefObject<HTMLButtonElement | null>
  chapterProgressAria: string
  chapterProgressLabel: string
  claimHint: string | null
  commandBtnRef: RefObject<HTMLButtonElement | null>
  commandController: MoyuInputTriggerController | null
  composerPlaceholder: string
  composerReady: boolean
  composing: boolean
  conflictSessionId: string | null
  currentChapterLabel: string
  draft: string
  draftActx: AgentContext | null
  draftLocked: boolean
  draftSegments: readonly MoyuDraftSegment[]
  draftSnapshot: MoyuDraftSnapshot
  effectiveEffort: string | undefined
  effortChoices: MoyuEffortChoice[]
  effortLabel: string | undefined
  entryReady: boolean
  fileInputRef: RefObject<HTMLInputElement | null>
  hasChapterText: boolean
  inputRef: RefObject<HTMLTextAreaElement | null>
  insertCurrentChapterRef: () => void
  launchCatalog: MoyuLaunchCatalog
  launching: boolean
  listen: ListenScope
  listenAria: string
  listenBtnRef: RefObject<HTMLButtonElement | null>
  listenHalted: number | null
  listenLiveSegments: boolean
  listenRate: string
  menu: MoyuMenuKey
  mirrorRef: RefObject<HTMLDivElement | null>
  modelGroups: { id: string; name: string; routes: readonly MoyuModelRoute[] }[]
  modelRow: MoyuModelRoute | null
  notices: MoyuNotice[]
  permissionBtnRef: RefObject<HTMLButtonElement | null>
  permissionRow: MoyuPermissionOption | null
  popupController: MoyuPopupController | null
  popupNav: PopupNav
  presetBtnRef: RefObject<HTMLButtonElement | null>
  presetRow: MoyuPresetOption | null
  readingStatsBtnRef: RefObject<HTMLButtonElement | null>
  recoverySessionId: string | null
  remainingAria: string
  remainingMinutes: number | null
  sendButtonLabel: string
  sendDisabled: boolean
  setChapterFilter: Dispatch<SetStateAction<string>>
  setComposing: Dispatch<SetStateAction<boolean>>
  setListenPanelOpen: Dispatch<SetStateAction<boolean>>
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setModelChoice: Dispatch<SetStateAction<{ provider: string; model: string; reasoningEffort?: string } | null>>
  setNotices: Dispatch<SetStateAction<MoyuNotice[]>>
  setPermissionChoice: Dispatch<SetStateAction<string | null>>
  setToast: Dispatch<SetStateAction<string | null>>
  submitComposer: () => void
  t: Translate
  tts: TtsPlayerState
  workspaceBtnRef: RefObject<HTMLButtonElement | null>
}

/** 输入座：通知行、工作区/预设行、输入卡（附件/输入框/工具行）、命令菜单与状态坞。 */
export function MoyuComposerSeat(props: MoyuComposerSeatProps): ReactNode {
  const {
    isOverlay,
    addDraftFiles,
    bookChars,
    bookProgress,
    bookProgressAria,
    bookProgressLabel,
    boundWorkspace,
    chapterBtnRef,
    chapterChars,
    chapterDetailBtnRef,
    chapterProgressAria,
    chapterProgressLabel,
    claimHint,
    commandBtnRef,
    commandController,
    composerPlaceholder,
    composerReady,
    composing,
    conflictSessionId,
    currentChapterLabel,
    draft,
    draftActx,
    draftLocked,
    draftSegments,
    draftSnapshot,
    effectiveEffort,
    effortChoices,
    effortLabel,
    entryReady,
    fileInputRef,
    hasChapterText,
    inputRef,
    insertCurrentChapterRef,
    launchCatalog,
    launching,
    listen,
    listenAria,
    listenBtnRef,
    listenHalted,
    listenLiveSegments,
    listenRate,
    menu,
    mirrorRef,
    modelGroups,
    modelRow,
    notices,
    permissionBtnRef,
    permissionRow,
    popupController,
    popupNav,
    presetBtnRef,
    presetRow,
    readingStatsBtnRef,
    recoverySessionId,
    remainingAria,
    remainingMinutes,
    sendButtonLabel,
    sendDisabled,
    setChapterFilter,
    setComposing,
    setListenPanelOpen,
    setMenu,
    setModelChoice,
    setNotices,
    setPermissionChoice,
    setToast,
    submitComposer,
    t,
    tts,
    workspaceBtnRef,
  } = props
  return (
    <div className={isOverlay ? 'novel-moyu-composer-seat is-overlay' : 'novel-moyu-composer-seat'}>
      <div className="novel-moyu-composer-stack">
        <div className="novel-moyu-composer-root">
          {notices.map((notice) => (
            <div key={notice.id} className="novel-moyu-notice-row" role="status">
              {notice.text}
              <button
                type="button"
                className="novel-moyu-mini-btn"
                aria-label={t('common.close')}
                onClick={() => setNotices((prev) => prev.filter((item) => item.id !== notice.id))}
              >
                <CloseIcon />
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
                  onClick={() => setMenu((value) => (value === 'workspace' ? null : 'workspace'))}
                >
                  <span className="novel-moyu-select-icon" aria-hidden="true">
                    <FolderIcon open={boundWorkspace !== null} />
                  </span>
                  <span className="novel-moyu-select-label">
                    {boundWorkspace?.title ?? t('reader.moyu.workspace.choose')}
                  </span>
                  <span className="novel-moyu-select-chevron" aria-hidden="true">
                    <ChevronDownIcon />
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
                    onClick={() => setMenu((value) => (value === 'preset' ? null : 'preset'))}
                  >
                    <span className="novel-moyu-select-icon" aria-hidden="true">
                      <PresetIcon />
                    </span>
                    <span className="novel-moyu-select-label">{presetText(presetRow, t).name}</span>
                    <span className="novel-moyu-select-chevron" aria-hidden="true">
                      <ChevronDownIcon />
                    </span>
                  </button>
                </MoyuTooltip>
              )}
            </div>
          )}
          <div className="novel-moyu-composer-anchor">
            <div
              className="novel-moyu-composer-card"
              onDragOver={(event) => {
                // 整卡接收拖入（附件轨、卡留白、textarea 都算同一张卡）：不 preventDefault
                // 浏览器不会把 drop 派发到这里。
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
                  onModelPicked={() => setModelChoice(null)}
                  onPermissionPicked={() => setPermissionChoice(null)}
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
                        onClick={() => setMenu((value) => (value === 'permission' ? null : 'permission'))}
                      >
                        <span className="novel-moyu-select-icon" aria-hidden="true">
                          <PermissionModeIcon value={permissionRow.value} />
                        </span>
                        <span className="novel-moyu-select-label">{permissionText(permissionRow, t)}</span>
                        <span className="novel-moyu-select-chevron" aria-hidden="true">
                          <ChevronDownIcon />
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
                      onOpenChange={(next) => setMenu(next ? 'model' : null)}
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
              onClose={() => setMenu(null)}
              onPickFiles={() => fileInputRef.current?.click()}
              onPopupSettled={(command) => {
                if (command === 'model') setModelChoice(null)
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

          {/* 状态坞放在输入卡外下方（宿主 InputBar.tsx .dock 同级结构）：四格都是读者真读数，
              每格带一段副读数（整章篇幅 / 全书规模 / 语速）——每段各回答一个读者真会问的问题，
              不为塞满而塞；图标沿用宿主统计坞那三枚，听书格用耳机一族。 */}
          <MoyuComposerDock
            t={t}
            menu={menu}
            setMenu={setMenu}
            setChapterFilter={setChapterFilter}
            chapterBtnRef={chapterBtnRef}
            chapterDetailBtnRef={chapterDetailBtnRef}
            readingStatsBtnRef={readingStatsBtnRef}
            listenBtnRef={listenBtnRef}
            chapterProgressAria={chapterProgressAria}
            chapterProgressLabel={chapterProgressLabel}
            remainingAria={remainingAria}
            hasChapterText={hasChapterText}
            remainingMinutes={remainingMinutes}
            chapterChars={chapterChars}
            bookProgress={bookProgress}
            bookChars={bookChars}
            bookProgressAria={bookProgressAria}
            bookProgressLabel={bookProgressLabel}
            listen={listen}
            tts={tts}
            listenAria={listenAria}
            listenHalted={listenHalted}
            listenLiveSegments={listenLiveSegments}
            listenRate={listenRate}
            miniSegmentLabel={miniSegmentLabel}
            setListenPanelOpen={setListenPanelOpen}
          />
        </div>
      </div>
    </div>
  )
}
