/**
 * 摸鱼工作区会话草稿的宿主接入层：把宿主公开服务面收成一个可选注入的窄口。
 * 只负责列工作区、读输入/附件/命令服务与导航面；会话租约和提交编排住 `draft.ts`。
 *
 * 顶层面全走 `ctx.get`：cordis 跟踪器对属性访问执行注入门禁，`ctx.<service>` 对未 inject 的
 * 服务直接抛，会把整个 client fiber（含侧栏入口）带走；`get` 是「无注入要求」的读法。
 * 例外是 `remote.*` 命名空间（发射台要读的四项目录）：嵌套属性同样受门禁，只能按名做**可选注入**
 * （`watchMoyuLaunchFaces` 的 `ctx.inject`），就绪/退场时增量并进端口。
 * （`tests/client/host-inject-guard.test.ts` 钉住这两条读法。）
 */

import type { Context } from '@deepseek-ai/cordis'
import { injectAssociated } from '@dsh-novel/shared/host-services.js'
import type { AgentContext, ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  ConversationController,
  DraftFileUploads,
  InputState,
  SessionInput,
  SessionInputResolver,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InputTriggerController, InputTriggerCrumb, MenuState } from '@deepseek-ai/dsh-client-input-trigger/client'
import type { PopupSelectController, PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { ls } from '../app/util.js'

/** 会话身份：宿主 `connectWorkspace` 的返回值即精确 Session id。
 *  以 session-controller 的 `SessionId` 为准（两个宿主包各带一份 brand 副本时，类型只在边界转一次）。 */
export type MoyuSessionId = SessionId

/** 宿主快照源（`getSnapshot` + `subscribe`）：本地只读这两个动词，宿主 store 的其余面不借。 */
export interface MoyuSnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/* 窄口策略：**成组动作签名**直接借宿主导出接口（`Pick`，宿主改形时编译期跟手）；
 *  **快照 store 槽**保留本地窄形态——宿主那几个 `SnapshotStore<T>` 来自
 *  `@deepseek-ai/dsh-client-store`（本仓 devDeps 不经手，`tsc skipLibCheck` 下会静默退化成 any），
 *  直接 Pick 等于把整格类型丢掉。动作签名的可赋值性由下面 `_Covered` 断言把住（`ADR-0109`）。 */

/** 会话输入面：动作借宿主 `SessionInput`，state 槽读 `InputState`。 */
export type MoyuSessionInput = Pick<SessionInput, 'setDraft' | 'addAttachments' | 'removeAttachment' | 'submit'> & {
  readonly state: MoyuSnapshotSource<InputState>
}

/** 按会话取输入面的解析器：`requestDraftInitialization` 借宿主签名，`for` 收窄到本地窄面。 */
export type MoyuSessionInputResolver = Pick<SessionInputResolver, 'requestDraftInitialization'> & {
  for(actx: Context): MoyuSessionInput
}

/** 会话草稿与附件注册面：注册动作借宿主 `ConversationController`，上传状态槽读 `DraftFileUploads`。 */
export type MoyuConversationPort = Pick<
  ConversationController,
  'createDrafts' | 'retryFileUpload' | 'releaseDraftAttachment'
> & {
  readonly input: MoyuSessionInputResolver
  readonly fileUploads: MoyuSnapshotSource<DraftFileUploads>
}

/** 输入触发器控制器：选择/裁决动作借宿主签名，三份快照 store 读本地窄形态。 */
export type MoyuInputTriggerController = Pick<
  InputTriggerController,
  'toggleSource' | 'pick' | 'pickCrumb' | 'hover' | 'dismiss' | 'arbitrate'
> & {
  readonly menu: MoyuSnapshotSource<MenuState>
  readonly headers: MoyuSnapshotSource<ReadonlyMap<string, readonly InputTriggerCrumb[]>>
  /** 热词表（`/` 与 `@` 认得的名字）：草稿里纯文本 token 的着色依据。
   *  这是宿主的冻结面（会话侧输入触发器的快照 store），不是草稿输入机的私有字段。 */
  readonly lexicon: MoyuSnapshotSource<ReadonlyMap<'/' | '@', readonly string[]>>
  /** 空格仲裁口：**故意留在本地窄面外**、保持可选——peer 区间覆盖的旧代宿主未必有这颗方法
   *  （`ctx.get` 之外没有能力面核对），调用点用 `?.()` 探测；缺席只是不替宿主仲裁空格，
   *  不许把它写成必选后让每次空格 keydown 抛一次 TypeError。 */
  onSpace?(): boolean
}

/** 命令 popup 控制器：选择与风险确认动作借宿主签名，状态槽读 `PopupState`。 */
export type MoyuPopupController = Pick<
  PopupSelectController,
  'setSearch' | 'move' | 'highlight' | 'select' | 'acknowledge' | 'cancelConfirmation' | 'confirm' | 'retry' | 'dismiss'
> & {
  readonly state: MoyuSnapshotSource<PopupState>
}

export interface MoyuInputTriggersPort {
  sessionOf(actx: Context): MoyuInputTriggerController
}

export interface MoyuCommandUiPort {
  popupFor(actx: Context): MoyuPopupController
}

type Assert<T extends true> = T
/** 编译期闸：宿主公开面必须仍能整体交给我方窄口（动作签名被改坏时这里先红；
 *  快照 store 槽的 `any` 退化不在这四条的射程内——那由本地 `MoyuSnapshotSource` 的读法负责）。 */
type _SessionInputCovered = Assert<
  Pick<SessionInput, 'state' | 'setDraft' | 'addAttachments' | 'removeAttachment' | 'submit'> extends MoyuSessionInput
    ? true
    : false
>
type _ConversationCovered = Assert<
  Pick<
    ConversationController,
    'input' | 'createDrafts' | 'fileUploads' | 'retryFileUpload' | 'releaseDraftAttachment'
  > extends MoyuConversationPort
    ? true
    : false
>
type _InputTriggerCovered = Assert<
  Pick<
    InputTriggerController,
    | 'menu'
    | 'headers'
    | 'lexicon'
    | 'toggleSource'
    | 'pick'
    | 'pickCrumb'
    | 'hover'
    | 'dismiss'
    | 'arbitrate'
    | 'onSpace'
  > extends MoyuInputTriggerController
    ? true
    : false
>
type _PopupCovered = Assert<
  Pick<
    PopupSelectController,
    | 'state'
    | 'setSearch'
    | 'move'
    | 'highlight'
    | 'select'
    | 'acknowledge'
    | 'cancelConfirmation'
    | 'confirm'
    | 'retry'
    | 'dismiss'
  > extends MoyuPopupController
    ? true
    : false
>
export type { _SessionInputCovered, _ConversationCovered, _InputTriggerCovered, _PopupCovered }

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
  agentPresets?: MoyuPresetFace | undefined
  /** 访问模式目录（发射台权限 chip 的数据源）。 */
  permissionPresets?: { catalog(): Promise<MoyuRemoteOutcome<unknown>> } | undefined
  /** 模型目录远端（发射台模型 chip 的数据源）：新宿主目录归 `remote.models`，旧宿主仍是会话域的 `modelCatalog`；模型选择始终归会话域。 */
  modelsRemote?:
    | {
        catalog(): Promise<MoyuRemoteOutcome<unknown>>
      }
    | undefined
  /** 会话域远端（模型选择与发射时的模型应用；旧宿主另有模型目录 `modelCatalog`，见 `modelsRemote`）。 */
  sessionRemote?:
    | {
        modelCatalog?(): Promise<MoyuRemoteOutcome<unknown>>
        selectModel(request: {
          sessionId: MoyuSessionId
          provider: string
          model: string
          reasoningEffort?: string
        }): Promise<MoyuRemoteOutcome<unknown>>
      }
    | undefined
  /** 「浏览更多插件」的导航面（可选、可缺席；Discover tab 无公开动词）。 */
  pluginNavigation?: { openList(): void } | undefined
  /** 旧宿主用开发者工具筛选模式，新宿主单独控制聊天模式与传统模式。 */
  modeSettings?:
    | {
        readonly developerTools?: boolean
        readonly chatEnabled?: boolean | undefined
        readonly legacyEnabled?: boolean | undefined
        subscribe?(listener: (source?: 'view' | 'registry') => void): () => void
      }
    | undefined
}

export type MoyuRemoteOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

interface MoyuPresetFace {
  list(): Promise<MoyuRemoteOutcome<unknown>>
  composed?(sessionId: MoyuSessionId): Promise<MoyuRemoteOutcome<unknown>>
  select(sessionId: MoyuSessionId, preset: string): Promise<MoyuRemoteOutcome<unknown>>
}

interface MoyuPermissionFace {
  catalog(): Promise<MoyuRemoteOutcome<unknown>>
}
interface MoyuModelsFace {
  catalog(): Promise<MoyuRemoteOutcome<unknown>>
}
interface MoyuSessionRemoteFace {
  /** 旧宿主的模型目录口；新宿主把它搬到 `remote.models`。 */
  modelCatalog?(): Promise<MoyuRemoteOutcome<unknown>>
  selectModel(request: {
    sessionId: MoyuSessionId
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<MoyuRemoteOutcome<unknown>>
}

interface ModeForm {
  getSnapshot?():
    | { status?: string; value?: { enabled?: unknown; chatEnabled?: unknown; legacyEnabled?: unknown } }
    | undefined
  subscribe?(listener: () => void): () => void
}

/** 视图开关只在本地生效。传统模式关闭时先按上次名册的 legacyIds 撤下，再重读宿主可选集。 */
function modeSettingsOf(forms: unknown): MoyuHostPort['modeSettings'] {
  const service = forms as { get?(entryId: string): ModeForm | undefined } | undefined
  if (typeof service?.get !== 'function') return undefined
  const tools = service.get('ui-settings')
  const chat = service.get('ui-agent-preset')
  const registry = service.get('agent-preset-registry')
  return {
    get developerTools() {
      return tools?.getSnapshot?.()?.value?.enabled !== false
    },
    get chatEnabled() {
      const snapshot = chat?.getSnapshot?.()
      return snapshot?.status === 'ready' ? snapshot.value?.chatEnabled === true : undefined
    },
    get legacyEnabled() {
      const snapshot = registry?.getSnapshot?.()
      return snapshot?.status === 'ready' && typeof snapshot.value?.legacyEnabled === 'boolean'
        ? snapshot.value.legacyEnabled
        : undefined
    },
    subscribe(listener) {
      const disposers = [
        tools?.subscribe?.(() => listener('view')),
        chat?.subscribe?.(() => listener('view')),
        registry?.subscribe?.(() => listener('registry')),
      ]
      return () => {
        for (const off of disposers) off?.()
      }
    },
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    novelMoyu: unknown
  }
}

/** 读失败已留痕的服务名：失败半径是这一格，但要让人在控制台看见，且不刷屏（每格只报一次）。 */
const readFailuresReported = new Set<string>()

/** 从插件 fiber 的 ctx 读出窄口：全部走 `ctx.get` 可选读法，服务缺席留 undefined。
 *  发射目录（`remote.*` 命名空间）不在这里读：宿主对命名空间做**嵌套注入门禁**，
 *  `ctx.get('remote')` 后再取子命名空间会抛 "without inject"——它们走 `watchMoyuLaunchFaces`。 */
export function moyuHostPortOf(ctx: Context): MoyuHostPort {
  const c = ctx as unknown as { get(name: string): unknown }
  const read = (name: string): unknown => {
    try {
      return c.get(name)
    } catch (cause) {
      // 缺席（拿回 undefined）是正常降级；读失败是另一回事，至少留一次痕、点名服务，说明后果只有这一格：
      // 返回 undefined 仍让整个 client fiber 活着（把「一格降级」升级成「入口消失」才是真事故）。
      if (!readFailuresReported.has(name)) {
        readFailuresReported.add(name)
        console.error(
          `[dsh-novel] moyu host service "${name}" read failed; degrading only this capability (the client fiber stays up)`,
          cause,
        )
      }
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
    modeSettings: modeSettingsOf(read('configForms')),
  }
}

/** 隐藏会话租约的必需宿主面：任一面退场，租约都失去维护者（`ADR-0112` 决定 1 的释放点）。
 *  与 `watchMoyuHostServices` 的注入名同源；`inputTriggers` / `commandUi` / 发射目录缺席只降级对应能力。 */
export const MOYU_LEASE_HOST_SERVICES = ['sessions', 'workspaces', 'conversation', 'uiWorkspace'] as const
export type MoyuLeaseHostService = (typeof MOYU_LEASE_HOST_SERVICES)[number]

/** 租约必需面是否都在场（名单唯一主人是 `MOYU_LEASE_HOST_SERVICES`）：舞台的「可建立草稿」门、
 *  释放触发与绑定入口共用这一条，别再在各处手写字段清单——漏掉 `conversation` 时重绑会覆盖
 *  刚建立的恢复现场。 */
export function moyuLeaseFacesReady(port: MoyuHostPort): boolean {
  return MOYU_LEASE_HOST_SERVICES.every((name) => port[name] !== undefined)
}

/** 会话投影面（宿主 `session.projections.faceOf(name)` 的窄镜像）：只读快照 + 订阅。 */
export interface MoyuProjectionFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

/** 读会话投影面：形状不认 / 宿主版本不含该面 → null（这一格降级，不抛）。 */
export function readSessionFace(session: unknown, name: string): MoyuProjectionFace | null {
  try {
    const face = (
      session as { projections?: { faceOf?(key: string): MoyuProjectionFace } } | undefined
    )?.projections?.faceOf?.(name)
    return face !== undefined && typeof face.getSnapshot === 'function' && typeof face.subscribe === 'function'
      ? face
      : null
  } catch {
    return null
  }
}

type MoyuSessionCommandResult = { ok: true; value: { matched: boolean } } | { ok: false; error: { message: string } }

/** 会话对象上的宿主命令入口（`/permission …`、`/plan off`）：旧宿主 / 未绑定对象没有该方法 → undefined。 */
export function sessionCommandOf(session: unknown): ((line: string) => Promise<MoyuSessionCommandResult>) | undefined {
  const candidate = (session as { command?: unknown } | null | undefined)?.command
  return typeof candidate === 'function'
    ? (candidate as (this: unknown, line: string) => Promise<MoyuSessionCommandResult>).bind(session)
    : undefined
}

/** 宿主编辑器事件总线（`AgentContext.bail`）：缺席按未受理处理（旧宿主 / 夹具没有这个面）。 */
export function bailMoyuInputEvent(actx: AgentContext, event: string, payload: unknown): boolean {
  const host = actx as unknown as { bail?: (subject: AgentContext, event: string, payload: unknown) => unknown }
  const bail = host.bail
  if (typeof bail !== 'function') return false
  return bail.call(actx, actx, event, payload) === true
}

/** 编译期闸：租约必需面必须是窄口上的格子（拼错服务名或改端口字段当场红）。 */
type _LeaseFacesCovered = Assert<MoyuLeaseHostService extends keyof MoyuHostPort ? true : false>
export type { _LeaseFacesCovered }

/** 顶层宿主服务也按名可选注入：晚到并入、退场摘除，不依赖舞台挂载时的一次性快照。
 *  必需面退场的后果（租约失去维护者）由 `draft.ts` 的生命周期订阅端口 store 判定——端口一变即重判
 *  `moyuLeaseFacesReady`，这里不另发广播。 */
export function watchMoyuHostServices(ctx: Context, reread: () => MoyuHostPort): void {
  const faces = [
    'sessions',
    'workspaces',
    'conversation',
    'inputTriggers',
    'commandUi',
    'uiWorkspace',
    'pluginNavigation',
  ] as const
  for (const name of faces) {
    ctx.inject([name], () => {
      const next = reread()
      patchMoyuHostPort({ [name]: next[name] })
      return () => {
        patchMoyuHostPort({ [name]: undefined })
      }
    })
  }
  // 会话模式偏好来自 configForms，跟随设置服务晚到、卸载与替换。
  ctx.inject(['configForms'], () => {
    patchMoyuHostPort({ modeSettings: reread().modeSettings })
    return () => patchMoyuHostPort({ modeSettings: undefined })
  })
}

/** 把一格发射目录并进端口（晚到的命名空间 / 摘除都走这里）；端口尚未挂口时忽略。 */
export function patchMoyuHostPort(patch: Partial<MoyuHostPort>): void {
  const current = moyuHostStore.get().port
  if (current === null) return
  moyuHostStore.set({ port: { ...current, ...patch } })
}

/**
 * 可选订阅四项宿主新会话目录（Agent 预设 / 访问模式 / 模型目录 / 会话域）：`ctx.inject` 对缺席服务只挂起
 * 不抛错，服务到达时把命名空间的窄面并进端口、随服务退场而摘除——`ctx.get('remote')` 再取
 * 子命名空间会被注入门禁拦下（`tests/client/host-inject-guard.test.ts` 钉住）。
 * 注入 fiber 是插件 fiber 的子代，插件拆除时自动收口。
 */
export function watchMoyuLaunchFaces(ctx: Context): void {
  // 根 `remote` 与具体命名空间都要注入：宿主的 tracker 对「先 remote 再取子命名空间」逐层核注入名。
  // 各代 tracker 的回调时机不一（宽松代可能在缺席时就发）：与 `read()` 同一条纪律——拿不到就当
  // 缺席静默跳过，不抛、不误报接入失败（抛了会把 draft 生命周期一起带走）。
  injectAssociated(ctx, 'remote:agentPresets', (scope) => {
    const face = (scope as unknown as { remote?: { agentPresets?: MoyuPresetFace } }).remote?.agentPresets
    if (face === undefined) return
    patchMoyuHostPort({ agentPresets: face })
    return () => patchMoyuHostPort({ agentPresets: undefined })
  })
  injectAssociated(ctx, 'remote:permissionPresets', (scope) => {
    const face = (scope as unknown as { remote?: { permissionPresets?: MoyuPermissionFace } }).remote?.permissionPresets
    if (face === undefined) return
    patchMoyuHostPort({ permissionPresets: { catalog: () => face.catalog() } })
    return () => patchMoyuHostPort({ permissionPresets: undefined })
  })
  // 模型目录住在 `remote.models`（由设置控制器的 ModelController 发布）：
  // 与其余目录同一条可选注入纪律，缺席只让模型 chip 隐藏。
  injectAssociated(ctx, 'remote:models', (scope) => {
    const face = (scope as unknown as { remote?: { models?: MoyuModelsFace } }).remote?.models
    if (face === undefined) return
    patchMoyuHostPort({ modelsRemote: { catalog: () => face.catalog() } })
    return () => patchMoyuHostPort({ modelsRemote: undefined })
  })
  injectAssociated(ctx, 'remote:session', (scope) => {
    const face = (scope as unknown as { remote?: { session?: MoyuSessionRemoteFace } }).remote?.session
    if (face === undefined) return
    // 旧宿主（`remote.models` 未落地）的模型目录仍挂在会话域：留着这条桥，模型 chip 不因换代消失。
    // 显式 bind：目录口跟着它所属的服务实例走，调用点不会把 `this` 丢掉。
    const legacyCatalog = face.modelCatalog?.bind(face)
    patchMoyuHostPort({
      sessionRemote: {
        ...(legacyCatalog === undefined ? {} : { modelCatalog: () => legacyCatalog() }),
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
 *  四项发射目录是分面注入的增量，重取只换顶层面、原样保留（不能把它们冲掉）。 */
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
      ...(port.agentPresets === undefined ? {} : { agentPresets: port.agentPresets }),
      ...(port.permissionPresets === undefined ? {} : { permissionPresets: port.permissionPresets }),
      ...(port.modelsRemote === undefined ? {} : { modelsRemote: port.modelsRemote }),
      ...(port.sessionRemote === undefined ? {} : { sessionRemote: port.sessionRemote }),
    },
  })
}

/* ── 工作区选择器的数据面 ──────────────────────────────────────────────────── */

export interface MoyuWorkspaceOption {
  workspaceId: string
  title: string
  /** 工作区默认环境的主目录（0.4+ 优先读 `workspaces.environments`，旧宿主读 `WorkspaceView.path`）。 */
  path?: string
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

interface MoyuEnvironmentsSource {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

/** 从 0.4+ 宿主的 `workspaces.environments` 提取 `environmentId -> 主目录`；旧宿主无此面或形状不认时返回空表。 */
function environmentMainFoldersOf(source: MoyuEnvironmentsSource | undefined): Map<string, string> {
  const folders = new Map<string, string>()
  if (source === undefined || typeof source.getSnapshot !== 'function') return folders
  try {
    const snapshot: unknown = source.getSnapshot()
    if (!Array.isArray(snapshot)) return folders
    for (const entry of snapshot) {
      if (typeof entry !== 'object' || entry === null) continue
      const env = entry as { environmentId?: unknown; resources?: unknown }
      if (typeof env.environmentId !== 'string' || env.environmentId === '' || !Array.isArray(env.resources)) continue
      const first = env.resources[0] as { path?: unknown } | undefined
      if (typeof first?.path === 'string' && first.path !== '') folders.set(env.environmentId, first.path)
    }
  } catch {
    /* 辅助环境面失败不拖累 list 枚举 */
  }
  return folders
}

/** 订阅工作区枚举面（含 0.4+ 可选环境面）并投影 `{workspaceId, title, path?}` 行；服务缺席＝隐藏。返回退订句柄。 */
export function refreshMoyuWorkspaces(port: MoyuHostPort): () => void {
  workspacesWatching?.()
  workspacesWatching = null
  const source = port.workspaces?.list
  const environmentsSource = port.workspaces?.environments as MoyuEnvironmentsSource | undefined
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
      const shape =
        typeof snapshot === 'object' && snapshot !== null ? (snapshot as { phase?: unknown; items?: unknown }) : null
      if (shape === null || !Array.isArray(shape.items)) {
        moyuWorkspaceStore.set({ available: false, options: [] })
        return
      }
      const ready = shape.phase === 'ready'
      const envFolders = ready ? environmentMainFoldersOf(environmentsSource) : new Map<string, string>()
      const options: MoyuWorkspaceOption[] = ready
        ? shape.items.flatMap((item) => {
            const row =
              typeof item === 'object' && item !== null
                ? (item as { workspaceId?: unknown; title?: unknown; path?: unknown; defaultEnvironmentId?: unknown })
                : null
            if (
              row === null ||
              typeof row.title !== 'string' ||
              typeof row.workspaceId !== 'string' ||
              row.workspaceId === ''
            ) {
              return []
            }
            // 0.4+ 环境目录优先于行内 path（宿主编辑工作区文件夹时 environments 先到达，与 UiWorkspaceService.mainFolder 同口径）。
            const envPath =
              typeof row.defaultEnvironmentId === 'string' ? envFolders.get(row.defaultEnvironmentId) : undefined
            const mainPath = envPath ?? (typeof row.path === 'string' && row.path !== '' ? row.path : undefined)
            return [
              {
                workspaceId: row.workspaceId,
                title: row.title,
                ...(mainPath === undefined ? {} : { path: mainPath }),
              },
            ]
          })
        : []
      const boundId = moyuWorkspaceStore.get().boundId
      const nextBound =
        ready && boundId !== null && !options.some((option) => option.workspaceId === boundId) ? null : boundId
      moyuWorkspaceStore.set(
        nextBound === boundId ? { available: ready, options } : { available: ready, options, boundId: nextBound },
      )
      if (nextBound !== boundId) persistWorkspaceBinding(null)
    } catch {
      moyuWorkspaceStore.set({ available: false, options: [] })
    }
  }
  project()
  try {
    const rawStop = source.subscribe(project)
    let envStop: (() => void) | null = null
    if (environmentsSource !== undefined && typeof environmentsSource.subscribe === 'function') {
      try {
        envStop = environmentsSource.subscribe(project)
      } catch {
        /* 可选环境面订阅失败不影响 list */
      }
    }
    const stop = (): void => {
      if (workspacesWatching === stop) workspacesWatching = null
      rawStop()
      envStop?.()
      envStop = null
    }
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
 *  Discover tab 无公开动词）。服务缺席＝该行隐藏。导航面抛错同样按「该行不可用」处理——
 *  异常冒到 React 事件会把面板带走，代价远大于一次没打开。 */
export function openPluginList(port: MoyuHostPort): boolean {
  const face = port.pluginNavigation
  if (face === undefined) return false
  try {
    face.openList()
    return true
  } catch {
    return false
  }
}

/** 测试收口：清空活口与 store（宿主拆 fiber 时由 attach 句柄收口，这里给用例一个干净起点）。 */
export function resetMoyuHostForTests(): void {
  workspacesWatching?.()
  workspacesWatching = null
  readFailuresReported.clear()
  moyuHostStore.set({ port: null, reread: null })
  moyuWorkspaceStore.set({ available: false, options: [], boundId: null })
}
