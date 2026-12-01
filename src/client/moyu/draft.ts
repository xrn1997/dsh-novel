import type { Context } from '@deepseek-ai/cordis'
import type { AgentContext, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ComposerAttachment,
  DraftAttachmentId,
  DraftFileUploads,
  InputState,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { moyuHostStore, moyuLeaseFacesReady, moyuWorkspaceStore } from './host.js'
import type { MoyuHostPort, MoyuLaunchChoices, MoyuSessionId, MoyuSessionInput, MoyuSnapshotSource } from './host.js'
import type { MoyuLexicon } from './tokens.js'
import { clipboardEditBetween, clipboardSpanToDetect } from './input.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'

export interface MoyuDraftSnapshot {
  status: 'unavailable' | 'connecting' | 'ready' | 'accepted' | 'conflict' | 'error'
  sessionId: MoyuSessionId | null
  draft: string
  draftRev: number
  attachmentIds: readonly DraftAttachmentId[]
  attachments: readonly ComposerAttachment[]
  phase: InputState['phase']
  claim: InputState['claim']
  occurrences: InputState['occurrences']
  /** 宿主热词表（`/`、`@` 认得的名字）：草稿里纯文本 token 的着色依据，缺席＝空表。 */
  lexicon: MoyuLexicon
  uploads: DraftFileUploads
  planActive: boolean
  sessionModel: { provider: string; model: string; reasoningEffort?: string } | null
  sessionPermission: string | null
  message: string | null
}

export type MoyuDraftBindResult =
  | { readonly ok: true; readonly sessionId: MoyuSessionId }
  | { readonly ok: false; readonly reason: 'conflict' | 'busy' | 'unavailable' | 'error'; readonly sessionId?: MoyuSessionId; readonly message?: string }

export type MoyuDraftSubmitResult =
  | { readonly kind: 'submitted'; readonly sessionId: MoyuSessionId }
  | { readonly kind: 'accepted'; readonly sessionId: MoyuSessionId; readonly message: string | null }
  /** 宿主把这一发当命令处理（action 执行 / popup 打开 / claimed 命令的 `submitting` 执行）：
   *  既不是消息被接收，也不是失败——插件不导航、不报「未完成」（`ADR-0112` 决定 5）。 */
  | { readonly kind: 'handled' }
  | { readonly kind: 'retained'; readonly message: string | null }
  | { readonly kind: 'idle' }

interface MoyuDraftLease {
  port: MoyuHostPort
  workspaceId: string
  sessionId: MoyuSessionId
  reference: SessionReference
  actx: AgentContext
  input: MoyuSessionInput
  attachments: Map<DraftAttachmentId, ComposerAttachment>
  accepted: boolean
  unsubscribers: Array<() => void>
  /** 热词表订阅（可换端口时重建），与 `unsubscribers` 分开记以便单独退订。 */
  lexiconOff: (() => void) | null
  controller: AbortController
}

const initialSnapshot: MoyuDraftSnapshot = {
  status: 'unavailable',
  sessionId: null,
  draft: '',
  draftRev: 0,
  attachmentIds: [],
  attachments: [],
  phase: 'plain',
  claim: undefined,
  occurrences: [],
  lexicon: new Map(),
  uploads: {},
  planActive: false,
  sessionModel: null,
  sessionPermission: null,
  message: null,
}

interface MoyuProjectionFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

function readSessionFace(session: unknown, name: string): MoyuProjectionFace | null {
  try {
    const face = (session as { projections?: { faceOf?(key: string): MoyuProjectionFace } } | undefined)
      ?.projections?.faceOf?.(name)
    return face !== undefined && typeof face.getSnapshot === 'function' && typeof face.subscribe === 'function'
      ? face
      : null
  } catch {
    return null
  }
}

function isFrozenPhase(phase: InputState['phase']): boolean {
  return phase === 'adjudicating' || phase === 'submitting' || phase === 'sending'
}

function parsePlanActive(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const plan = value as { active?: unknown; pending?: unknown }
  return plan.pending === true ? plan.active !== true : plan.active === true
}

function parseSessionModel(value: unknown): { provider: string; model: string; reasoningEffort?: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const next = (value as { next?: unknown }).next
  if (typeof next !== 'object' || next === null) return null
  const selection = next as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof selection.provider !== 'string' || selection.provider === '' || typeof selection.model !== 'string' || selection.model === '') {
    return null
  }
  return {
    provider: selection.provider,
    model: selection.model,
    ...typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
      ? { reasoningEffort: selection.reasoningEffort }
      : {},
  }
}

function parseSessionPermission(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const currentValue = (value as { currentValue?: unknown }).currentValue
  return typeof currentValue === 'string' && currentValue !== '' ? currentValue : null
}

export const moyuDraftStore: Store<MoyuDraftSnapshot> = createStore<MoyuDraftSnapshot>(initialSnapshot)

let lease: MoyuDraftLease | null = null
let draftPort: MoyuHostPort | null = null
let bindingGeneration = 0
let bindingController: AbortController | null = null

function invalidateBinding(): void {
  bindingGeneration += 1
  bindingController?.abort()
  bindingController = null
}

function attachmentsOf(current: MoyuDraftLease): readonly ComposerAttachment[] {
  return current.input.state.getSnapshot().attachmentIds.flatMap((id) => {
    const attachment = current.attachments.get(id)
    return attachment === undefined ? [] : [attachment]
  })
}

function sessionOfBinding(binding: unknown): unknown {
  return (binding as { session?: unknown } | undefined)?.session
}

/** 会话输入触发器的热词表读取：走它公开的会话侧控制器；服务缺席、形状不认或读失败一律按空表算
 *  （宿主端口是 `ctx.get` 的可选读，旧代 / 受限 Peer 上这一格可能根本没有）。 */
function lexiconSourceOf(port: MoyuHostPort, actx: AgentContext): MoyuSnapshotSource<MoyuLexicon> | null {
  const inputTriggers = port.inputTriggers
  if (inputTriggers === undefined) return null
  try {
    const source: unknown = inputTriggers.sessionOf(actx).lexicon
    if (typeof source !== 'object' || source === null) return null
    const candidate = source as Partial<MoyuSnapshotSource<MoyuLexicon>>
    return typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function'
      ? candidate as MoyuSnapshotSource<MoyuLexicon>
      : null
  } catch {
    return null
  }
}

function publishLease(current: MoyuDraftLease): void {
  const input = current.input.state.getSnapshot()
  const session = sessionOfBinding(current.port.sessions?.binding(current.sessionId))
  const planFace = readSessionFace(session, 'plan')
  const modelFace = readSessionFace(session, 'modelSelection')
  const permissionFace = readSessionFace(session, 'permissions')
  moyuDraftStore.set({
    status: current.accepted ? 'accepted' : 'ready',
    sessionId: current.sessionId,
    draft: input.draft,
    draftRev: input.draftRev,
    attachmentIds: input.attachmentIds,
    attachments: attachmentsOf(current),
    phase: input.phase,
    claim: input.claim,
    occurrences: input.occurrences,
    lexicon: lexiconSourceOf(current.port, current.actx)?.getSnapshot() ?? new Map(),
    uploads: current.port.conversation?.fileUploads.getSnapshot() ?? {},
    planActive: planFace === null ? false : parsePlanActive(planFace.getSnapshot()),
    sessionModel: modelFace === null ? null : parseSessionModel(modelFace.getSnapshot()),
    sessionPermission: permissionFace === null ? null : parseSessionPermission(permissionFace.getSnapshot()),
    message: null,
  })
}

function disposeLease(current: MoyuDraftLease): void {
  current.controller.abort()
  current.lexiconOff?.()
  current.lexiconOff = null
  for (const unsubscribe of current.unsubscribers) unsubscribe()
  current.reference.release()
  if (lease === current) lease = null
  if (draftPort === current.port) draftPort = null
}

/**
 * 同一工作区再次 bind：宿主客户端服务晚到时 `patchMoyuHostPort` 会换出一个新端口对象，
 * 舞台的 bind effect 随之重跑——但租约不能因此把新端口丢掉，否则晚到的 `inputTriggers`
 * 永远接不上（热词表恒空、`/名称` 与裸 `@名称` 永不着色）。这里把租约换到新端口，并按新端口
 * 重建热词表订阅后重发一次快照。端口没换则什么都不做。
 * @param current - 已安装的租约。
 * @param port - 本轮 bind 收到的端口。
 */
function adoptDraftPort(current: MoyuDraftLease, port: MoyuHostPort): void {
  if (current.port === port) return
  const previousPort = current.port
  current.port = port
  if (draftPort === previousPort) draftPort = port
  current.lexiconOff?.()
  current.lexiconOff = null
  const source = lexiconSourceOf(port, current.actx)
  if (source !== null) current.lexiconOff = source.subscribe(() => publishLease(current))
  publishLease(current)
}

function hasContent(snapshot: MoyuDraftSnapshot): boolean {
  return snapshot.draft.trim() !== '' || snapshot.attachmentIds.length > 0 || snapshot.claim !== undefined
}

/** 已交还宿主、只等用户点「打开宿主会话」的现场：任何释放都不许把它抹掉（`ADR-0112` 决定 6）。
 *  与 `hasContent` 分开判——消息收下后宿主会清空草稿，单看内容会把这条恢复入口误判成空现场。 */
function isAcceptedScene(snapshot: MoyuDraftSnapshot): boolean {
  return snapshot.status === 'accepted' && snapshot.sessionId !== null
}

/** 释放后必须留给用户处置的现场：内容（草稿 / 附件 / claim），或已交还宿主待导航的 accepted。
 *  释放、重绑两个入口共用这一条判据——重绑一旦覆盖它，用户同时失去现场与「打开宿主会话」入口。 */
function preservedSceneOf(snapshot: MoyuDraftSnapshot): boolean {
  return hasContent(snapshot) || isAcceptedScene(snapshot)
}

/** 代际失效时的诊断：重绑 / 释放 / dispose 会把在途连接与已取得的引用收掉，但宿主里那枚
 *  `connectWorkspace` 出来的空白会话已经存在，没人会再导航到它。留一条痕（会话 id + 原因），
 *  交给用户或宿主的空白会话回收处置；静默 return 会让这枚孤儿会话永远无痕。 */
function warnOrphanBlankSession(sessionId: MoyuSessionId, reason: string): void {
  console.warn(`[dsh-novel] moyu draft binding superseded; blank host session ${String(sessionId)} is orphaned (${reason})`)
}

export async function bindMoyuDraft(
  port: MoyuHostPort,
  workspaceId: string,
  agentPreset?: string,
): Promise<MoyuDraftBindResult> {
  if (lease?.workspaceId === workspaceId) {
    adoptDraftPort(lease, port)
    return { ok: true, sessionId: lease.sessionId }
  }
  if (preservedSceneOf(moyuDraftStore.get())) {
    // 已有可恢复现场（内容或 accepted 待导航）时不重绑：释放后留下的现场只等用户处置，
    // 新建会话会把它覆盖成 connecting（同工作区的租约热换端口走上面的 adopt 分支）。
    return { ok: false, reason: 'busy' }
  }
  if (lease !== null) disposeLease(lease)
  invalidateBinding()
  const generation = bindingGeneration
  const controller = new AbortController()
  bindingController = controller
  const sessions = port.sessions
  const conversation = port.conversation
  const uiWorkspace = port.uiWorkspace
  if (sessions === undefined || conversation === undefined || uiWorkspace === undefined) {
    if (!preservedSceneOf(moyuDraftStore.get())) {
      draftPort = null
      moyuDraftStore.set(initialSnapshot)
    }
    return { ok: false, reason: 'unavailable' }
  }
  draftPort = port
  moyuDraftStore.set({ ...initialSnapshot, status: 'connecting' })
  let sessionId: MoyuSessionId
  try {
    sessionId = await uiWorkspace.connectWorkspace(workspaceId as Parameters<typeof uiWorkspace.connectWorkspace>[0], agentPreset === undefined ? undefined : { agentPreset })
  } catch (cause) {
    if (generation !== bindingGeneration) return { ok: false, reason: 'error' }
    const message = cause instanceof Error ? cause.message : String(cause)
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', message })
    return { ok: false, reason: 'error', message }
  }
  if (generation !== bindingGeneration || controller.signal.aborted) {
    warnOrphanBlankSession(sessionId, controller.signal.aborted ? 'binding aborted' : 'superseded generation')
    return { ok: false, reason: 'error' }
  }
  let reference: SessionReference
  try {
    // `signal` 让重绑/释放能取消这次取得：ready 挂起时不再等下一拍宿主的成功或失败。
    reference = sessions.retain(sessionId, { source: 'novelMoyu', signal: controller.signal })
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', sessionId, message })
    return { ok: false, reason: 'error', sessionId, message }
  }
  try {
    await reference.ready
  } catch (cause) {
    // 引用是宿主「立即拥有」的租约：ready 拒绝也要释放。漏放会让宿主的引用计数永远不归零，
    // 会话作用域与历史 teardown 等不到最后一枚引用（`ADR-0112` 决定 1：靠 release 收口）。
    reference.release()
    if (generation !== bindingGeneration) {
      warnOrphanBlankSession(sessionId, 'superseded while awaiting ready')
      return { ok: false, reason: 'error', sessionId }
    }
    const message = cause instanceof Error ? cause.message : String(cause)
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', sessionId, message })
    return { ok: false, reason: 'error', sessionId, message }
  }
  if (generation !== bindingGeneration) {
    reference.release()
    warnOrphanBlankSession(sessionId, 'superseded after ready')
    return { ok: false, reason: 'error', sessionId }
  }
  const actx = sessions.scope(sessionId)
  if (actx === undefined) {
    reference.release()
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', sessionId })
    return { ok: false, reason: 'error', sessionId }
  }
  let input: MoyuSessionInput
  try {
    input = conversation.input.for(actx)
  } catch (cause) {
    reference.release()
    const message = cause instanceof Error ? cause.message : String(cause)
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', sessionId, message })
    return { ok: false, reason: 'error', sessionId, message }
  }
  if (generation !== bindingGeneration) {
    reference.release()
    warnOrphanBlankSession(sessionId, 'superseded after input binding')
    return { ok: false, reason: 'error', sessionId }
  }
  const snapshot = input.state.getSnapshot()
  if (snapshot.draft !== '' || snapshot.attachmentIds.length > 0 || snapshot.claim !== undefined) {
    reference.release()
    moyuDraftStore.set({
      ...initialSnapshot,
      status: 'conflict',
      sessionId,
      draft: snapshot.draft,
      draftRev: snapshot.draftRev,
      attachmentIds: snapshot.attachmentIds,
      phase: snapshot.phase,
      claim: snapshot.claim,
      occurrences: snapshot.occurrences,
    })
    return { ok: false, reason: 'conflict', sessionId }
  }
  const sessionObj = sessionOfBinding(sessions.binding(sessionId))
  const extraFaces = [
    readSessionFace(sessionObj, 'plan'),
    readSessionFace(sessionObj, 'modelSelection'),
    readSessionFace(sessionObj, 'permissions'),
  ].filter((face): face is MoyuProjectionFace => face !== null)
  const lexiconSource = lexiconSourceOf(port, actx)
  const current: MoyuDraftLease = {
    port,
    workspaceId,
    sessionId,
    reference,
    actx,
    input,
    attachments: new Map(),
    accepted: false,
    unsubscribers: [
      input.state.subscribe(() => publishLease(current)),
      conversation.fileUploads.subscribe(() => publishLease(current)),
      ...extraFaces.map((face) => face.subscribe(() => publishLease(current))),
    ],
    lexiconOff: null,
    controller: new AbortController(),
  }
  current.lexiconOff = lexiconSource?.subscribe(() => publishLease(current)) ?? null
  lease = current
  publishLease(current)
  return { ok: true, sessionId }
}

/** 无租约时的收口：清端口，**只留草稿文本**（与 `releaseMoyuDraft` 同一承诺）。已经交还宿主
 *  （accepted + 会话 id）的恢复现场不在这里抹掉——那正是「打开宿主会话」的入口；服务连续退场、
 *  舞台兜底各释放一次不该把它清空。 */
function releaseWithoutLease(): void {
  const before = moyuDraftStore.get()
  if (isAcceptedScene(before)) return
  draftPort = null
  moyuDraftStore.set({ ...initialSnapshot, draft: before.draft })
}

/** 普通释放：收掉租约、只留草稿文本。**有内容时不许走这里**——那会把会话身份一起丢掉，
 *  用户失去「打开宿主会话」的入口（判据见 `releaseMoyuDraftKeepingContent`）。
 *  已经交还宿主、只等用户导航的 accepted 现场同样不许抹掉：租约收掉，会话身份、端口与提示留下。 */
export function releaseMoyuDraft(): void {
  invalidateBinding()
  const current = lease
  if (current === null) {
    releaseWithoutLease()
    return
  }
  const before = moyuDraftStore.get()
  disposeLease(current)
  if (isAcceptedScene(before)) {
    draftPort = current.port
    return
  }
  moyuDraftStore.set({ ...initialSnapshot, draft: before.draft })
}

/**
 * 目标工作区 / 必需服务失效时释放租约，但留下**可恢复现场**：会话身份与草稿一起留在 store，
 * UI 据此给「打开宿主会话」入口与失效提示。与 `releaseMoyuDraft` 的区别是后者只留文本、不留会话
 * 身份（accepted 现场是唯一例外，见其注释）——用户拿着一段没有去处的草稿，输入面又是禁用态，
 *  等于静默丢稿。
 */
function releaseLeasePreservingContent(message: string): void {
  invalidateBinding()
  const current = lease
  if (current === null) {
    // 已经处于恢复现场（accepted 或已释放留下的文本 / 附件 / claim）：只换失效提示，别把现场抹掉。
    const before = moyuDraftStore.get()
    if (preservedSceneOf(before)) {
      moyuDraftStore.set({ message })
      return
    }
    releaseWithoutLease()
    return
  }
  const sessionId = current.sessionId
  const port = current.port
  const before = moyuDraftStore.get()
  disposeLease(current)
  // 留下端口：「打开宿主会话」只借它导航；再进一次摸鱼台时租约照常重建。
  draftPort = port
  moyuDraftStore.set({ ...before, status: 'accepted', sessionId, message })
}

/** 「释放该怎么收口」的**唯一判据**：草稿 / 附件 / claim 任一在场，或已交还宿主待导航的 accepted
 *  现场，都走 recovery；否则普通释放。模块级收口点（必需服务退场、工作区失效）与舞台兜底都调
 *  这一枚，别在调用点各写一遍 `hasContent` 或 accepted 判据（那正是静默丢稿的来源）。 */
export function releaseMoyuDraftKeepingContent(message: string): void {
  if (preservedSceneOf(moyuDraftStore.get())) releaseLeasePreservingContent(message)
  else releaseMoyuDraft()
}

export function setMoyuDraftText(text: string): boolean {
  const current = lease
  if (current === null || isFrozenPhase(current.input.state.getSnapshot().phase)) return false
  const snapshot = current.input.state.getSnapshot()
  const edit = clipboardEditBetween(snapshot.draft, text)
  if (edit.start === edit.end && edit.text === '') return true
  const insertText = (payload: { text: string; span: { start: number; end: number; draftRev: number } }): boolean =>
    (current.actx as unknown as { bail(subject: AgentContext, event: string, payload: unknown): unknown })
      .bail(current.actx, 'slash/input-insert-text', { ...payload, continue: true }) === true

  // 激活命令是宿主编辑器里的一枚原子 chip：宿主那边退格删到它就是整枚删掉、claim 随之释放，
  // 而不是「这格编辑非法」。textarea 里它是一串死字，所以把「碰到 token 的编辑」翻译成
  // 「删掉整枚 chip」——这也是取消指令的唯一手势（对齐宿主，不再有 ✕）。
  const command = snapshot.claim?.token.trimEnd() ?? ''
  const commandLive = command !== '' && snapshot.draft.startsWith(command)
  if (commandLive && edit.start < command.length && edit.end > 0) {
    if (edit.text !== '') {
      // 替换命令 chip：只有「整枚覆盖」才安全。宿主把 chip 当原子节点，整枚替换 = 删 chip + 落字面量，
      // 走 scoped 原子编辑（detect 坐标里 chip 占一个 U+FFFC）；起点不在 0、终点没盖过整枚 chip 的
      // 编辑都算切入 chip 内部，拒绝（`ADR-0112` 决定 3）。后面引用 chip 的偏移由坐标映射照常处理：
      // 终点落在某枚引用 chip 内部时 `clipboardSpanToDetect` 会返回 null，同样拒绝。
      if (edit.start !== 0 || edit.end < command.length) return false
      const detect = clipboardSpanToDetect(edit, snapshot.draft, snapshot.occurrences, command)
      if (detect === null) return false
      const applied = insertText({ text: edit.text, span: { ...detect, draftRev: snapshot.draftRev } })
      if (applied) publishLease(current)
      return applied
    }
    if (text.trim() === '') {
      // 剩下的只有空白（或什么都不剩）：整份按新文本落定，claim 随之释放；空白也留着，
      // 别把用户刚敲的那个字吞掉。整份 `setDraft` 会顺带清掉引用 chip，而结果全空白意味着
      // 它们的字面文本已随这次删除整枚删掉（chip 占的是草稿里的文本跨度），没有可丢的引用语义；
      // claim 的释放正是这手势的既定语义（与宿主删 chip 同口径）。
      current.input.setDraft(text)
      publishLease(current)
      return true
    }
    // 删除触到 chip：chip 是原子节点，按宿主口径整枚删掉（退格删到 token 内部任一处即整枚消失）。
    // 但跨度不能只收成「那枚 chip」——用户在 chip 之后一起删掉的字也在这一笔里，只删 chip 会把它们
    // 原样长回来（选中「/goal + 后随几个字」再删，剩下的后随字又复现）。整段跨度交给坐标映射，
    // 由它把 chip 折成一个 U+FFFC 再算终点；终点落进引用 chip 内部时照旧拒绝。
    const detect = clipboardSpanToDetect(
      { start: 0, end: Math.max(edit.end, command.length) },
      snapshot.draft,
      snapshot.occurrences,
      command,
    )
    if (detect === null) return false
    const applied = insertText({ text: '', span: { ...detect, draftRev: snapshot.draftRev } })
    if (applied) publishLease(current)
    return applied
  }

  const detect = clipboardSpanToDetect(edit, snapshot.draft, snapshot.occurrences, snapshot.claim?.token)
  if (detect === null) return false
  const applied = insertText({ text: edit.text, span: { ...detect, draftRev: snapshot.draftRev } })
  if (applied) publishLease(current)
  return applied
}

export function addMoyuDraftFiles(files: readonly File[]): Promise<boolean> {
  const current = lease
  const conversation = current?.port.conversation
  if (current === null || conversation === undefined || files.length === 0) return Promise.resolve(false)
  if (isFrozenPhase(current.input.state.getSnapshot().phase)) return Promise.resolve(false)
  let created: readonly ComposerAttachment[] = []
  try {
    created = conversation.createDrafts(current.sessionId, files, true)
    if (!current.input.addAttachments(created.map((attachment) => attachment.id))) {
      for (const attachment of created) conversation.releaseDraftAttachment(attachment.id)
      return Promise.resolve(false)
    }
    for (const attachment of created) current.attachments.set(attachment.id, attachment)
    publishLease(current)
    return Promise.resolve(true)
  } catch {
    for (const attachment of created) conversation.releaseDraftAttachment(attachment.id)
    return Promise.resolve(false)
  }
}

export function removeMoyuDraftAttachment(id: DraftAttachmentId): void {
  const current = lease
  if (current === null || !current.input.removeAttachment(id)) return
  current.attachments.delete(id)
  current.port.conversation?.releaseDraftAttachment(id)
  publishLease(current)
}

/** 重试一枚失败的草稿附件。宿主附件重试面缺席（租约不在 / 端口退场）或抛错时返回 false——
 *  调用方必须把它当成失败呈报（文案 `reader.moyu.draft.retryUnavailable`），不许静默。 */
export function retryMoyuDraftAttachment(id: DraftAttachmentId): boolean {
  const current = lease
  const conversation = current?.port.conversation
  if (current === null || conversation === undefined) return false
  try {
    conversation.retryFileUpload(current.sessionId, id)
    return true
  } catch {
    return false
  }
}

function uploadsReady(snapshot: MoyuDraftSnapshot): boolean {
  return snapshot.attachments.every((attachment) => attachment.kind === 'image'
    ? snapshot.uploads[attachment.id] === undefined || snapshot.uploads[attachment.id]?.status === 'ready'
    : snapshot.uploads[attachment.id]?.status === 'ready')
}

async function applyChoices(
  current: MoyuDraftLease,
  choices: MoyuLaunchChoices | undefined,
  t: Translate,
): Promise<string | null> {
  if (choices === undefined) return null
  if (choices.agentPreset !== undefined) {
    const presets = current.port.agentPresets
    if (presets === undefined) return t('reader.moyu.launch.err.preset')
    try {
      const result = await presets.select(current.sessionId, choices.agentPreset)
      if (!result.ok) return result.error.message
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }
  if (choices.permission !== undefined) {
    const session = current.port.sessions?.binding(current.sessionId)?.session as unknown as {
      command(line: string): Promise<{ ok: true; value: { matched: boolean } } | { ok: false; error: { message: string } }>
    } | undefined
    if (session === undefined) return t('reader.moyu.err.sessionUnavailable')
    try {
      const result = await session.command(`/permission ${choices.permission}`)
      if (!result.ok) return result.error.message
      if (!result.value.matched) return t('reader.moyu.launch.err.permission')
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }
  if (choices.model !== undefined) {
    const remote = current.port.sessionRemote
    if (remote === undefined) return t('reader.moyu.launch.err.model')
    try {
      const result = await remote.selectModel({ sessionId: current.sessionId, ...choices.model })
      if (!result.ok) return result.error.message
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }
  return null
}

/** 提交结果的三分：消息被接收 / 宿主把这一发当命令处理 / 未完成（草稿与附件保留）。 */
type SubmissionOutcome = 'message' | 'command' | 'retained'

function waitForSubmission(current: MoyuDraftLease): Promise<SubmissionOutcome> {
  return new Promise((resolve) => {
    /** 只有 `sending` 是消息下沉：宿主把消息投给会话、接收后清稿。`adjudicating` 是 `/` 开头的
     *  命令裁决，`submitting` 是 claimed 命令的执行（`begin-submit` → `remote.commands.execute`），
     *  两者都不是消息接收——完成时留在摸鱼输入框（`ADR-0112` 决定 5）。 */
    let sawMessagePhase = false
    let sawFrozenPhase = false
    let settled = false
    const finish = (accepted: SubmissionOutcome): void => {
      if (settled) return
      settled = true
      unsubscribe()
      current.controller.signal.removeEventListener('abort', onAbort)
      resolve(accepted)
    }
    const onAbort = (): void => finish('retained')
    const check = (): void => {
      const snapshot = current.input.state.getSnapshot()
      if (isFrozenPhase(snapshot.phase)) {
        sawFrozenPhase = true
        if (snapshot.phase === 'sending') sawMessagePhase = true
        return
      }
      if (sawMessagePhase) {
        finish(snapshot.draft === '' && snapshot.attachmentIds.length === 0 && snapshot.claim === undefined
          ? 'message'
          : 'retained')
        return
      }
      // 冻结过但从未进过 `sending`：宿主按命令处理了这一发（adjudicating 的 action / popup，
      // 或 claimed 命令的 submitting）——不消费消息、也不发 commit-draft，不导航、不报失败。
      // 命令失败时宿主 settle 回 `claimed` 并自己发 notice，同理保留租约与草稿。
      if (sawFrozenPhase) finish('command')
    }
    const unsubscribe = current.input.state.subscribe(check)
    current.controller.signal.addEventListener('abort', onAbort, { once: true })
    check()
    queueMicrotask(() => {
      if (!sawFrozenPhase && !isFrozenPhase(current.input.state.getSnapshot().phase)) finish('retained')
    })
  })
}

/** 宿主接收后导航失败 / 导航面退场：按 `ADR-0112` 决定 6 保留 accepted 状态与会话 id，
 *  「打开宿主会话」入口仍可用；**不许**当成功收摊把恢复入口一起抹掉。 */
function retainAcceptedAfterNavigationFailure(current: MoyuDraftLease, message: string): MoyuDraftSubmitResult {
  current.accepted = true
  publishLease(current)
  moyuDraftStore.set({ message })
  return { kind: 'accepted', sessionId: current.sessionId, message }
}

export async function submitMoyuDraft(
  port: MoyuHostPort,
  choices: MoyuLaunchChoices | undefined,
  t: Translate,
): Promise<MoyuDraftSubmitResult> {
  const current = lease
  if (current === null) return { kind: 'idle' }
  const before = moyuDraftStore.get()
  if (!hasContent(before)) return { kind: 'idle' }
  if (isFrozenPhase(before.phase)) return { kind: 'retained', message: t('reader.moyu.err.sessionBusy') }
  if (!uploadsReady(before)) {
    // 上传失败与仍在上传是两件事：失败要指路「重试或移除」，别让人等一个不会来的上传。
    const failed = before.attachments.some((attachment) => before.uploads[attachment.id]?.status === 'error')
    return { kind: 'retained', message: t(failed ? 'reader.moyu.draft.uploadFailed' : 'reader.moyu.draft.uploadPending') }
  }
  if (before.attachmentIds.length > 0 && before.claim !== undefined && before.claim.attachments !== true) {
    return { kind: 'retained', message: t('reader.moyu.draft.attachments') }
  }
  const failure = await applyChoices(current, choices, t)
  if (failure !== null) return { kind: 'retained', message: failure }
  if (current.controller.signal.aborted) return { kind: 'retained', message: t('reader.moyu.draft.retained') }
  try {
    current.input.submit('queue', 'enter')
  } catch (cause) {
    return { kind: 'retained', message: cause instanceof Error ? cause.message : String(cause) }
  }
  const accepted = await waitForSubmission(current)
  if (accepted === 'command') {
    // 宿主已把这一发当命令处理：留在摸鱼输入框，不导航、不报「未完成」（`ADR-0112` 决定 5）。
    return { kind: 'handled' }
  }
  if (accepted === 'retained') {
    moyuDraftStore.set({ message: t('reader.moyu.draft.retained') })
    return { kind: 'retained', message: t('reader.moyu.draft.retained') }
  }
  // 消息已被接收、草稿已清空；导航面缺席与导航抛错同一条处置：留 accepted 状态与打开入口。
  const navigate = port.uiWorkspace
  if (navigate === undefined) return retainAcceptedAfterNavigationFailure(current, t('reader.moyu.err.uiWorkspace'))
  try {
    navigate.openSession(current.sessionId)
  } catch (cause) {
    return retainAcceptedAfterNavigationFailure(current, cause instanceof Error ? cause.message : String(cause))
  }
  disposeLease(current)
  moyuDraftStore.set(initialSnapshot)
  return { kind: 'submitted', sessionId: current.sessionId }
}

export function openMoyuDraftSession(t: Translate = zhTranslate): boolean {
  const current = lease
  const sessionId = current?.sessionId ?? moyuDraftStore.get().sessionId
  const port = current?.port ?? draftPort
  if (sessionId === null || port === null) return false
  const navigate = port.uiWorkspace
  if (navigate === undefined) {
    // 导航面缺席不是「已打开」：保留现场与打开入口，能力回来还能再点（`ADR-0112` 决定 6）。
    moyuDraftStore.set({ message: t('reader.moyu.err.uiWorkspace') })
    return false
  }
  try {
    navigate.openSession(sessionId)
  } catch (cause) {
    moyuDraftStore.set({ message: cause instanceof Error ? cause.message : String(cause) })
    return false
  }
  if (current !== null) disposeLease(current)
  else draftPort = null
  moyuDraftStore.set(initialSnapshot)
  return true
}

export async function exitMoyuPlanMode(t: Translate): Promise<string | null> {
  const current = lease
  if (current === null) return t('reader.moyu.err.sessionUnavailable')
  const session = current.port.sessions?.binding(current.sessionId)?.session as unknown as {
    command(line: string): Promise<{ ok: true; value: { matched: boolean } } | { ok: false; error: { message: string } }>
  } | undefined
  if (session === undefined) return t('reader.moyu.err.sessionUnavailable')
  try {
    const result = await session.command('/plan off')
    if (!result.ok) return result.error.message
    // 宿主返回 null 是「成功但没命中任何指令」：芯片不能照旧亮着且无提示（权限分支同一纪律）。
    if (!result.value.matched) return t('reader.moyu.err.unknownCommand')
    publishLease(current)
    return null
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause)
  }
}

function resetMoyuDraftState(): void {
  invalidateBinding()
  draftPort = null
  if (lease !== null) disposeLease(lease)
  lease = null
  moyuDraftStore.set(initialSnapshot)
}

/** 已注册的租约生命周期退订句柄（插件 apply 注册一枚；测试收口统一清）。 */
const lifecycleStops = new Set<() => void>()

/** 模块级租约生命周期（`ADR-0112` 决定 1 的释放点）：与舞台挂载无关，插件 apply 时注册。
 *
 *  两个触发点不能只活在舞台 effect 里（舞台 keyed 槽切走即卸载，effect 跟着消失）：
 *  - 必需宿主面退场（`MOYU_LEASE_HOST_SERVICES`）：租约失去维护者；
 *  - 工作区 boundId 由非空收敛为「权威快照里已不存在」（`available && boundId === null`）：目标没了。
 *  两者都经 `releaseMoyuDraftKeepingContent` 这一枚判据：有内容留会话身份与「打开宿主会话」入口。
 *  宿主面那一问照 `moyuLeaseFacesReady` 判端口快照，不另收一份退场广播——端口 store 一变就重判。
 *  舞台不另注册这两枚触发——模块级一份就够，重复注册会让同一判据长出第二个家。
 *
 *  插件收口（fiber 拆除）时硬清现场：服务可能还在场，无法把「服务退场」与「插件卸载」分开；
 *  留着 accepted 现场会让下一次挂载看到一条过期的「服务已退场」。 */
export function watchMoyuDraftLifecycle(ctx: Context, t: Translate = zhTranslate): void {
  ctx.effect(() => {
    let lastBoundId = moyuWorkspaceStore.get().boundId
    const offWorkspace = moyuWorkspaceStore.subscribe(() => {
      const { available, boundId } = moyuWorkspaceStore.get()
      const previous = lastBoundId
      lastBoundId = boundId
      // 只有权威快照裁决「选择没了」才算工作区失效；问不到（available=false）不算——能力回来时选择还在。
      if (previous !== null && boundId === null && available) {
        releaseMoyuDraftKeepingContent(t('reader.moyu.workspace.invalidated'))
      }
    })
    const offHost = moyuHostStore.subscribe(() => {
      const port = moyuHostStore.get().port
      // 端口快照仍满足租约必需面就不动；任一面缺席（含端口整体退场）即释放。
      if (port !== null && moyuLeaseFacesReady(port)) return
      releaseMoyuDraftKeepingContent(t('reader.moyu.services.gone'))
    })
    const stop = (): void => {
      offWorkspace()
      offHost()
      lifecycleStops.delete(stop)
    }
    lifecycleStops.add(stop)
    return () => {
      stop()
      resetMoyuDraftState()
    }
  }, 'dsh-novel: moyu draft lease')
}

export function resetMoyuDraftForTests(): void {
  for (const stop of [...lifecycleStops]) stop()
  lifecycleStops.clear()
  resetMoyuDraftState()
}
