import type { Context } from '@deepseek-ai/cordis'
import type { AgentContext, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ComposerAttachment,
  DraftAttachmentId,
  DraftFileUploads,
  InputState,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Translate } from '../copy/index.js'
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
  /** 宿主把这一发当命令处理（action 执行 / popup 打开）：既不是消息被接收，也不是失败。 */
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

export async function bindMoyuDraft(
  port: MoyuHostPort,
  workspaceId: string,
  agentPreset?: string,
): Promise<MoyuDraftBindResult> {
  if (lease?.workspaceId === workspaceId) {
    adoptDraftPort(lease, port)
    return { ok: true, sessionId: lease.sessionId }
  }
  if (lease !== null) {
    if (hasContent(moyuDraftStore.get())) return { ok: false, reason: 'busy' }
    disposeLease(lease)
  }
  invalidateBinding()
  const generation = bindingGeneration
  const controller = new AbortController()
  bindingController = controller
  const sessions = port.sessions
  const conversation = port.conversation
  const uiWorkspace = port.uiWorkspace
  if (sessions === undefined || conversation === undefined || uiWorkspace === undefined) {
    draftPort = null
    moyuDraftStore.set(initialSnapshot)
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
  if (generation !== bindingGeneration || controller.signal.aborted) return { ok: false, reason: 'error' }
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
    if (generation !== bindingGeneration) return { ok: false, reason: 'error', sessionId }
    const message = cause instanceof Error ? cause.message : String(cause)
    moyuDraftStore.set({ ...initialSnapshot, status: 'error', sessionId, message })
    return { ok: false, reason: 'error', sessionId, message }
  }
  if (generation !== bindingGeneration) {
    reference.release()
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

export function releaseMoyuDraft(mode: 'keep' | 'clear' = 'keep'): void {
  invalidateBinding()
  const current = lease
  if (current === null) {
    draftPort = null
    moyuDraftStore.set(initialSnapshot)
    return
  }
  if (mode === 'clear') {
    current.input.setDraft('')
    for (const id of [...current.attachments.keys()]) {
      current.input.removeAttachment(id)
      current.port.conversation?.releaseDraftAttachment(id)
    }
    current.attachments.clear()
    publishLease(current)
    return
  }
  const draft = moyuDraftStore.get().draft
  disposeLease(current)
  moyuDraftStore.set({ ...initialSnapshot, draft })
}

/**
 * 目标工作区失效时释放租约，但留下**可恢复现场**：会话身份与草稿一起留在 store，UI 据此给
 * 「打开宿主会话」入口与失效提示。与 `releaseMoyuDraft('keep')` 的区别是后者只留文本、不留会话
 * 身份——用户拿着一段没有去处的草稿，输入面又是禁用态，等于静默丢稿。
 */
export function releaseMoyuDraftForRecovery(message: string): void {
  invalidateBinding()
  const current = lease
  if (current === null) {
    draftPort = null
    moyuDraftStore.set(initialSnapshot)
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
      // 从 0 起的一段被替换（选区改写或整段粘贴）：宿主会把 chip 落成字面量、claim 就此释放
      // （seat 变换见宿主的 command chip 节点）。整份重写成文本只在没有引用 chip 时才安全——
      // 引用与 quote 都是编辑器里的原子节点，而摸鱼草稿从不产生 quote（`insertQuote` 零调用）。
      if (edit.start === 0 && snapshot.occurrences.length === 0) {
        current.input.setDraft(text)
        publishLease(current)
        return true
      }
      return false
    }
    if (text.trim() === '') {
      // 剩下的只有空白（或什么都不剩）：整份按新文本落定，claim 随之释放；空白也留着，
      // 别把用户刚敲的那个字吞掉。这里**不**需要上面那个 `occurrences.length === 0` 护栏：
      // 结果全空白意味着 chip 的字面文本已随这次删除整枚删掉（它们占的是草稿里的文本跨度），
      // 没有「改写落成字面量」可丢；claim 的释放正是这手势的既定语义（与宿主删 chip 同口径）。
      current.input.setDraft(text)
      publishLease(current)
      return true
    }
    const applied = insertText({ text: '', span: { start: 0, end: 1, draftRev: snapshot.draftRev } })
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

export function retryMoyuDraftAttachment(id: DraftAttachmentId): void {
  const current = lease
  if (current === null) return
  current.port.conversation?.retryFileUpload(current.sessionId, id)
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
    /** 见过 `sending` / `submitting` 才是「真去投递消息」；只见过 `adjudicating` 是命令路径。 */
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
        // 宿主提交面：普通消息 → `sending`；带 claim 的提交 → `submitting`；`/` 开头先 `adjudicating`。
        if (snapshot.phase === 'sending' || snapshot.phase === 'submitting') sawMessagePhase = true
        return
      }
      if (sawMessagePhase) {
        finish(snapshot.draft === '' && snapshot.attachmentIds.length === 0 && snapshot.claim === undefined
          ? 'message'
          : 'retained')
        return
      }
      // 冻结过但从未进过投递相：宿主按命令处理了这一发（action 直接执行、popup 打开），
      // 不消费消息、也不发 commit-draft——不导航、不报失败（`ADR-0112` 决定 5）。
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
  try {
    port.uiWorkspace?.openSession(current.sessionId)
  } catch (cause) {
    current.accepted = true
    const message = cause instanceof Error ? cause.message : String(cause)
    publishLease(current)
    moyuDraftStore.set({ message })
    return { kind: 'accepted', sessionId: current.sessionId, message }
  }
  disposeLease(current)
  moyuDraftStore.set(initialSnapshot)
  return { kind: 'submitted', sessionId: current.sessionId }
}

export function openMoyuDraftSession(): boolean {
  const current = lease
  const sessionId = current?.sessionId ?? moyuDraftStore.get().sessionId
  const port = current?.port ?? draftPort
  if (sessionId === null || port === null) return false
  try {
    port.uiWorkspace?.openSession(sessionId)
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
    publishLease(current)
    return null
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause)
  }
}

export function watchMoyuDraftLifecycle(ctx: Context): void {
  ctx.effect(() => () => releaseMoyuDraft(), 'dsh-novel: moyu draft lease')
}

export function resetMoyuDraftForTests(): void {
  invalidateBinding()
  draftPort = null
  if (lease !== null) disposeLease(lease)
  lease = null
  moyuDraftStore.set(initialSnapshot)
}
