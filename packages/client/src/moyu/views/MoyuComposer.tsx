import { firstLineOf } from '@dsh-novel/shared/message.js'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import { displayChapterTitle } from '../../app/util.js'
import type { Translate } from '../../copy/index.js'
import { Dialog } from '../../ui/dialog.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { useStore } from '../../app/store.js'
import { MOYU_COMPOSER_MAX_HEIGHT } from '../geometry.js'
import { loadMoyuLaunchCatalog } from '../choices.js'
import type { MoyuLaunchCatalog, MoyuPermissionOption } from '../choices.js'
import { moyuHostStore, moyuWorkspaceStore, refreshMoyuHostPort, refreshMoyuWorkspaces } from '../host.js'
import { moyuDraftStore } from '../draft.js'
import { moyuDraftSegments, moyuDraftTokens } from '../tokens.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import type { MoyuStageModel } from './MoyuStage.js'
import { useMoyuDraftBinding } from './use-moyu-draft-binding.js'
import { useMoyuLaunch } from './use-moyu-launch.js'
import { useMoyuSubmit } from './use-moyu-submit.js'
import { useMoyuComposerActions } from './use-moyu-composer-actions.js'
import { MoyuComposerSeat } from './MoyuComposerSeat.js'

export interface MoyuComposerInput {
  t: Translate
  title: string
  toc: ChapterEntry[] | null
  currentChapter: number
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setToast: Dispatch<SetStateAction<string | null>>
  setLaunching: (value: boolean) => void
}

/** 摸鱼舞台的输入域：工作区绑定、草稿、发射台三项选择与提交都住这里，舞台只接回成品。 */
export function useMoyuComposer(input: MoyuComposerInput) {
  const { t, title, toc, currentChapter, setMenu, setToast, setLaunching } = input
  const draftSnapshot = useStore(moyuDraftStore)
  const draft = draftSnapshot.draft
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const launchingRef = useRef(false)

  // 工作区会话草稿的服务层：宿主公开面缺席＝选择行隐藏、输入不可用，不炸面板。
  const hostPort = useStore(moyuHostStore).port
  const workspace = useStore(moyuWorkspaceStore)
  useEffect(() => {
    // 端口是 apply 时点的快照，宿主客户端服务常在其后才注册：进舞台先重取一次
    // （此后端口对象换代，下面的工作区订阅与发射目录随 `hostPort` 依赖跟进）。
    refreshMoyuHostPort()
  }, [])
  useEffect(() => {
    if (hostPort === null) return
    return refreshMoyuWorkspaces(hostPort)
  }, [hostPort])

  // 发射台三项宿主新会话参数（模式 / 访问模式 / 模型）：目录随端口读一次，选择只服务下一次发射。
  const [launchCatalog, setLaunchCatalog] = useState<MoyuLaunchCatalog>({
    presets: null,
    permissions: null,
    models: null,
  })
  const [presetChoice, setPresetChoice] = useState<string | null>(null)
  const [permissionChoice, setPermissionChoice] = useState<string | null>(null)
  const [modelChoice, setModelChoice] = useState<{ provider: string; model: string; reasoningEffort?: string } | null>(
    null,
  )
  const [permissionConfirm, setPermissionConfirm] = useState<MoyuPermissionOption | null>(null)
  const [permissionAck, setPermissionAck] = useState(false)
  useEffect(() => {
    if (hostPort === null) return
    let alive = true
    void loadMoyuLaunchCatalog(hostPort).then((catalog) => {
      if (alive) setLaunchCatalog(catalog)
    })
    return () => {
      alive = false
    }
  }, [hostPort])

  /** 同步草稿清空时的高度复位（submitComposer 清空 draft 后还原 1 行高度）。 */
  useIsomorphicLayoutEffect(() => {
    const el = inputRef.current
    if (el === null) return
    if (draft === '') {
      el.style.height = ''
      return
    }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MOYU_COMPOSER_MAX_HEIGHT)}px`
  }, [draft])

  const {
    entryReady,
    boundWorkspace,
    composerReady,
    hasDraftContent,
    draftLocked,
    uploadsPending,
    draftActx,
    commandController,
    popupController,
    popupNav,
    selectWorkspace,
  } = useMoyuDraftBinding({
    hostPort,
    workspace,
    draftSnapshot,
    draft,
    presetChoice,
    launchCatalog,
    developerTools: hostPort?.developerTools?.isEnabled() ?? true,
    t,
    setMenu,
    setToast,
  })

  const { copyPath, addDraftFiles, insertCurrentChapterRef } = useMoyuComposerActions({
    t,
    title,
    setToast,
    toc,
    currentChapter,
    draft,
    commandController,
    setMenu,
    inputRef,
  })

  const {
    presetRow,
    permissionRow,
    modelRow,
    modelGroups,
    effectiveEffort,
    effortChoices,
    effortLabel,
    launchChoicesOf,
    pickPermission,
  } = useMoyuLaunch({
    t,
    launchCatalog,
    developerTools: hostPort?.developerTools?.isEnabled() ?? true,
    presetChoice,
    permissionChoice,
    modelChoice,
    draftSnapshot,
    setMenu,
    setPermissionChoice,
    setPermissionAck,
    setPermissionConfirm,
  })

  const { submitComposer } = useMoyuSubmit({
    hostPort,
    composerReady,
    launchingRef,
    hasDraftContent,
    boundWorkspace,
    launchChoicesOf,
    setMenu,
    setToast,
    setPresetChoice,
    setPermissionChoice,
    setModelChoice,
    setLaunching,
    t,
  })

  return {
    hostPort,
    workspace,
    selectWorkspace,
    draftSnapshot,
    draft,
    inputRef,
    fileInputRef,
    launchCatalog,
    presetChoice,
    setPresetChoice,
    permissionChoice,
    setPermissionChoice,
    modelChoice,
    setModelChoice,
    permissionConfirm,
    setPermissionConfirm,
    permissionAck,
    setPermissionAck,
    entryReady,
    boundWorkspace,
    composerReady,
    hasDraftContent,
    draftLocked,
    uploadsPending,
    draftActx,
    commandController,
    popupController,
    popupNav,
    presetRow,
    permissionRow,
    modelRow,
    modelGroups,
    effectiveEffort,
    effortChoices,
    effortLabel,
    pickPermission,
    submitComposer,
    copyPath,
    addDraftFiles,
    insertCurrentChapterRef,
    hasOverlay: (): boolean =>
      commandController?.menu.getSnapshot().open === true || popupController?.state.getSnapshot().open === true,
    dismissOverlays: (): void => {
      if (popupController?.state.getSnapshot().open) popupController.dismiss({ focusComposer: true })
      else commandController?.dismiss()
    },
  }
}

export type MoyuComposerModel = ReturnType<typeof useMoyuComposer>

/** 输入座的垂直聚合：草稿派生读数 / 镜面滚动回补与座位渲染全在这一格，舞台只给模型。 */
export function MoyuComposer({ isOverlay, stage }: { isOverlay: boolean; stage: MoyuStageModel }): ReactNode {
  const { t } = stage.reader
  const composer = stage.composer
  const overlay = stage.overlay
  const mirrorRef = useRef<HTMLDivElement | null>(null)

  const sendButtonLabel = overlay.launching ? t('reader.moyu.composer.sending') : t('reader.moyu.composer.send')
  const conflictSessionId = composer.draftSnapshot.status === 'conflict' ? composer.draftSnapshot.sessionId : null
  const recoverySessionId =
    composer.draftSnapshot.status === 'conflict' || composer.draftSnapshot.status === 'accepted'
      ? composer.draftSnapshot.sessionId
      : null
  const sendDisabled =
    !composer.composerReady || overlay.launching || !composer.hasDraftContent || composer.uploadsPending
  const composerPlaceholder = !stage.reader.entryReady
    ? t('reader.moyu.composer.unavailable')
    : composer.draftSnapshot.status === 'connecting'
      ? t('reader.moyu.draft.connecting')
      : composer.draftSnapshot.status === 'conflict'
        ? t('reader.moyu.draft.conflict')
        : composer.draftSnapshot.status === 'accepted'
          ? firstLineOf(composer.draftSnapshot.message ?? t('reader.moyu.draft.retained'))
          : composer.draftSnapshot.status === 'error'
            ? firstLineOf(composer.draftSnapshot.message ?? t('reader.moyu.draft.unavailable'))
            : composer.boundWorkspace !== null
              ? t('reader.moyu.composer.placeholderWorkspace', { title: composer.boundWorkspace.title })
              : t('reader.moyu.composer.placeholderChoose')

  const rawChapterName = stage.reader.toc?.[stage.dock.currentChapter]?.name ?? ''
  const currentChapterLabel = displayChapterTitle(rawChapterName, stage.dock.currentChapter, t)

  /* 草稿上的 token（宿主口径）：领头的激活命令是一枚 chip，`/名称`、`@路径` 是文本引用。
     textarea 染不了分段，像素交给镜面层；这里只算区间与切段。扫描是每帧要跑的纯函数，
     但 70ms 的揭示 tick 也会重渲染这台舞台，按四份输入记忆化。 */
  const claimToken = composer.draftSnapshot.claim?.token ?? ''
  const draftSegments = useMemo(
    () =>
      moyuDraftSegments(
        composer.draft,
        moyuDraftTokens(composer.draft, {
          commandToken: composer.draftSnapshot.claim?.token,
          occurrences: composer.draftSnapshot.occurrences,
          lexicon: composer.draftSnapshot.lexicon,
        }),
      ),
    [
      composer.draft,
      composer.draftSnapshot.claim?.token,
      composer.draftSnapshot.occurrences,
      composer.draftSnapshot.lexicon,
    ],
  )
  /* 宿主 claimActive 的同一判据（InputBar.tsx）：参数还空着时把命令自己的提示画在 token 后面，
     有字就收起。文案只取机器自带的那份 `claim.hint`——宿主还会按命令名查一张翻译表，
     那是宿主 locale 自己的资产，本插件不复制。 */
  const claimActive =
    (composer.draftSnapshot.phase === 'claimed' || composer.draftSnapshot.phase === 'submitting') &&
    composer.draftSnapshot.claim !== undefined &&
    composer.draft.startsWith(claimToken)
  const claimHint =
    claimActive &&
    composer.draftSnapshot.claim?.hint !== undefined &&
    composer.draft.slice(claimToken.length).trim() === ''
      ? composer.draftSnapshot.claim.hint
      : null

  /* 组合期间镜面层被撤下（`mirrorRef` 为空），重挂后把 textarea 的滚动位置补回去——
     否则长草稿在输入法结束的瞬间会短暂错位。 */
  useEffect(() => {
    const mirror = mirrorRef.current
    const box = composer.inputRef.current
    if (mirror === null || box === null) return
    mirror.scrollTop = box.scrollTop
  }, [overlay.composing, composer.draft, composer.inputRef])

  return (
    <MoyuComposerSeat
      isOverlay={isOverlay}
      addDraftFiles={composer.addDraftFiles}
      bookChars={stage.reader.bookChars}
      bookProgress={stage.reader.bookProgress}
      bookProgressAria={stage.reader.bookProgressAria}
      bookProgressLabel={stage.reader.bookProgressLabel}
      boundWorkspace={composer.boundWorkspace}
      chapterBtnRef={overlay.chapterBtnRef}
      chapterChars={stage.dock.chapterChars}
      chapterDetailBtnRef={overlay.chapterDetailBtnRef}
      chapterProgressAria={stage.dock.chapterProgressAria}
      chapterProgressLabel={stage.dock.chapterProgressLabel}
      claimHint={claimHint}
      commandBtnRef={overlay.commandBtnRef}
      commandController={composer.commandController}
      composerPlaceholder={composerPlaceholder}
      composerReady={composer.composerReady}
      composing={overlay.composing}
      conflictSessionId={conflictSessionId}
      currentChapterLabel={currentChapterLabel}
      draft={composer.draft}
      draftActx={composer.draftActx}
      draftLocked={composer.draftLocked}
      draftSegments={draftSegments}
      draftSnapshot={composer.draftSnapshot}
      effectiveEffort={composer.effectiveEffort}
      effortChoices={composer.effortChoices}
      effortLabel={composer.effortLabel}
      entryReady={composer.entryReady}
      fileInputRef={composer.fileInputRef}
      hasChapterText={stage.dock.hasChapterText}
      inputRef={composer.inputRef}
      insertCurrentChapterRef={composer.insertCurrentChapterRef}
      launchCatalog={composer.launchCatalog}
      launching={overlay.launching}
      listen={stage.audio.listen}
      listenAria={stage.audio.listenAria}
      listenBtnRef={overlay.listenBtnRef}
      listenHalted={stage.audio.listenHalted}
      listenLiveSegments={stage.audio.listenLiveSegments}
      listenRate={stage.audio.listenRate}
      menu={overlay.menu}
      mirrorRef={mirrorRef}
      modelGroups={composer.modelGroups}
      modelRow={composer.modelRow}
      notices={overlay.notices}
      permissionBtnRef={overlay.permissionBtnRef}
      permissionRow={composer.permissionRow}
      popupController={composer.popupController}
      popupNav={composer.popupNav}
      presetBtnRef={overlay.presetBtnRef}
      presetRow={composer.presetRow}
      readingStatsBtnRef={overlay.readingStatsBtnRef}
      recoverySessionId={recoverySessionId}
      remainingAria={stage.reader.remainingAria}
      remainingMinutes={stage.reader.remainingMinutes}
      sendButtonLabel={sendButtonLabel}
      sendDisabled={sendDisabled}
      setChapterFilter={overlay.setChapterFilter}
      setComposing={overlay.setComposing}
      setListenPanelOpen={overlay.setListenPanelOpen}
      setMenu={overlay.setMenu}
      setModelChoice={composer.setModelChoice}
      setNotices={overlay.setNotices}
      setPermissionChoice={composer.setPermissionChoice}
      setToast={overlay.setToast}
      submitComposer={composer.submitComposer}
      t={t}
      tts={stage.audio.tts}
      workspaceBtnRef={overlay.workspaceBtnRef}
    />
  )
}

/** 危险访问模式确认：与宿主权限 chip 同款闸门，勾选确认后才落选择。 */
export function MoyuPermissionDialog({
  composer,
  t,
}: {
  composer: Pick<
    MoyuComposerModel,
    'permissionConfirm' | 'permissionAck' | 'setPermissionConfirm' | 'setPermissionAck' | 'setPermissionChoice'
  >
  t: Translate
}): ReactNode {
  const { permissionConfirm } = composer
  if (permissionConfirm === null) return null
  return (
    <Dialog
      title={
        permissionConfirm.value === 'auto'
          ? t('reader.moyu.launch.confirmAutoTitle')
          : t('reader.moyu.launch.confirmFullTitle')
      }
      onClose={() => {
        composer.setPermissionConfirm(null)
        composer.setPermissionAck(false)
      }}
      actions={
        <>
          <button
            type="button"
            className="novel-btn"
            onClick={() => {
              composer.setPermissionConfirm(null)
              composer.setPermissionAck(false)
            }}
          >
            {t('reader.moyu.launch.confirmCancel')}
          </button>
          <button
            type="button"
            className="novel-btn primary"
            disabled={!composer.permissionAck}
            onClick={() => {
              composer.setPermissionChoice(permissionConfirm.value)
              composer.setPermissionConfirm(null)
              composer.setPermissionAck(false)
            }}
          >
            {permissionConfirm.value === 'auto'
              ? t('reader.moyu.launch.confirmAutoEnable')
              : t('reader.moyu.launch.confirmFullEnable')}
          </button>
        </>
      }
    >
      <p className="novel-moyu-confirm-note">
        {permissionConfirm.value === 'auto'
          ? t('reader.moyu.launch.confirmAutoDesc')
          : t('reader.moyu.launch.confirmFullDesc')}
      </p>
      <label className="novel-moyu-confirm-ack">
        <input
          type="checkbox"
          checked={composer.permissionAck}
          onChange={(event) => composer.setPermissionAck(event.target.checked)}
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
