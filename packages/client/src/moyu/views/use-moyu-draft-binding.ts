import { useEffect, useMemo, useRef } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { AgentContext } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Translate } from '../../copy/index.js'
import type { MoyuDraftSnapshot } from '../draft.js'
import { bindMoyuDraft } from '../draft.js'
import type { MoyuLaunchCatalog } from '../choices.js'
import { isPresetOffered, presetById } from '../choices.js'
import type { MoyuHostPort, MoyuWorkspaceOption, MoyuWorkspaceState } from '../host.js'
import { bindMoyuWorkspace, moyuLeaseFacesReady } from '../host.js'
import type { MoyuInputTriggerController, MoyuPopupController } from '../host.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { popupNavOf } from '../popup-nav.js'
import type { PopupNav } from '../popup-nav.js'

export interface MoyuDraftBinding {
  entryReady: boolean
  boundWorkspace: MoyuWorkspaceOption | null
  composerReady: boolean
  hasDraftContent: boolean
  draftLocked: boolean
  uploadsPending: boolean
  draftActx: AgentContext | null
  commandController: MoyuInputTriggerController | null
  popupController: MoyuPopupController | null
  popupNav: PopupNav
  selectWorkspace: (option: MoyuWorkspaceOption) => void
}

/**
 * 工作区/会话/草稿的绑定面：租约必需面齐了才可起草；草稿上下文、命令控制器与弹窗控制器
 * 都从同一个会话草稿派生，切工作区前先按「有内容 / 已交还 / 冲突」挡住迁移。
 */
export function useMoyuDraftBinding(input: {
  hostPort: MoyuHostPort | null
  workspace: MoyuWorkspaceState
  draftSnapshot: MoyuDraftSnapshot
  draft: string
  presetChoice: string | null
  launchCatalog: MoyuLaunchCatalog
  developerTools: boolean
  t: Translate
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setToast: (message: string) => void
}): MoyuDraftBinding {
  const {
    hostPort,
    workspace,
    draftSnapshot,
    draft,
    presetChoice,
    launchCatalog,
    developerTools,
    t,
    setMenu,
    setToast,
  } = input
  const entryReady = hostPort !== null && moyuLeaseFacesReady(hostPort) && workspace.available
  const boundWorkspace = entryReady
    ? (workspace.options.find((option) => option.workspaceId === workspace.boundId) ?? null)
    : null
  const composerReady = entryReady && draftSnapshot.status === 'ready'
  const hasDraftContent =
    draft.trim() !== '' || draftSnapshot.attachmentIds.length > 0 || draftSnapshot.claim !== undefined
  const draftLocked = hasDraftContent || draftSnapshot.status === 'accepted' || draftSnapshot.status === 'conflict'
  const uploadsPending = draftSnapshot.attachments.some((attachment) => {
    const upload = draftSnapshot.uploads[attachment.id]
    return upload?.status === 'uploading' || upload?.status === 'error'
  })
  // 绑工作区送达的预设与发射同判据：不可提供（broken / 开发者工具关闭）的选择按宿主缺省，不送旧 id。
  const chosen = presetById(launchCatalog, presetChoice)
  const offeredChoice = chosen !== null && isPresetOffered(chosen, developerTools) ? presetChoice : null
  const presetChoiceRef = useRef(offeredChoice)
  presetChoiceRef.current = offeredChoice
  const boundWorkspaceId = boundWorkspace?.workspaceId
  const boundWorkspacePath = boundWorkspace?.path
  useEffect(() => {
    if (hostPort === null || boundWorkspaceId === undefined) return
    void bindMoyuDraft(hostPort, boundWorkspaceId, presetChoiceRef.current ?? undefined, boundWorkspacePath)
  }, [hostPort, boundWorkspaceId, boundWorkspacePath])
  const draftActx = useMemo(() => {
    if (hostPort?.sessions === undefined || draftSnapshot.sessionId === null) return null
    return hostPort.sessions.scope(draftSnapshot.sessionId) ?? null
  }, [hostPort, draftSnapshot.sessionId])
  const commandController = useMemo(() => {
    if (hostPort?.inputTriggers === undefined || draftActx === null) return null
    try {
      return hostPort.inputTriggers.sessionOf(draftActx)
    } catch {
      return null
    }
  }, [hostPort, draftActx])
  const popupController = useMemo(() => {
    if (hostPort?.commandUi === undefined || draftActx === null) return null
    try {
      return hostPort.commandUi.popupFor(draftActx)
    } catch {
      return null
    }
  }, [hostPort, draftActx])
  const popupNav = useMemo(() => popupNavOf(popupController), [popupController])

  const selectWorkspace = (option: MoyuWorkspaceOption): void => {
    if (draftLocked) {
      setToast(t('reader.moyu.draft.busy'))
      return
    }
    bindMoyuWorkspace(option.workspaceId)
    setMenu(null)
  }

  return {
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
  }
}
