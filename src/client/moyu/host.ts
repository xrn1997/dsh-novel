/**
 * 摸鱼工作区会话草稿的宿主接入层：把宿主公开服务面收成一个可选注入的窄口。
 * 只负责列工作区、读输入/附件/命令服务与导航面；会话租约和提交编排住 `draft.ts`。
 *
 * 顶层面全走 `ctx.get`：cordis 跟踪器对属性访问执行注入门禁，`ctx.<service>` 对未 inject 的
 * 服务直接抛，会把整个 client fiber（含侧栏入口）带走；`get` 是「无注入要求」的读法。
 * 例外是 `remote.*` 命名空间（三项发射目录）：嵌套属性同样受门禁，只能按名做**可选注入**
 * （`watchMoyuLaunchFaces` 的 `ctx.inject`），就绪/退场时增量并进端口。
 * （`tests/client/host-inject-guard.test.ts` 钉住这两条读法。）
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  ComposerAttachment,
  DraftAttachmentId,
  DraftFileUploads,
  DraftInitializationOptions,
  DraftInitializationResult,
  InputState,
  TokenSpan,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ArbitrateKey, ArbitrateOutcome, InputTriggerCrumb, MenuState } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { ls } from '../app/util.js'

/** 会话身份：宿主 `connectWorkspace` 的返回值即精确 Session id。 */
export type MoyuSessionId = Awaited<ReturnType<UiWorkspace['connectWorkspace']>>

export interface MoyuSessionInput {
  readonly state: {
    getSnapshot(): InputState
    subscribe(listener: () => void): () => void
  }
  setDraft(text: string): void
  addAttachments(ids: readonly DraftAttachmentId[]): boolean
  removeAttachment(id: DraftAttachmentId): boolean
  submit(mode?: 'queue' | 'steer', source?: 'click' | 'enter'): void
}

export interface MoyuSessionInputResolver {
  for(actx: Context): MoyuSessionInput
  requestDraftInitialization(binding: SessionBinding, options: DraftInitializationOptions): DraftInitializationResult
}

export interface MoyuConversationPort {
  readonly input: MoyuSessionInputResolver
  createDrafts(sessionId: MoyuSessionId, files: readonly File[], uploadImages: boolean): readonly ComposerAttachment[]
  readonly fileUploads: {
    getSnapshot(): DraftFileUploads
    subscribe(listener: () => void): () => void
  }
  retryFileUpload(sessionId: MoyuSessionId, id: DraftAttachmentId): void
  releaseDraftAttachment(id: DraftAttachmentId): void
}

export interface MoyuSnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface MoyuInputTriggerHit {
  trigger: '/' | '@'
  query: string
  quoted: boolean
  position: 'leading' | 'inline'
  span: TokenSpan
}

export interface MoyuInputTriggerController {
  readonly menu: MoyuSnapshotSource<MenuState>
  readonly headers: MoyuSnapshotSource<ReadonlyMap<string, readonly InputTriggerCrumb[]>>
  /** 热词表（`/` 与 `@` 认得的名字）：草稿里纯文本 token 的着色依据。
   *  这是宿主的冻结面（会话侧输入触发器的快照 store），不是草稿输入机的私有字段。 */
  readonly lexicon: MoyuSnapshotSource<ReadonlyMap<'/' | '@', readonly string[]>>
  toggleSource(source: string, hit: MoyuInputTriggerHit): void
  pick(source: string, index: number, action?: 'pick' | 'drill'): void
  pickCrumb(source: string, index: number): void
  hover(source: string, index: number): void
  dismiss(): void
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome
  onSpace?(): boolean
}

export interface MoyuPopupController {
  readonly state: MoyuSnapshotSource<PopupState>
  setSearch(search: string): void
  move(direction: 1 | -1): void
  highlight(index: number): void
  select(index: number): Promise<void>
  acknowledge(acknowledged: boolean): void
  cancelConfirmation(): void
  confirm(): Promise<void>
  retry(): void
  dismiss(options?: { focusComposer?: boolean }): void
}

export interface MoyuInputTriggersPort {
  sessionOf(actx: Context): MoyuInputTriggerController
}

export interface MoyuCommandUiPort {
  popupFor(actx: Context): MoyuPopupController
}

/** 宿主公开服务面的可注入窄口；每格都可缺席（旧代宿主 / 受限 Peer）。 */
export interface MoyuHostPort {
  /** 会话面：获取已打开会话的 scoped Context 或 binding。 */
  sessions?: ISessions | undefined
  /** 工作区枚举面（工作区选择器的数据源）。 */
  workspaces?: IWorkspaces | undefined
  /** 会话输入与附件注册表面。 */
  conversation?: MoyuConversationPort | undefined
  /** 输入触发器：`/`、`@` 与程序化 command source。 */
  inputTriggers?: MoyuInputTriggersPort | undefined
  /** 命令 popup 控制器。 */
  commandUi?: MoyuCommandUiPort | undefined
  /** 工作区入口：隐藏连接空白会话与精确导航。 */
  uiWorkspace?: Pick<UiWorkspace, 'connectWorkspace' | 'openSession'> | undefined
  /** Agent 预设目录与空白会话预设切换。 */
  agentPresets?: {
    list(): Promise<MoyuRemoteOutcome<unknown>>
    select(sessionId: MoyuSessionId, preset: string): Promise<MoyuRemoteOutcome<unknown>>
  } | undefined
  /** 访问模式目录（发射台权限 chip 的数据源）。 */
  permissionPresets?: { catalog(): Promise<MoyuRemoteOutcome<unknown>> } | undefined
  /** 会话域远端（模型目录与模型选择；发射台模型 chip 与发射时的模型应用）。 */
  sessionRemote?: {
    modelCatalog(): Promise<MoyuRemoteOutcome<unknown>>
    selectModel(request: {
      sessionId: MoyuSessionId
      provider: string
      model: string
      reasoningEffort?: string
    }): Promise<MoyuRemoteOutcome<unknown>>
  } | undefined
  /** 「浏览更多插件」的导航面（可选、可缺席；Discover tab 无公开动词）。 */
  pluginNavigation?: { openList(): void } | undefined
}

export type MoyuRemoteOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

interface MoyuPresetFace {
  list(): Promise<MoyuRemoteOutcome<unknown>>
  select(sessionId: MoyuSessionId, preset: string): Promise<MoyuRemoteOutcome<unknown>>
}

interface MoyuPermissionFace { catalog(): Promise<MoyuRemoteOutcome<unknown>> }
interface MoyuSessionRemoteFace {
  modelCatalog(): Promise<MoyuRemoteOutcome<unknown>>
  selectModel(request: {
    sessionId: MoyuSessionId
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<MoyuRemoteOutcome<unknown>>
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    novelMoyu: unknown
  }
}

/** 从插件 fiber 的 ctx 读出窄口：全部走 `ctx.get` 可选读法，服务缺席留 undefined。
 *  三项发射目录（`remote.*` 命名空间）不在这里读：宿主对命名空间做**嵌套注入门禁**，
 *  `ctx.get('remote')` 后再取子命名空间会抛 "without inject"——它们走 `watchMoyuLaunchFaces`。 */
export function moyuHostPortOf(ctx: Context): MoyuHostPort {
  const c = ctx as unknown as { get(name: string): unknown }
  const read = (name: string): unknown => {
    try {
      return c.get(name)
    } catch {
      // cordis 对缺席服务的读法各代不一：拿不到就当缺席，不炸面板（降级留痕＝对应能力隐藏）。
      return undefined
    }
  }
  return {
    sessions: read('sessions') as ISessions | undefined,
    workspaces: read('workspaces') as IWorkspaces | undefined,
    conversation: read('conversation') as MoyuConversationPort | undefined,
    inputTriggers: read('inputTriggers') as MoyuInputTriggersPort | undefined,
    commandUi: read('commandUi') as MoyuCommandUiPort | undefined,
    uiWorkspace: read('uiWorkspace') as Pick<UiWorkspace, 'connectWorkspace' | 'openSession'> | undefined,
    pluginNavigation: read('pluginNavigation') as { openList(): void } | undefined,
  }
}

/** 顶层宿主服务也按名可选注入：晚到并入、退场摘除，不依赖舞台挂载时的一次性快照。 */
export function watchMoyuHostServices(ctx: Context, reread: () => MoyuHostPort): void {
  const faces = ['sessions', 'workspaces', 'conversation', 'inputTriggers', 'commandUi', 'uiWorkspace', 'pluginNavigation'] as const
  for (const name of faces) {
    ctx.inject([name], () => {
      const next = reread()
      patchMoyuHostPort({ [name]: next[name] })
      return () => patchMoyuHostPort({ [name]: undefined })
    })
  }
}

/** 把一格发射目录并进端口（晚到的命名空间 / 摘除都走这里）；端口尚未挂口时忽略。 */
export function patchMoyuHostPort(patch: Partial<MoyuHostPort>): void {
  const current = moyuHostStore.get().port
  if (current === null) return
  moyuHostStore.set({ port: { ...current, ...patch } })
}

/**
 * 可选订阅三项宿主新会话目录（Agent 预设 / 访问模式 / 模型）：`ctx.inject` 对缺席服务只挂起
 * 不抛错，服务到达时把命名空间的窄面并进端口、随服务退场而摘除——`ctx.get('remote')` 再取
 * 子命名空间会被注入门禁拦下（`tests/client/host-inject-guard.test.ts` 钉住）。
 * 注入 fiber 是插件 fiber 的子代，插件拆除时自动收口。
 */
export function watchMoyuLaunchFaces(ctx: Context): void {
  // 根 `remote` 与具体命名空间都要注入：宿主的 tracker 对「先 remote 再取子命名空间」逐层核注入名。
  // 各代 tracker 的回调时机不一（宽松代可能在缺席时就发）：与 `read()` 同一条纪律——拿不到就当
  // 缺席静默跳过，不抛、不误报接入失败（抛了会把 draft 生命周期一起带走）。
  ctx.inject(['remote', 'remote.agentPresets'], (scope) => {
    const face = (scope as unknown as { remote?: { agentPresets?: MoyuPresetFace } }).remote?.agentPresets
    if (face === undefined) return
    patchMoyuHostPort({ agentPresets: { list: () => face.list(), select: (sessionId, preset) => face.select(sessionId, preset) } })
    return () => patchMoyuHostPort({ agentPresets: undefined })
  })
  ctx.inject(['remote', 'remote.permissionPresets'], (scope) => {
    const face = (scope as unknown as { remote?: { permissionPresets?: MoyuPermissionFace } }).remote?.permissionPresets
    if (face === undefined) return
    patchMoyuHostPort({ permissionPresets: { catalog: () => face.catalog() } })
    return () => patchMoyuHostPort({ permissionPresets: undefined })
  })
  ctx.inject(['remote', 'remote.session'], (scope) => {
    const face = (scope as unknown as { remote?: { session?: MoyuSessionRemoteFace } }).remote?.session
    if (face === undefined) return
    patchMoyuHostPort({
      sessionRemote: {
        modelCatalog: () => face.modelCatalog(),
        selectModel: (request) => face.selectModel(request),
      },
    })
    return () => patchMoyuHostPort({ sessionRemote: undefined })
  })
}

/* ── 模块级活口（常驻面跨面板卸载存活）────────────────────────────────────── */

export const moyuHostStore: Store<{
  port: MoyuHostPort | null
  /** apply 时点快照会漏掉「服务晚到」的格子；舞台挂载时用这个读取器重取一次。 */
  reread: (() => MoyuHostPort) | null
}> = createStore<{ port: MoyuHostPort | null; reread: (() => MoyuHostPort) | null }>({ port: null, reread: null })

/** 把宿主窄口挂进模块级活口；`reread` 供舞台挂载时重取（服务在 apply 之后才注册是常态）。 */
export function attachMoyuHost(port: MoyuHostPort, reread?: () => MoyuHostPort): () => void {
  const read = reread ?? null
  moyuHostStore.set({ port, reread: read })
  return () => {
    // 有重取器时以它认所有权（重取后端口已换代）；没有时按端口身份认。
    const current = moyuHostStore.get()
    const owned = read === null ? current.port === port : current.reread === read
    if (owned) moyuHostStore.set({ port: null, reread: null })
    workspacesWatching?.()
    workspacesWatching = null
  }
}

/** 重取宿主端口：摸鱼舞台挂载时调用——apply 时点快照缺的服务若晚到，不重取就永久缺格。
 *  三项发射目录是分面注入的增量，重取只换顶层面、原样保留（不能把它们冲掉）。 */
export function refreshMoyuHostPort(): void {
  const { reread, port } = moyuHostStore.get()
  if (reread === null) return
  const next = reread()
  if (port === null) {
    moyuHostStore.set({ port: next })
    return
  }
  moyuHostStore.set({
    port: {
      ...next,
      ...port.agentPresets === undefined ? {} : { agentPresets: port.agentPresets },
      ...port.permissionPresets === undefined ? {} : { permissionPresets: port.permissionPresets },
      ...port.sessionRemote === undefined ? {} : { sessionRemote: port.sessionRemote },
    },
  })
}

/* ── 工作区选择器的数据面 ──────────────────────────────────────────────────── */

export interface MoyuWorkspaceOption {
  workspaceId: string
  title: string
}

export interface MoyuWorkspaceState {
  /** 工作区服务是否在场（缺席＝选择器隐藏，发射台进入不可用态）。 */
  available: boolean
  options: MoyuWorkspaceOption[]
  /** 选中的工作区 id（发射目标，持久化）；null＝还没选过。 */
  boundId: string | null
}

export const moyuWorkspaceStore: Store<MoyuWorkspaceState> = createStore<MoyuWorkspaceState>({
  available: false,
  options: [],
  boundId: null,
})

/** 选择持久化键（localStorage，读写都包 try：配额 / 无痕不打扰使用）。 */
const WORKSPACE_BIND_KEY = 'novel.moyu.workspace'

function loadBoundWorkspaceId(): string | null {
  return ls.getItem(WORKSPACE_BIND_KEY)
}

/** 启动时恢复选择（存的是宿主 uuid）；是否仍有效由枚举面第一次投影裁决，不在这里猜。 */
export function restoreMoyuWorkspaceBinding(): void {
  const boundId = loadBoundWorkspaceId()
  if (boundId !== null) moyuWorkspaceStore.set({ boundId })
}

function persistWorkspaceBinding(workspaceId: string | null): void {
  if (workspaceId === null) ls.removeItem(WORKSPACE_BIND_KEY)
  else ls.setItem(WORKSPACE_BIND_KEY, workspaceId)
}

/** 记住选中的工作区（写盘 + 推 store）；选工作区本身不切屏，租约建立与发送导航归 `draft.ts`。 */
export function bindMoyuWorkspace(workspaceId: string | null): void {
  moyuWorkspaceStore.set({ boundId: workspaceId })
  persistWorkspaceBinding(workspaceId)
}

let workspacesWatching: (() => void) | null = null

/** 订阅工作区枚举面并投影 `{workspaceId, title}` 行；服务缺席＝隐藏。返回退订句柄。 */
export function refreshMoyuWorkspaces(port: MoyuHostPort): () => void {
  workspacesWatching?.()
  workspacesWatching = null
  const source = port.workspaces?.list
  if (source === undefined) {
    // 工作区枚举面缺席（旧代宿主 / 受限 Peer）：选择器隐藏，**不动**用户持久化的选择——「问不到」
    // 不等于「那个工作区没了」，能力回来时选择还在（与下面快照认不出的降级同一口径）。
    moyuWorkspaceStore.set({ available: false, options: [] })
    return () => undefined
  }
  /** 选择即投影：枚举面里不再有的工作区把选择收敛为 null。
   *  **只信权威快照**（phase=ready）：首帧 list 是空 loading 快照，拿它裁决会把用户持久化的选择误删。
   *  快照形状认不出（旧代宿主 / 畸形）也按「这一格降级」处理：隐藏选择器、不清用户的选择。 */
  const project = (): void => {
    try {
      const snapshot: unknown = source.getSnapshot()
      const shape = typeof snapshot === 'object' && snapshot !== null
        ? snapshot as { phase?: unknown; items?: unknown }
        : null
      if (shape === null || !Array.isArray(shape.items)) {
        moyuWorkspaceStore.set({ available: false, options: [] })
        return
      }
      const ready = shape.phase === 'ready'
      const options: MoyuWorkspaceOption[] = ready
        ? shape.items.flatMap((item) => {
          const row = typeof item === 'object' && item !== null
            ? item as { workspaceId?: unknown; title?: unknown }
            : null
          return row !== null && typeof row.title === 'string' && typeof row.workspaceId === 'string' && row.workspaceId !== ''
            ? [{ workspaceId: row.workspaceId, title: row.title }]
            : []
        })
        : []
      const boundId = moyuWorkspaceStore.get().boundId
      const nextBound = ready && boundId !== null && !options.some((option) => option.workspaceId === boundId) ? null : boundId
      moyuWorkspaceStore.set(nextBound === boundId ? { available: ready, options } : { available: ready, options, boundId: nextBound })
      if (nextBound !== boundId) persistWorkspaceBinding(null)
    } catch {
      moyuWorkspaceStore.set({ available: false, options: [] })
    }
  }
  project()
  try {
    const stop = source.subscribe(project)
    workspacesWatching = stop
    return stop
  } catch {
    moyuWorkspaceStore.set({ available: false, options: [] })
    return () => undefined
  }
}

/* ── 工作区会话草稿参数 ────────────────────────────────────────────────────── */

/** 首条消息前应用的三项宿主新会话参数（缺位＝沿用宿主缺省）。 */
export interface MoyuLaunchChoices {
  /** 首条消息前经 `remote.agentPresets.select` 应用。 */
  agentPreset?: string
  /** 首条消息前经宿主 `/permission` 指令应用。 */
  permission?: string
  /** 首条消息前经 `remote.session.selectModel` 应用。 */
  model?: { provider: string; model: string; reasoningEffort?: string }
}

/* ── 宿主导航入口 ──────────────────────────────────────────────────────────── */

/** 「浏览更多插件」＝宿主公开导航面 `pluginNavigation.openList()`（只到 Plugins 面板 installed 列表；
 *  Discover tab 无公开动词）。服务缺席＝该行隐藏。 */
export function openPluginList(port: MoyuHostPort): boolean {
  const face = port.pluginNavigation
  if (face === undefined) return false
  face.openList()
  return true
}

/** 测试收口：清空活口与 store（宿主拆 fiber 时由 attach 句柄收口，这里给用例一个干净起点）。 */
export function resetMoyuHostForTests(): void {
  workspacesWatching?.()
  workspacesWatching = null
  moyuHostStore.set({ port: null, reread: null })
  moyuWorkspaceStore.set({ available: false, options: [], boundId: null })
}
