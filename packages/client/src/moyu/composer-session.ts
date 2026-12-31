import { createRef, useEffect } from 'react'
import type { RefObject } from 'react'
import type { AgentContext } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { Translate } from '../copy/index.js'
import { createStore, useStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { copyText, displayChapterTitle } from '../app/util.js'
import { useIsomorphicLayoutEffect } from '../app/use-isomorphic-layout-effect.js'
import { addMoyuDraftFiles, bindMoyuDraft, moyuDraftStore, setMoyuDraftText, submitMoyuDraft } from './draft.js'
import type { MoyuDraftSnapshot } from './draft.js'
import {
  MOYU_DANGEROUS_PERMISSIONS,
  defaultModelRoute,
  defaultPresetOf,
  effortChoicesOf,
  effortLabelOf,
  isPermissionSelectable,
  isPresetOffered,
  loadComposedPreset,
  loadMoyuLaunchCatalog,
  loadMoyuPresets,
  modelRouteGroups,
  modelRouteOf,
  permissionByValue,
  presetById,
} from './choices.js'
import type { MoyuLaunchCatalog, MoyuModelRoute, MoyuPermissionOption, MoyuPresetOption } from './choices.js'
import {
  bindMoyuWorkspace,
  moyuHostStore,
  moyuLeaseFacesReady,
  moyuWorkspaceStore,
  refreshMoyuHostPort,
  refreshMoyuWorkspaces,
} from './host.js'
import type {
  MoyuHostPort,
  MoyuInputTriggerController,
  MoyuLaunchChoices,
  MoyuPopupController,
  MoyuSessionId,
  MoyuWorkspaceOption,
  MoyuWorkspaceState,
} from './host.js'
import { popupNavOf } from './popup-nav.js'
import type { PopupNav } from './popup-nav.js'

export interface MoyuModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** 外壳给输入域的三个语义回调：开/关菜单与 Toast，不把裸 setState 漏进来。 */
export interface MoyuComposerShellBridge {
  openMenu: (menu: 'workspace' | 'preset') => void
  closeMenu: () => void
  closePresetMenuIfHidden: () => void
  showToast: (message: string) => void
}

/** 输入域与宿主窄口之间的环境输入（桥组件每次同步）。 */
export interface MoyuComposerEnv {
  t: Translate
  title: string
  toc: ChapterEntry[] | null
  currentChapter: number
  hostPort: MoyuHostPort | null
  workspace: MoyuWorkspaceState
  draftSnapshot: MoyuDraftSnapshot
  shell: MoyuComposerShellBridge
}

export interface MoyuComposerState {
  hostPort: MoyuHostPort | null
  workspace: MoyuWorkspaceState
  draftSnapshot: MoyuDraftSnapshot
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
  presetChoice: string | null
  permissionChoice: string | null
  modelChoice: MoyuModelSelection | null
  permissionConfirm: MoyuPermissionOption | null
  permissionAck: boolean
  launching: boolean
  launchCatalog: MoyuLaunchCatalog
  selectedPresetId: string | undefined
  presetRow: MoyuPresetOption | null
  permissionRow: MoyuPermissionOption | null
  modelRow: MoyuModelRoute | null
  modelGroups: ReturnType<typeof modelRouteGroups>
  effectiveEffort: string | undefined
  effortChoices: ReturnType<typeof effortChoicesOf>
  effortLabel: string | undefined
}

const EMPTY_CATALOG: MoyuLaunchCatalog = { presets: null, permissions: null, models: null }

function initialComposerState(env: MoyuComposerEnv): MoyuComposerState {
  return {
    hostPort: env.hostPort,
    workspace: env.workspace,
    draftSnapshot: env.draftSnapshot,
    entryReady: false,
    boundWorkspace: null,
    composerReady: false,
    hasDraftContent: false,
    draftLocked: false,
    uploadsPending: false,
    draftActx: null,
    commandController: null,
    popupController: null,
    popupNav: popupNavOf(null),
    presetChoice: null,
    permissionChoice: null,
    modelChoice: null,
    permissionConfirm: null,
    permissionAck: false,
    launching: false,
    launchCatalog: EMPTY_CATALOG,
    selectedPresetId: undefined,
    presetRow: null,
    permissionRow: null,
    modelRow: null,
    modelGroups: [],
    effectiveEffort: undefined,
    effortChoices: [],
    effortLabel: undefined,
  }
}

/** 模式名册的可见过滤：与宿主名册同一套口径（隐藏项仍可用于回显已有会话）。 */
function deriveCatalog(
  raw: MoyuLaunchCatalog,
  port: MoyuHostPort | null,
  presetChoice: string | null,
): MoyuLaunchCatalog {
  if (raw.presets === null) return raw
  const developerTools = port?.modeSettings?.developerTools ?? true
  const chatSetting = port?.modeSettings?.chatEnabled
  const chatEnabled = chatSetting ?? presetChoice === 'chat'
  const legacyEnabled = port?.modeSettings?.legacyEnabled
  const unavailable = new Map(raw.unavailable)
  const presets: MoyuPresetOption[] = []
  for (const option of raw.presets) {
    const row: MoyuPresetOption =
      option.sessionMode || chatSetting === undefined ? option : { ...option, sessionMode: true }
    if (isPresetOffered(row, developerTools, chatEnabled, legacyEnabled)) presets.push(row)
    else if (row.sessionMode) unavailable.set(row.id, row)
  }
  return { ...raw, presets, unavailable }
}

/** 输入框与会话发射模块（置于 `MoyuHostPort` 缝后）：工作区绑定、草稿就绪、发射台选择、
 *  权限确认与提交生命周期全住这里。进程内可直接对 fake-moyu-host 驱动。 */
export class MoyuComposerSession {
  readonly store: Store<MoyuComposerState>
  readonly inputRef: RefObject<HTMLTextAreaElement | null>
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  private env: MoyuComposerEnv
  private rawCatalog: MoyuLaunchCatalog = EMPTY_CATALOG
  private composed: { sessionId: MoyuSessionId; id: string } | null = null
  private catalogGeneration = 0
  private catalogRevision = 0
  private submitting = false
  private derivedCatalogKey = ''
  private derivedCatalog: MoyuLaunchCatalog = EMPTY_CATALOG
  private derivedGroups: ReturnType<typeof modelRouteGroups> = []
  private derivedTranslate: Translate | null = null

  constructor(env: MoyuComposerEnv) {
    this.env = env
    this.store = createStore<MoyuComposerState>(initialComposerState(env))
    this.inputRef = createRef<HTMLTextAreaElement>()
    this.fileInputRef = createRef<HTMLInputElement>()
    this.publish()
  }

  get state(): MoyuComposerState {
    return this.store.get()
  }

  subscribe = (cb: () => void): (() => void) => this.store.subscribe(cb)

  /** 桥组件把外部 store 的新快照同步进来；只更新派生快照，不触发外部 store 写。 */
  sync(env: MoyuComposerEnv): void {
    this.env = env
    this.publish()
  }

  refreshHostPort(): void {
    refreshMoyuHostPort()
  }

  watchWorkspaces(port: MoyuHostPort | null): () => void {
    if (port === null) return () => undefined
    return refreshMoyuWorkspaces(port)
  }

  /** 按最新绑定目标起一次会话草稿绑定（失败现场由 `draft.ts` 落 store）。 */
  bindDraft(): void {
    const { hostPort } = this.env
    if (hostPort === null) return
    const boundWorkspace = this.state.boundWorkspace
    if (boundWorkspace === null) return
    void bindMoyuDraft(hostPort, boundWorkspace.workspaceId, this.state.selectedPresetId, boundWorkspace.path)
  }

  /** 目录热入：首读三份目录，模式设置热更只重取模式名册。 */
  startCatalog(port: MoyuHostPort | null): () => void {
    const generation = ++this.catalogGeneration
    if (port === null) return () => undefined
    let alive = true
    let revision = 0
    let refreshed = false
    void loadMoyuLaunchCatalog(port).then((initial) => {
      if (!alive || generation !== this.catalogGeneration) return
      // 模型目录可能后到。只有成功读到的新名册才能覆盖已有名册。
      const keepModes = refreshed || (initial.presets === null && port.agentPresets !== undefined)
      const previous = this.rawCatalog
      this.rawCatalog = {
        ...(keepModes ? previous : initial),
        permissions: initial.permissions ?? (port.permissionPresets === undefined ? null : previous.permissions),
        models: initial.models,
      }
      this.catalogRevision += 1
      this.publish()
    })
    const off = port.modeSettings?.subscribe?.((source) => {
      if (!alive || generation !== this.catalogGeneration) return
      // 开关在本地立即生效，不等名册 RPC。视图变化无需向宿主重取名册。
      this.publish()
      if (source === 'view') return
      const request = ++revision
      void loadMoyuPresets(port).then((roster) => {
        if (!alive || request !== revision || roster === null) return
        refreshed = true
        this.rawCatalog = { ...this.rawCatalog, ...roster }
        this.catalogRevision += 1
        this.publish()
      })
    })
    return () => {
      alive = false
      off?.()
    }
  }

  loadComposed(port: MoyuHostPort, sessionId: MoyuSessionId): Promise<string | null> {
    return loadComposedPreset(port, sessionId)
  }

  setComposed(sessionId: MoyuSessionId, id: string | null): void {
    this.composed = id === null ? null : { sessionId, id }
    this.publish()
  }

  private publish(): void {
    const { hostPort, workspace, draftSnapshot, t } = this.env
    const prev = this.store.get()
    const entryReady = hostPort !== null && moyuLeaseFacesReady(hostPort) && workspace.available
    const boundWorkspace = entryReady
      ? (workspace.options.find((option) => option.workspaceId === workspace.boundId) ?? null)
      : null
    const composerReady = entryReady && draftSnapshot.status === 'ready'
    const hasDraftContent =
      draftSnapshot.draft.trim() !== '' || draftSnapshot.attachmentIds.length > 0 || draftSnapshot.claim !== undefined
    const draftLocked = hasDraftContent || draftSnapshot.status === 'accepted' || draftSnapshot.status === 'conflict'
    const uploadsPending = draftSnapshot.attachments.some((attachment) => {
      const upload = draftSnapshot.uploads[attachment.id]
      return upload?.status === 'uploading' || upload?.status === 'error'
    })
    const draftActx =
      hostPort?.sessions === undefined || draftSnapshot.sessionId === null
        ? null
        : (hostPort.sessions.scope(draftSnapshot.sessionId) ?? null)
    let commandController: MoyuInputTriggerController | null = null
    if (hostPort?.inputTriggers !== undefined && draftActx !== null) {
      try {
        commandController = hostPort.inputTriggers.sessionOf(draftActx)
      } catch {
        commandController = null
      }
    }
    let popupController: MoyuPopupController | null = null
    if (hostPort?.commandUi !== undefined && draftActx !== null) {
      try {
        popupController = hostPort.commandUi.popupFor(draftActx)
      } catch {
        popupController = null
      }
    }
    const popupNav = popupNavOf(popupController)

    let presetChoice = prev.presetChoice
    const catalogFor = (choice: string | null): MoyuLaunchCatalog => {
      const key = `${this.catalogRevision}|${hostPort?.modeSettings?.developerTools ?? 'x'}|${hostPort?.modeSettings?.chatEnabled ?? 'x'}|${hostPort?.modeSettings?.legacyEnabled ?? 'x'}|${choice ?? 'x'}`
      if (key === this.derivedCatalogKey && this.derivedTranslate === t) return this.derivedCatalog
      const nextCatalog = deriveCatalog(this.rawCatalog, hostPort, choice)
      this.derivedCatalogKey = key
      this.derivedCatalog = nextCatalog
      this.derivedGroups = modelRouteGroups(nextCatalog, t)
      this.derivedTranslate = t
      return nextCatalog
    }
    let catalog = catalogFor(presetChoice)
    const { sessionId, sessionPreset } = draftSnapshot
    const sessionModes = catalog.presets?.[0]?.sessionMode
    const actual = sessionPreset ?? (this.composed?.sessionId === sessionId ? this.composed.id : null)
    const unknownMode = sessionModes && sessionId !== null && actual === null
    let chosenPreset = presetById(catalog, presetChoice)
    if (presetChoice !== null && catalog.presets !== null && chosenPreset === null && !unknownMode) {
      // 切工作区可能已把刚撤下的选择写入空白会话。此时发送前须显式切回可选模式。
      if (actual !== presetChoice) presetChoice = null
      else {
        // 先前的默认项也可能已撤下。在宿主确认新默认项前保留待处理的选择，不猜第一项。
        const fallback = catalog.presets.find((row) => row.isDefault)
        if (fallback !== undefined) presetChoice = fallback.id
      }
      catalog = catalogFor(presetChoice)
      chosenPreset = presetById(catalog, presetChoice)
    }
    const recorded = actual === null ? null : (presetById(catalog, actual) ?? catalog.unavailable?.get(actual))
    const current =
      chosenPreset ??
      recorded ??
      (sessionModes && sessionId !== null
        ? { id: actual ?? '', name: actual ?? t('reader.moyu.launch.chooseMode'), isDefault: false }
        : defaultPresetOf(catalog))
    const currentId = chosenPreset?.id ?? actual ?? current?.id
    const presetRow =
      !catalog.presets?.length || (sessionModes && catalog.presets.length === 1 && catalog.presets[0]?.id === currentId)
        ? null
        : current
    const currentPermission =
      prev.permissionChoice ?? draftSnapshot.sessionPermission ?? catalog.permissions?.defaultPreset ?? null
    const permission = permissionByValue(catalog, currentPermission)
    // custom 等派生状态不在可选目录中，仍须展示当前值，让用户能切回只读。
    const permissionRow =
      permission ??
      (catalog.permissions !== null && currentPermission !== null
        ? { value: currentPermission, name: currentPermission }
        : null)
    const effectiveModelSelection = prev.modelChoice ?? draftSnapshot.sessionModel
    const modelRow = modelRouteOf(catalog, effectiveModelSelection) ?? defaultModelRoute(catalog)
    const modelGroups = this.derivedGroups
    const effectiveEffort = effectiveModelSelection?.reasoningEffort ?? modelRow?.defaultEffort
    const effortChoices = effortChoicesOf(modelRow, t)
    const effortLabel = effortLabelOf(modelRow, effectiveEffort, t)

    this.store.set({
      hostPort,
      workspace,
      draftSnapshot,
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
      presetChoice,
      permissionChoice: prev.permissionChoice,
      modelChoice: prev.modelChoice,
      permissionConfirm: prev.permissionConfirm,
      permissionAck: prev.permissionAck,
      launching: prev.launching,
      launchCatalog: catalog,
      selectedPresetId: chosenPreset?.id,
      presetRow,
      permissionRow,
      modelRow,
      modelGroups,
      effectiveEffort,
      effortChoices,
      effortLabel,
    })
  }

  /** 当前发射参数校验与决策（发射按钮与进程内单测共用）。 */
  launchChoicesOf(): MoyuLaunchChoices | { error: string } | undefined {
    const state = this.state
    const catalog = state.launchCatalog
    const chosenPreset = presetById(catalog, state.presetChoice)
    const { sessionId, sessionPreset } = this.env.draftSnapshot
    const sessionModes = catalog.presets?.[0]?.sessionMode
    const actual = sessionPreset ?? (this.composed?.sessionId === sessionId ? this.composed.id : null)
    const unknownMode = sessionModes && sessionId !== null && actual === null
    const choices: MoyuLaunchChoices = {}
    if (chosenPreset === null && (state.presetChoice !== null || unknownMode))
      return { error: this.env.t('reader.moyu.launch.err.modeUnavailable') }
    if (chosenPreset !== null) choices.agentPreset = chosenPreset.id
    if (state.permissionChoice !== null) {
      const permission = permissionByValue(catalog, state.permissionChoice)
      if (permission === null || !isPermissionSelectable(permission))
        return { error: this.env.t('reader.moyu.launch.err.accessUnavailable') }
      choices.permission = state.permissionChoice
    }
    if (state.modelChoice !== null && modelRouteOf(catalog, state.modelChoice) !== null) {
      const route = state.modelChoice
      choices.model = {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      }
    }
    return choices.agentPreset === undefined && choices.permission === undefined && choices.model === undefined
      ? undefined
      : choices
  }

  selectPreset(id: string | null): void {
    this.patchChoice({ presetChoice: id })
  }

  selectModel(selection: MoyuModelSelection | null): void {
    this.patchChoice({ modelChoice: selection })
  }

  clearModelSelection(): void {
    if (this.state.modelChoice === null) return
    this.patchChoice({ modelChoice: null })
  }

  clearPermissionSelection(): void {
    if (this.state.permissionChoice === null) return
    this.patchChoice({ permissionChoice: null })
  }

  /** 访问模式点选：不可选直接忽略；危险档位先进风险确认，普通档立即落选择。 */
  pickPermission(option: MoyuPermissionOption): void {
    if (!isPermissionSelectable(option)) return
    this.env.shell.closeMenu()
    if (MOYU_DANGEROUS_PERMISSIONS.includes(option.value)) {
      this.store.set({ permissionAck: false, permissionConfirm: option })
      return
    }
    this.patchChoice({ permissionChoice: option.value, permissionConfirm: null, permissionAck: false })
  }

  markPermissionAcknowledged(ack: boolean): void {
    if (this.state.permissionAck === ack) return
    this.store.set({ permissionAck: ack })
  }

  confirmPermission(): void {
    const option = this.state.permissionConfirm
    if (option === null || !this.state.permissionAck) return
    this.patchChoice({ permissionChoice: option.value, permissionConfirm: null, permissionAck: false })
  }

  cancelPermission(): void {
    if (this.state.permissionConfirm === null && !this.state.permissionAck) return
    this.store.set({ permissionConfirm: null, permissionAck: false })
  }

  private patchChoice(
    patch: Partial<
      Pick<
        MoyuComposerState,
        'presetChoice' | 'permissionChoice' | 'modelChoice' | 'permissionConfirm' | 'permissionAck'
      >
    >,
  ): void {
    this.store.set(patch)
    this.publish()
  }

  selectWorkspace(option: MoyuWorkspaceOption): void {
    if (this.state.draftLocked) {
      this.env.shell.showToast(this.env.t('reader.moyu.draft.busy'))
      return
    }
    bindMoyuWorkspace(option.workspaceId)
    this.env.shell.closeMenu()
  }

  async submit(): Promise<void> {
    const { hostPort, t } = this.env
    const state = this.state
    if (hostPort === null || !state.composerReady || this.submitting) return
    if (!state.hasDraftContent) return
    if (state.boundWorkspace === null) {
      this.env.shell.openMenu('workspace')
      this.env.shell.showToast(t('reader.moyu.workspace.needChoose'))
      return
    }
    const choices = this.launchChoicesOf()
    if (choices !== undefined && 'error' in choices) {
      this.env.shell.showToast(choices.error)
      return
    }
    this.submitting = true
    this.store.set({ launching: true })
    try {
      const outcome = await submitMoyuDraft(hostPort, choices, t)
      if (outcome.kind === 'submitted' || outcome.kind === 'accepted') {
        this.store.set({ presetChoice: null, permissionChoice: null, modelChoice: null })
        this.publish()
        if (outcome.kind === 'accepted' && outcome.message !== null) this.env.shell.showToast(outcome.message)
      } else if (outcome.kind === 'retained' && outcome.message !== null) {
        this.env.shell.showToast(outcome.message)
      }
    } catch (cause: unknown) {
      this.env.shell.showToast(cause instanceof Error ? cause.message : String(cause))
    } finally {
      this.submitting = false
      this.store.set({ launching: false })
    }
  }

  copyPath(path: string): void {
    const { t } = this.env
    void copyText(path).then((copied) => {
      this.env.shell.showToast(t(copied ? 'reader.moyu.pathCopied' : 'reader.moyu.copyFailed', { path }))
    })
  }

  addFiles(files: readonly File[]): void {
    const { t } = this.env
    void addMoyuDraftFiles(files).then((accepted) => {
      if (!accepted) this.env.shell.showToast(t('reader.moyu.draft.uploadFailed'))
    })
  }

  insertCurrentChapterRef(): void {
    const { t, title, toc, currentChapter } = this.env
    const draft = this.state.draftSnapshot.draft
    const rawName = toc?.[currentChapter]?.name ?? ''
    const chapter = displayChapterTitle(rawName, currentChapter, t)
    const snippet = t('reader.moyu.bookRefSnippet', { title, chapter })
    const next = draft === '' ? snippet : `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${snippet}`
    if (!setMoyuDraftText(next)) this.env.shell.showToast(t('reader.moyu.draft.chipPartial'))
    this.state.commandController?.dismiss()
    this.env.shell.closeMenu()
    window.requestAnimationFrame(() => this.inputRef.current?.focus())
  }

  hasOverlay(): boolean {
    const state = this.state
    return (
      state.commandController?.menu.getSnapshot().open === true ||
      state.popupController?.state.getSnapshot().open === true
    )
  }

  dismissOverlays(): void {
    const state = this.state
    if (state.popupController?.state.getSnapshot().open === true) state.popupController.dismiss({ focusComposer: true })
    else state.commandController?.dismiss()
  }
}

/** 输入域桥：订阅宿主端口 / 工作区 / 草稿三个外部 store，把新快照同步给模块（只重渲宿主桥自身）。 */
export function useMoyuComposerBridge(
  session: MoyuComposerSession,
  env: Omit<MoyuComposerEnv, 'hostPort' | 'workspace' | 'draftSnapshot'>,
): void {
  const hostPort = useStore(moyuHostStore).port
  const workspace = useStore(moyuWorkspaceStore)
  const draftSnapshot = useStore(moyuDraftStore)
  const composerState = useStore(session.store)

  useEffect(() => {
    session.refreshHostPort()
  }, [session])

  useEffect(() => {
    if (hostPort === null) return
    return session.watchWorkspaces(hostPort)
  }, [session, hostPort])

  useEffect(() => session.startCatalog(hostPort), [session, hostPort])

  useIsomorphicLayoutEffect(() => {
    session.sync({ ...env, hostPort, workspace, draftSnapshot })
  }, [session, env, hostPort, workspace, draftSnapshot])

  const entryReady = hostPort !== null && moyuLeaseFacesReady(hostPort) && workspace.available
  const boundWorkspace = entryReady
    ? (workspace.options.find((option) => option.workspaceId === workspace.boundId) ?? null)
    : null
  const boundWorkspaceId = boundWorkspace?.workspaceId
  const boundWorkspacePath = boundWorkspace?.path
  useEffect(() => {
    if (hostPort === null || boundWorkspaceId === undefined) return
    session.bindDraft()
  }, [session, hostPort, boundWorkspaceId, boundWorkspacePath])

  const sessionId = draftSnapshot.sessionId
  const sessionPreset = draftSnapshot.sessionPreset
  const sessionModes = composerState.launchCatalog.presets?.[0]?.sessionMode
  const presets = composerState.launchCatalog.presets
  useEffect(() => {
    if (hostPort === null || !sessionModes || sessionId === null || sessionPreset !== null) return
    let alive = true
    void session.loadComposed(hostPort, sessionId).then((id) => {
      if (alive) session.setComposed(sessionId, id)
    })
    return () => {
      alive = false
    }
  }, [session, hostPort, sessionModes, sessionId, sessionPreset, presets])

  // 菜单收起条件不反应式地写回外壳；只在输入域显示状态真正变化时同步。
  useEffect(() => {
    if (composerState.presetRow !== null) return
    env.shell.closePresetMenuIfHidden()
  }, [composerState.presetRow, env.shell])
}
