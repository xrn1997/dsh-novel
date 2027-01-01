import type { Context } from '@deepseek-ai/cordis'
import type {
  AgentContext,
  ISessions,
  SessionBinding,
  SessionReference,
  SessionRetainOptions,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { MenuState } from '@deepseek-ai/dsh-client-input-trigger/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type {
  ComposerAttachment,
  DraftAttachmentId,
  DraftFileUploads,
  InputState,
  SessionInput,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  MoyuCommandUiPort,
  MoyuHostPort,
  MoyuInputTriggerController,
  MoyuInputTriggersPort,
  MoyuPopupController,
  MoyuSessionId,
} from '../../../packages/client/src/moyu/host.js'
import { clipboardSpanToDetect } from '../../../packages/client/src/moyu/input.js'

/**
 * 宿主公开服务面的假体（`tests/client/fake-host.ts` 先例）。
 * `ISessions` / `IWorkspaces` 按真实接口实现，宿主契约改形状时编译期先红。
 *
 * 行为面覆盖摸鱼会话草稿用到的公开能力：
 * - `workspaces.list`：工作区枚举与订阅；
 * - `uiWorkspace.connectWorkspace` / `openSession`：隐藏连接与精确导航；
 * - `sessions.retain` / `scope` / `binding`：独立会话引用与 scoped Context；
 * - `conversation.input` / `createDrafts`：草稿、附件与提交；
 * - `pluginNavigation.openList`：插件列表导航。
 */

function notWired(what: string): never {
  throw new Error(`fake-moyu-host: ${what} 未接线（用例没打算走这格）`)
}

export interface FakeInputSubmitRecord {
  sessionId: string
  draft: string
  mode: string
  source: string | undefined
}

export interface FakePromptRecord {
  sessionId: string
  text: string
  mode: string
  requestId: string | undefined
}

export interface FakeCommandRecord {
  sessionId: string
  line: string
}

/** 宿主 `slash/input-insert-text` 的请求体（detect 坐标 + revision 守卫）。 */
export interface FakeInsertTextRequest {
  readonly text: string
  readonly span: { readonly start: number; readonly end: number; readonly draftRev: number }
}

export class FakeSessions implements ISessions {
  readonly openSessionIds = new Set<string>()
  readonly knownSessionIds = new Set<string>()
  readonly retainedSessionIds: string[] = []
  readonly releasedSessionIds: string[] = []
  readonly promptCalls: FakePromptRecord[] = []
  readonly commandCalls: FakeCommandRecord[] = []
  readonly bailCalls: Array<{ subject: unknown; event: string; payload: unknown }> = []
  readonly beginSubmissionCalls: Array<{ sessionId: string; mode: string; text: string }> = []
  readonly abandonedRequests: string[] = []

  failNextPrompt: Error | { code: string; message: string } | null = null
  failNextCommand: { code: string; message: string } | null = null
  commandMatched = true
  missingScope = false
  missingBinding = false
  holdReady = false
  /** 下一次 retain 的 ready 直接拒绝（宿主 ready 失败路径）。 */
  failNextReady: Error | null = null
  /** retain 收到的选项（钉 `source` 与「重绑/释放可取消」的 signal）。 */
  readonly retainOptions: Array<{ sessionId: string; source: string; hasSignal: boolean }> = []
  private readonly readyResolvers: Array<() => void> = []
  /** `slash/input-insert-text` 的落地钩子：宿主编辑器的 revision-guarded 差量替换。 */
  onInsertText: ((sessionId: string, request: FakeInsertTextRequest) => boolean) | null = null
  private readonly scopeCache = new Map<string, AgentContext>()
  private readonly projectionData = new Map<
    string,
    { plan?: unknown; modelSelection?: unknown; permissions?: unknown; agentPreset?: string }
  >()
  private readonly projectionListeners = new Map<string, Set<() => void>>()

  private notifyProjection(sessionId: string, face: string): void {
    const set = this.projectionListeners.get(`${sessionId}:${face}`)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }

  setPlanActive(sessionId: string, active: boolean, pending = false): void {
    const prev = this.projectionData.get(sessionId) ?? {}
    this.projectionData.set(sessionId, { ...prev, plan: { active, pending } })
    this.notifyProjection(sessionId, 'plan')
  }

  setAgentPreset(sessionId: string, agentPreset: string): void {
    this.projectionData.set(sessionId, { ...this.projectionData.get(sessionId), agentPreset })
    this.notifyProjection(sessionId, 'agentPreset')
  }

  setModelProjection(
    sessionId: string,
    next: { provider: string; model: string; reasoningEffort?: string } | undefined,
  ): void {
    const prev = this.projectionData.get(sessionId) ?? {}
    this.projectionData.set(sessionId, { ...prev, modelSelection: next === undefined ? {} : { next } })
    this.notifyProjection(sessionId, 'modelSelection')
  }

  setPermissionProjection(sessionId: string, currentValue: string | undefined): void {
    const prev = this.projectionData.get(sessionId) ?? {}
    this.projectionData.set(sessionId, {
      ...prev,
      permissions: currentValue === undefined ? undefined : { currentValue },
    })
    this.notifyProjection(sessionId, 'permissions')
  }

  settleReady = (): void => {
    for (const resolve of this.readyResolvers.splice(0)) resolve()
  }

  readonly list: {
    getSnapshot(): {
      ids: never[]
      byId: Record<string, never>
      phase: 'ready'
      projectionsBySession: Record<string, never>
    }
    subscribe(listener: () => void): () => void
  } = {
    getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
    subscribe: () => () => undefined,
  }

  readonly searchResultLimit = 20

  scope(id: unknown): AgentContext | undefined {
    const sessionId = String(id)
    if (this.missingScope || !this.openSessionIds.has(sessionId)) return undefined
    const cached = this.scopeCache.get(sessionId)
    if (cached !== undefined) return cached
    const scopeObj = {
      __sessionId: sessionId,
      bail: (first: unknown, second?: unknown, third?: unknown) => {
        const subject = typeof first === 'string' ? null : first
        const event = typeof first === 'string' ? first : typeof second === 'string' ? second : ''
        const payload = typeof first === 'string' ? second : third
        this.bailCalls.push({ subject, event, payload })
        if (event !== 'slash/input-insert-text') return false
        const request = payload as
          | { text?: unknown; span?: { start?: unknown; end?: unknown; draftRev?: unknown } }
          | undefined
        if (request === undefined || typeof request.text !== 'string') return false
        const span = request.span
        if (
          span === undefined ||
          typeof span.start !== 'number' ||
          typeof span.end !== 'number' ||
          typeof span.draftRev !== 'number'
        )
          return false
        return (
          this.onInsertText?.(sessionId, {
            text: request.text,
            span: { start: span.start, end: span.end, draftRev: span.draftRev },
          }) === true
        )
      },
    } as unknown as AgentContext
    this.scopeCache.set(sessionId, scopeObj)
    return scopeObj
  }

  binding(id: unknown): SessionBinding | undefined {
    const sessionId = String(id)
    if (this.missingBinding || !this.openSessionIds.has(sessionId)) return undefined
    let seq = 0
    const faceOf = (name: string) => ({
      getSnapshot: () => {
        const entry = this.projectionData.get(sessionId)
        if (name === 'plan') return entry?.plan
        if (name === 'modelSelection') return entry?.modelSelection
        if (name === 'permissions') return entry?.permissions
        if (name === 'agentPreset') return entry?.agentPreset
        return undefined
      },
      subscribe: (listener: () => void) => {
        const key = `${sessionId}:${name}`
        const set = this.projectionListeners.get(key) ?? new Set<() => void>()
        set.add(listener)
        this.projectionListeners.set(key, set)
        return () => {
          set.delete(listener)
        }
      },
    })
    const session = {
      sessionId: id,
      projections: { faceOf },
      beginSubmission: (input: { mode: string; text: string }) => {
        seq += 1
        const requestId = `req-${sessionId}-${seq}`
        this.beginSubmissionCalls.push({ sessionId, mode: input.mode, text: input.text })
        return {
          requestId,
          abandon: () => {
            this.abandonedRequests.push(requestId)
          },
        }
      },
      prompt: async (
        content: Array<{ type: string; text?: string }>,
        mode: string,
        _signal?: AbortSignal,
        requestId?: string,
      ) => {
        const text = content.map((part) => part.text ?? '').join('')
        this.promptCalls.push({ sessionId, text, mode, requestId })
        if (this.failNextPrompt !== null) {
          const failure = this.failNextPrompt
          this.failNextPrompt = null
          if (failure instanceof Error) throw failure
          return { ok: false, error: failure }
        }
        return { ok: true, value: { accepted: true } }
      },
      command: async (line: string) => {
        this.commandCalls.push({ sessionId, line })
        if (this.failNextCommand !== null) {
          const failure = this.failNextCommand
          this.failNextCommand = null
          return { ok: false, error: failure }
        }
        // `matched=false` 是「宿主不认这条指令」：成功但不命中，指令效果（如 /plan off）不生效。
        if (this.commandMatched && line === '/plan off') this.setPlanActive(sessionId, false)
        return { ok: true, value: { matched: this.commandMatched } }
      },
    }
    return { sessionId: id, session, ctx: this.scope(id) } as unknown as SessionBinding
  }

  retain = (target: unknown, options: SessionRetainOptions): SessionReference => {
    const sessionId = String(target)
    if (!this.knownSessionIds.has(sessionId)) throw new Error(`unknown session ${sessionId}`)
    this.openSessionIds.add(sessionId)
    this.retainedSessionIds.push(sessionId)
    this.retainOptions.push({ sessionId, source: options.source, hasSignal: options.signal !== undefined })
    const failure = this.failNextReady
    this.failNextReady = null
    let released = false
    const binding = this.binding(sessionId) as SessionBinding
    let resolveReady = (): void => undefined
    let rejectReady: (cause: Error) => void = () => undefined
    const ready = new Promise<SessionBinding>((resolve, reject) => {
      resolveReady = () => resolve(binding)
      rejectReady = reject
    })
    if (failure === null) {
      this.readyResolvers.push(resolveReady)
      if (!this.holdReady) this.settleReady()
    } else {
      // 宿主 ready 失败时引用仍归调用方所有：调用方必须 release，否则引用计数不归零。
      rejectReady(failure)
    }
    const reference: SessionReference = {
      sessionId: sessionId as SessionReference['sessionId'],
      binding,
      ready,
      release: () => {
        if (released) return
        released = true
        this.releasedSessionIds.push(sessionId)
        this.openSessionIds.delete(sessionId)
      },
      [Symbol.dispose]: () => reference.release(),
    }
    return reference
  }
  create = (): never => notWired('sessions.create')
  using = (): never => notWired('sessions.using')
  retainInfo = (): never => notWired('sessions.retainInfo')
  refreshProjections = (): never => notWired('sessions.refreshProjections')
  refresh = (): never => notWired('sessions.refresh')
  searchStream = (): never => notWired('sessions.searchStream')
  fork = (): never => notWired('sessions.fork')
  subagentAddress = (): never => notWired('sessions.subagentAddress')
  scopeOf = (): never => notWired('sessions.scopeOf')
  sessionOf = (): never => notWired('sessions.sessionOf')
}

export class FakeConversation {
  readonly submits: FakeInputSubmitRecord[] = []
  readonly createdDrafts: Array<{ sessionId: string; files: readonly File[]; uploadImages: boolean }> = []
  readonly releasedAttachmentIds: DraftAttachmentId[] = []
  readonly retriedAttachmentIds: DraftAttachmentId[] = []
  private readonly drafts = new Map<string, string>()
  private readonly claims = new Map<string, InputState['claim']>()
  private readonly occurrences = new Map<string, InputState['occurrences']>()
  private readonly attachmentIds = new Map<string, readonly DraftAttachmentId[]>()
  private readonly attachments = new Map<DraftAttachmentId, ComposerAttachment>()
  private readonly inputListeners = new Map<string, Set<() => void>>()
  private uploadStates: DraftFileUploads = {}
  private readonly uploadListeners = new Set<() => void>()
  private draftRevision = 0
  inputPhase: InputState['phase'] = 'plain'
  throwOnFor: Error | null = null
  retainDraftOnSubmit = false
  holdSubmit = false
  throwOnAddAttachments = false
  /** 宿主提交面的形态。
   *  - `message`：普通消息 → `sending`；**带活 claim 时**走真宿主的 claimed 提交：`submitting`
   *    （begin-submit 执行命令，不是消息下沉），settle 成功清稿回 `plain`，失败回 `claimed`；
   *  - `action-command` / `popup-command`：`/` 开头先 `adjudicating`，下一拍回 `plain`
   *    （action 消费 token、popup 保留草稿），不是消息接收。 */
  submitAs: 'message' | 'action-command' | 'popup-command' = 'message'
  /** claimed 命令的 settle 失败（宿主回 `claimed` 并自己发 notice，草稿与 claim 保留）。 */
  claimedCommandFails = false
  private settleHeld: (() => void) | null = null

  private notifyInput(sessionId: string): void {
    const set = this.inputListeners.get(sessionId)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }

  seedDraft(sessionId: string, text: string, attachments: readonly string[] = []): void {
    this.drafts.set(sessionId, text)
    this.attachmentIds.set(sessionId, attachments as DraftAttachmentId[])
  }

  setClaim(sessionId: string, claim: InputState['claim'], draft?: string): void {
    this.claims.set(sessionId, claim)
    this.inputPhase = claim === undefined ? 'plain' : 'claimed'
    if (draft !== undefined) this.drafts.set(sessionId, draft)
    this.draftRevision += 1
    this.notifyInput(sessionId)
  }

  setPhase(sessionId: string, phase: InputState['phase']): void {
    this.inputPhase = phase
    this.notifyInput(sessionId)
  }

  draftOf(sessionId: string): string {
    return this.drafts.get(sessionId) ?? ''
  }

  /** detect 坐标 → 剪贴板坐标：扫剪贴板边界、拿生产侧 `clipboardSpanToDetect` 倒推——坐标口径
   *  只有一份，假体不再自建 chip 表与逆映射（两边会悄悄漂移）。chip 内部 / 越界边界生产侧返回
   *  null，这里同样跳过。 */
  private detectToClipboard(
    sessionId: string,
    span: { start: number; end: number },
  ): { start: number; end: number } | null {
    const draft = this.drafts.get(sessionId) ?? ''
    const occurrences = this.occurrences.get(sessionId) ?? []
    const command = this.claims.get(sessionId)?.token.trimEnd() ?? ''
    const fromDetect = (position: number): number | null => {
      for (let boundary = 0; boundary <= draft.length; boundary += 1) {
        const mapped = clipboardSpanToDetect({ start: boundary, end: boundary }, draft, occurrences, command)
        if (mapped !== null && mapped.start === position) return boundary
      }
      return null
    }
    const start = fromDetect(span.start)
    const end = fromDetect(span.end)
    return start === null || end === null ? null : { start, end }
  }

  /** 宿主 `shell.insertText` 的假体：revision-guarded 的**差量替换**（不是尾部追加）。
   *  特例保留：`[0,1)` 的删除在真有活 claim 覆盖 chip 时按「删掉整枚命令 chip」处理——
   *  宿主里退格删到 chip 就是整枚消失，而不是「编辑非法」。 */
  applyInputText(sessionId: string, request: FakeInsertTextRequest): boolean {
    if (request.span.draftRev !== this.draftRevision) return false
    if (request.text === '' && request.span.start === 0 && request.span.end === 1 && this.dropCommandChip(sessionId))
      return true
    const mapped = this.detectToClipboard(sessionId, request.span)
    if (mapped === null) return false
    this.replaceClipboardSpan(sessionId, mapped, request.text)
    return true
  }

  private replaceClipboardSpan(sessionId: string, span: { start: number; end: number }, text: string): void {
    const draft = this.drafts.get(sessionId) ?? ''
    const removed = span.end - span.start
    this.drafts.set(sessionId, draft.slice(0, span.start) + text + draft.slice(span.end))
    // chip 是原子节点：整枚被覆盖的引用 chip 随之删除，其余 occurrence 的偏移按差量平移。
    const occurrences = this.occurrences.get(sessionId) ?? []
    const kept = occurrences.flatMap((occurrence) => {
      const start = occurrence.offset
      const end = start + occurrence.length
      if (end <= span.start) return [occurrence]
      if (start >= span.end) return [{ ...occurrence, offset: occurrence.offset + text.length - removed }]
      // 真宿主不会用一次文本替换切进原子 chip；重叠即丢这枚引用，宁可少一条 occurrence。
      return []
    })
    if (kept.length > 0) this.occurrences.set(sessionId, kept)
    else this.occurrences.delete(sessionId)
    // 领头命令 chip 被整枚覆盖 → claim 随 chip 节点消失而释放。
    const command = this.claims.get(sessionId)?.token.trimEnd() ?? ''
    if (command !== '' && span.start === 0 && span.end >= command.length) {
      this.claims.delete(sessionId)
      if (this.inputPhase === 'claimed') this.inputPhase = 'plain'
    }
    this.draftRevision += 1
    this.notifyInput(sessionId)
  }

  /** 宿主编辑器「删掉领头命令 chip」的等价动作：命令整枚消失、claim 随之释放（宿主口径：
   *  命令是文本里的一枚原子 chip，退格删到它就是整枚删掉）。
   *  @returns 真有活 claim 且草稿以该 token 开头才算删到 chip；否则交回调用点按普通编辑处理。 */
  dropCommandChip(sessionId: string): boolean {
    const command = this.claims.get(sessionId)?.token.trimEnd() ?? ''
    const draft = this.drafts.get(sessionId) ?? ''
    if (command === '' || !draft.startsWith(command)) return false
    this.drafts.set(sessionId, draft.slice(command.length))
    this.claims.delete(sessionId)
    this.inputPhase = 'plain'
    this.draftRevision += 1
    this.notifyInput(sessionId)
    return true
  }

  /** 引用 chip 的出现位：草稿着色与「整份重写会不会毁掉引用」都要看它。 */
  seedOccurrences(sessionId: string, occurrences: InputState['occurrences']): void {
    this.occurrences.set(sessionId, occurrences)
    this.notifyInput(sessionId)
  }

  /** 热词表：草稿里 `/名称`、`@路径` 的着色依据（宿主输入触发器聚合出来的那一份）。 */
  lexicon: ReadonlyMap<'/' | '@', readonly string[]> = new Map()
  private readonly lexiconListeners = new Set<() => void>()

  /** 会话侧输入触发器读的那份快照源（与 `setLexicon` 同一份数据）。 */
  readonly lexiconSource = {
    getSnapshot: (): ReadonlyMap<'/' | '@', readonly string[]> => this.lexicon,
    subscribe: (listener: () => void): (() => void) => {
      this.lexiconListeners.add(listener)
      return () => {
        this.lexiconListeners.delete(listener)
      }
    },
  }

  setLexicon(next: ReadonlyMap<'/' | '@', readonly string[]>): void {
    this.lexicon = next
    for (const listener of [...this.lexiconListeners]) listener()
  }

  settleSubmit = (): void => {
    this.settleHeld?.()
    this.settleHeld = null
  }

  attachmentsOf(sessionId: string): readonly ComposerAttachment[] {
    return (this.attachmentIds.get(sessionId) ?? []).flatMap((id) => {
      const attachment = this.attachments.get(id)
      return attachment === undefined ? [] : [attachment]
    })
  }

  setUploadStates(states: DraftFileUploads): void {
    this.uploadStates = states
    for (const listener of [...this.uploadListeners]) listener()
  }

  readonly fileUploads = {
    getSnapshot: (): DraftFileUploads => this.uploadStates,
    subscribe: (listener: () => void): (() => void) => {
      this.uploadListeners.add(listener)
      return () => {
        this.uploadListeners.delete(listener)
      }
    },
  }

  createDrafts = (
    sessionId: MoyuSessionId,
    files: readonly File[],
    uploadImages: boolean,
  ): readonly ComposerAttachment[] => {
    this.createdDrafts.push({ sessionId: String(sessionId), files, uploadImages })
    const created = files.map((file, index): ComposerAttachment => {
      const id = `draft-${String(sessionId)}-${this.attachments.size + index + 1}` as DraftAttachmentId
      const attachment = file.type.startsWith('image/')
        ? { kind: 'image' as const, id, file, previewUrl: `blob:${id}` }
        : { kind: 'file' as const, id, file }
      this.attachments.set(id, attachment)
      this.uploadStates = { ...this.uploadStates, [id]: { status: 'ready', receiptId: `receipt-${id}` as never } }
      return attachment
    })
    for (const listener of [...this.uploadListeners]) listener()
    return created
  }

  retryFileUpload = (_sessionId: MoyuSessionId, id: DraftAttachmentId): void => {
    this.retriedAttachmentIds.push(id)
    this.uploadStates = { ...this.uploadStates, [id]: { status: 'ready', receiptId: `receipt-${id}` as never } }
    for (const listener of [...this.uploadListeners]) listener()
  }

  releaseDraftAttachment = (id: DraftAttachmentId): void => {
    this.releasedAttachmentIds.push(id)
    this.attachments.delete(id)
    const next = Object.fromEntries(Object.entries(this.uploadStates).filter(([key]) => key !== id))
    this.uploadStates = next
    for (const [sessionId, ids] of this.attachmentIds)
      this.attachmentIds.set(
        sessionId,
        ids.filter((item) => item !== id),
      )
    for (const listener of [...this.uploadListeners]) listener()
  }

  readonly input = {
    for: (actx: Context): SessionInput => {
      if (this.throwOnFor !== null) {
        const err = this.throwOnFor
        this.throwOnFor = null
        throw err
      }
      const sessionId = (actx as unknown as { __sessionId?: string }).__sessionId ?? 'unknown'
      const listeners = this.inputListeners.get(sessionId) ?? new Set<() => void>()
      this.inputListeners.set(sessionId, listeners)
      const publish = (): void => {
        for (const listener of [...listeners]) listener()
      }
      const snapshot = (): InputState => {
        const claim = this.claims.get(sessionId)
        return {
          draft: this.drafts.get(sessionId) ?? '',
          attachmentIds: this.attachmentIds.get(sessionId) ?? [],
          draftRev: this.draftRevision,
          phase: this.inputPhase,
          ...(claim === undefined ? {} : { claim }),
          occurrences: this.occurrences.get(sessionId) ?? [],
          queue: [],
        }
      }
      return {
        state: {
          getSnapshot: snapshot,
          subscribe: (listener: () => void) => {
            listeners.add(listener)
            return () => {
              listeners.delete(listener)
            }
          },
        },
        setDraft: (text: string) => {
          this.drafts.set(sessionId, text)
          this.claims.delete(sessionId)
          this.inputPhase = 'plain'
          this.draftRevision += 1
          publish()
        },
        addAttachments: (ids: readonly DraftAttachmentId[]) => {
          if (this.throwOnAddAttachments) throw new Error('attachment intake failed')
          if (this.inputPhase !== 'plain' && this.inputPhase !== 'claimed') return false
          this.attachmentIds.set(sessionId, [...(this.attachmentIds.get(sessionId) ?? []), ...ids])
          publish()
          return true
        },
        removeAttachment: (id: DraftAttachmentId) => {
          this.attachmentIds.set(
            sessionId,
            (this.attachmentIds.get(sessionId) ?? []).filter((item) => item !== id),
          )
          publish()
          return true
        },
        submit: (mode = 'queue', source?: 'click' | 'enter') => {
          this.submits.push({ sessionId, draft: this.drafts.get(sessionId) ?? '', mode, source })
          // 真宿主：带活 claim 的提交 → `submitting`（begin-submit → 命令执行，不是消息下沉）。
          // settle 成功发 commit-draft 清稿清 claim 回 `plain`；失败回 `claimed` 并留宿主 notice。
          if (this.claims.get(sessionId) !== undefined && this.submitAs === 'message') {
            this.inputPhase = 'submitting'
            publish()
            const settleClaimed = (): void => {
              if (this.claimedCommandFails) {
                this.inputPhase = 'claimed'
                publish()
                return
              }
              this.drafts.set(sessionId, '')
              this.claims.delete(sessionId)
              this.attachmentIds.set(sessionId, [])
              this.draftRevision += 1
              this.inputPhase = 'plain'
              publish()
            }
            if (this.holdSubmit) this.settleHeld = settleClaimed
            else queueMicrotask(settleClaimed)
            return
          }
          if (this.submitAs !== 'message') {
            // 宿主对 `/` 开头的提交先 adjudicating，下一拍回 plain（不发 commit-draft）：
            // action 命令消费掉 token，popup 命令把草稿留在输入框。
            const action = this.submitAs === 'action-command'
            this.inputPhase = 'adjudicating'
            publish()
            queueMicrotask(() => {
              if (action) {
                this.drafts.set(sessionId, '')
                this.claims.delete(sessionId)
                this.draftRevision += 1
              }
              this.inputPhase = 'plain'
              publish()
            })
            return
          }
          const priorPhase = this.inputPhase
          this.inputPhase = 'sending'
          publish()
          const settle = (): void => {
            if (!this.retainDraftOnSubmit) {
              this.drafts.set(sessionId, '')
              this.claims.delete(sessionId)
              this.attachmentIds.set(sessionId, [])
              this.draftRevision += 1
              this.inputPhase = 'plain'
            } else {
              this.inputPhase = priorPhase
            }
            publish()
          }
          if (this.holdSubmit) this.settleHeld = settle
          else queueMicrotask(settle)
        },
      } as unknown as SessionInput
    },
    requestDraftInitialization: (
      binding: SessionBinding,
      options: { prompt?: string; whenDraftExists?: 'replace' | 'append' | 'keep' },
    ) => {
      const sessionId = String(binding.sessionId)
      const hasDraft = (this.drafts.get(sessionId) ?? '') !== '' || (this.attachmentIds.get(sessionId) ?? []).length > 0
      if (hasDraft && options.whenDraftExists !== 'replace' && options.whenDraftExists !== 'append') return 'preserved'
      if (options.whenDraftExists === 'append' && options.prompt !== undefined) {
        this.drafts.set(sessionId, [this.drafts.get(sessionId) ?? '', options.prompt].filter(Boolean).join('\n\n'))
      } else if (options.whenDraftExists === 'replace' || !hasDraft) {
        this.drafts.set(sessionId, options.prompt ?? '')
      }
      this.draftRevision += 1
      return 'applied'
    },
  }
}

export class FakeWorkspaces implements IWorkspaces {
  private items: WorkspaceView[] = []
  private envItems: Array<{ environmentId: string; resources: ReadonlyArray<{ kind: 'dir'; path: string }> }> = []
  /** 宿主列表生命周期：pending（加载中）→ ready（权威快照）。 */
  private phase: 'pending' | 'ready' = 'pending'
  private readonly listeners = new Set<() => void>()
  private readonly envListeners = new Set<() => void>()
  /** 畸形快照注入（形状漂移用例）：非 null 时枚举面原样回它。 */
  private override: unknown = null
  failSnapshot = false
  failSubscribe = false

  readonly list: IWorkspaces['list'] = {
    getSnapshot: () => {
      if (this.failSnapshot) throw new Error('workspace snapshot failed')
      if (this.override !== null) return this.override as WorkspaceSnapshot
      return {
        items: this.items,
        archivedSessionIds: [],
        pinnedSessionIds: [],
        deletingSessionIds: [],
        capabilities: { sessionDelete: false },
        state: this.phase === 'ready' ? 'idle' : 'loading',
        phase: this.phase,
        error: null,
      }
    },
    subscribe: (listener: () => void) => {
      if (this.failSubscribe) throw new Error('workspace subscribe failed')
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    },
  }

  /** 4.0 宿主把工作区目录拆成 environments 后新增的两条可观察源。 */
  readonly environments = {
    getSnapshot: () => this.envItems,
    subscribe: (listener: () => void) => {
      this.envListeners.add(listener)
      return () => {
        this.envListeners.delete(listener)
      }
    },
  } as unknown as IWorkspaces['environments']
  readonly unavailableDirectories = {
    getSnapshot: () => new Set<string>(),
    subscribe: () => () => undefined,
  } as unknown as IWorkspaces['unavailableDirectories']

  /** 测试推手：换工作区行并通知（枚举面的「快照变即推」语义）。`phase=pending` 是未就绪首帧。 */
  setItems(
    items: Array<{ workspaceId: string; title: string; path?: string; defaultEnvironmentId?: string }>,
    phase: 'pending' | 'ready' = 'ready',
  ): void {
    this.items = items.map((item) => ({
      ...item,
      path: item.path ?? `/w/${item.workspaceId}`,
      ...(item.defaultEnvironmentId === undefined ? {} : { defaultEnvironmentId: item.defaultEnvironmentId }),
      sessionIds: [],
      createdAt: 0,
      updatedAt: 0,
    })) as unknown as WorkspaceView[]
    this.phase = phase
    for (const listener of [...this.listeners]) listener()
  }

  /** 测试推手：更新 0.4+ 工作区环境列表并通知。 */
  setEnvironments(
    environments: Array<{ environmentId: string; resources: ReadonlyArray<{ kind: 'dir'; path: string }> }>,
  ): void {
    this.envItems = environments
    for (const listener of [...this.envListeners]) listener()
  }

  /** 测试推手：种一份认不出的快照（旧代宿主 / 形状漂移）。 */
  setSnapshotShape(value: unknown): void {
    this.override = value
    for (const listener of [...this.listeners]) listener()
  }

  // 夹具中的工作区均在安装目录之外。
  insideInstallationDirectory = async (): Promise<boolean> => false

  /** 工作区命令面（注册 / 改名 / 归档…）不归摸鱼舞台：触到即炸，不猜行为。 */
  create = (): never => notWired('workspaces.create')
  initializeDefault = (): never => notWired('workspaces.initializeDefault')
  updateEnvironment = (): never => notWired('workspaces.updateEnvironment')
  checkResources = (): never => notWired('workspaces.checkResources')
  rename = (): never => notWired('workspaces.rename')
  delete = (): never => notWired('workspaces.delete')
  insertBefore = (): never => notWired('workspaces.insertBefore')
  archiveSession = (): never => notWired('workspaces.archiveSession')
  deleteSession = (): never => notWired('workspaces.deleteSession')
  unarchiveSession = (): never => notWired('workspaces.unarchiveSession')
  archiveAllSessions = (): never => notWired('workspaces.archiveAllSessions')
  pinSession = (): never => notWired('workspaces.pinSession')
  unpinSession = (): never => notWired('workspaces.unpinSession')
  insertSessionBefore = (): never => notWired('workspaces.insertSessionBefore')
}

export interface FakeModelSelectRecord {
  sessionId: string
  provider: string
  model: string
  reasoningEffort?: string
}

/** 发射台三目录的假面：目录值可换、读失败可注入、模型选择记账。 */
export interface FakeLaunchFaces {
  presetRoster: unknown
  permissionCatalog: unknown
  modelCatalogValue: unknown
  readonly modelSelectCalls: FakeModelSelectRecord[]
  readonly presetSelectCalls: Array<{ sessionId: string; preset: string }>
  failNextSelectModel: { code: string; message: string } | null
  failPresetList: boolean
  failPermissionCatalog: boolean
  failModelCatalog: boolean
}

class FakeInputTriggers implements MoyuInputTriggersPort {
  readonly controllers: MoyuInputTriggerController[] = []
  readonly toggleCalls: Array<{ source: string; hit: unknown }> = []
  readonly picks: Array<{ source: string; index: number; action?: 'pick' | 'drill' }> = []
  readonly arbitrateCalls: Array<{ key: string; composing: boolean }> = []
  onSpaceCalls = 0
  spaceHandled = false
  private menuState: MenuState = { open: false, hit: null, generation: 0, groups: [], highlight: null }
  private readonly menuListeners = new Set<() => void>()
  private readonly headerListeners = new Set<() => void>()
  private readonly headersValue = new Map<string, readonly never[]>()
  /** 会话侧控制器暴露的热词表源；`makeFakeMoyuHost` 接到 conversation 那一份上。 */
  lexiconSource: MoyuInputTriggerController['lexicon'] = {
    getSnapshot: () => new Map(),
    subscribe: () => () => undefined,
  }

  seedMenu(state: MenuState): void {
    this.menuState = state
    for (const listener of [...this.menuListeners]) listener()
  }

  private menuStore = {
    getSnapshot: (): MenuState => this.menuState,
    subscribe: (listener: () => void): (() => void) => {
      this.menuListeners.add(listener)
      return () => {
        this.menuListeners.delete(listener)
      }
    },
  }

  private headerStore = {
    getSnapshot: () => this.headersValue,
    subscribe: (listener: () => void): (() => void) => {
      this.headerListeners.add(listener)
      return () => {
        this.headerListeners.delete(listener)
      }
    },
  }

  sessionOf = (): MoyuInputTriggerController => {
    const controller = {
      menu: this.menuStore,
      headers: this.headerStore,
      lexicon: this.lexiconSource,
      toggleSource: (source: string, hit: unknown) => {
        this.toggleCalls.push({ source, hit })
        this.seedMenu({ ...this.menuState, open: this.menuState.open ? false : true })
      },
      pick: (source: string, index: number, action?: 'pick' | 'drill') => {
        this.picks.push(action === undefined ? { source, index } : { source, index, action })
      },
      pickCrumb: () => undefined,
      hover: () => undefined,
      dismiss: () => this.seedMenu({ ...this.menuState, open: false }),
      arbitrate: (key: string, composing: boolean) => {
        this.arbitrateCalls.push({ key, composing })
        if (key === 'escape') this.seedMenu({ ...this.menuState, open: false })
        return 'consumed' as const
      },
      onSpace: () => {
        this.onSpaceCalls += 1
        return this.spaceHandled
      },
    } as unknown as MoyuInputTriggerController
    this.controllers.push(controller)
    return controller
  }
}

class FakeCommandUi implements MoyuCommandUiPort {
  readonly popups: MoyuPopupController[] = []
  /** 宿主 `select(index)` 收到的下标：本地行号与 baseIndex 的区分靠它。 */
  readonly selectCalls: number[] = []
  private popupState: PopupState = {
    open: false,
    command: null,
    status: 'pending',
    options: [],
    search: '',
    searchLabels: null,
    active: 0,
    submitting: false,
    confirming: null,
    acknowledged: false,
    error: null,
  }
  private readonly listeners = new Set<() => void>()

  seedPopup(state: PopupState): void {
    this.popupState = state
    for (const listener of [...this.listeners]) listener()
  }

  popupFor = (): MoyuPopupController => {
    const popup = {
      state: {
        getSnapshot: (): PopupState => this.popupState,
        subscribe: (listener: () => void): (() => void) => {
          this.listeners.add(listener)
          return () => {
            this.listeners.delete(listener)
          }
        },
      },
      setSearch: (search: string) => {
        this.popupState = { ...this.popupState, search }
        for (const listener of [...this.listeners]) listener()
      },
      move: () => undefined,
      highlight: () => undefined,
      select: async (index: number) => {
        this.selectCalls.push(index)
        // 宿主 settle 成功后写回 CLOSED：`command` 也清空（调用点必须提前捕获命令）。
        this.seedPopup({
          open: false,
          command: null,
          status: 'pending',
          options: [],
          search: '',
          searchLabels: null,
          active: 0,
          submitting: false,
          confirming: null,
          acknowledged: false,
          error: null,
        })
      },
      acknowledge: (acknowledged: boolean) => {
        this.popupState = { ...this.popupState, acknowledged }
        for (const listener of [...this.listeners]) listener()
      },
      cancelConfirmation: () => undefined,
      confirm: async () => undefined,
      retry: () => undefined,
      dismiss: () => undefined,
    } as unknown as MoyuPopupController
    this.popups.push(popup)
    return popup
  }
}

export interface FakeMoyuHost {
  port: MoyuHostPort
  sessions: FakeSessions
  conversation: FakeConversation
  workspaces: FakeWorkspaces
  launch: FakeLaunchFaces
  inputTriggers: FakeInputTriggers
  commandUi: FakeCommandUi
  /** 隐藏连接与精确导航分别记账。 */
  connectCalls: Array<{ workspaceId: string; agentPreset?: string; sessionId: string }>
  openSessionCalls: string[]
  /** 「浏览更多插件」的导航记账。 */
  openListCalls: number
  /** 让下一次 `connectWorkspace` 抛。 */
  failNextConnect: Error | null
  /** 让下一次 `openSession` 抛。 */
  failNextOpenSession: Error | null
  /** 让 `connectWorkspace` 复用指定空白会话。 */
  reuseSessionId: string | null
}

/** 组一套齐装满员的宿主窄口（服务缺席场景另组缺件的 port）。`launchFaces` 打开时接上发射目录。 */
export function makeFakeMoyuHost(options: { launchFaces?: boolean } = {}): FakeMoyuHost {
  const sessions = new FakeSessions()
  const conversation = new FakeConversation()
  sessions.onInsertText = (sessionId, request) => conversation.applyInputText(sessionId, request)
  const workspaces = new FakeWorkspaces()
  const launch: FakeLaunchFaces = {
    presetRoster: {
      // 宿主 0.3 名册的投影：内置预设不发布 name（显示名走文案词典），另带一条无描述的自定义预设。
      presets: [
        { id: 'standard', isDefault: true },
        { id: 'chat' },
        { id: 'ptc' },
        { id: 'minimal' },
        { id: 'custom', name: '我的模式' },
      ],
    },
    permissionCatalog: {
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'danger-full-access', name: 'danger-full-access' },
        { value: 'auto', name: 'auto' },
      ],
      defaultPreset: 'workspace-write',
    },
    modelCatalogValue: {
      default: { provider: 'deepseek', model: 'v4' },
      groups: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [
            {
              id: 'v4',
              name: 'DeepSeek V4',
              reasoning: {
                defaultEffort: 'high',
                efforts: [
                  { id: 'low', name: '低' },
                  { id: 'high', name: '高' },
                ],
              },
            },
            { id: 'v4-flash', name: 'DeepSeek V4 Flash' },
          ],
        },
      ],
    },
    modelSelectCalls: [],
    presetSelectCalls: [],
    failNextSelectModel: null,
    failPresetList: false,
    failPermissionCatalog: false,
    failModelCatalog: false,
  }
  let seq = 0
  const inputTriggers = new FakeInputTriggers()
  inputTriggers.lexiconSource = conversation.lexiconSource
  const commandUi = new FakeCommandUi()
  const host: FakeMoyuHost = {
    sessions,
    conversation,
    workspaces,
    launch,
    inputTriggers,
    commandUi,
    connectCalls: [],
    openSessionCalls: [],
    openListCalls: 0,
    failNextConnect: null,
    failNextOpenSession: null,
    reuseSessionId: null,
    port: {
      sessions,
      workspaces,
      conversation,
      inputTriggers,
      commandUi,
      uiWorkspace: {
        connectWorkspace: async (workspaceId, options) => {
          if (host.failNextConnect !== null) {
            const failure = host.failNextConnect
            host.failNextConnect = null
            throw failure
          }
          seq += 1
          const sessionId = host.reuseSessionId ?? `s-${seq}`
          sessions.knownSessionIds.add(sessionId)
          if (options?.agentPreset !== undefined) sessions.setAgentPreset(sessionId, options.agentPreset)
          host.connectCalls.push({
            workspaceId: String(workspaceId),
            sessionId,
            ...(options?.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
          })
          return sessionId as MoyuSessionId
        },
        openSession: (target) => {
          const sessionId = target as string
          sessions.openSessionIds.add(sessionId)
          host.openSessionCalls.push(sessionId)
          if (host.failNextOpenSession !== null) {
            const failure = host.failNextOpenSession
            host.failNextOpenSession = null
            throw failure
          }
        },
      },
      pluginNavigation: {
        openList: () => {
          host.openListCalls += 1
        },
      },
    },
  }
  if (options.launchFaces === true) {
    host.port.agentPresets = {
      list: async () =>
        launch.failPresetList
          ? { ok: false, error: { message: 'preset roster unavailable' } }
          : { ok: true, value: launch.presetRoster },
      select: async (sessionId, preset) => {
        launch.presetSelectCalls.push({ sessionId: String(sessionId), preset })
        sessions.setAgentPreset(String(sessionId), preset)
        return { ok: true, value: undefined }
      },
    }
    host.port.permissionPresets = {
      catalog: async () =>
        launch.failPermissionCatalog
          ? { ok: false, error: { message: 'permission catalog unavailable' } }
          : { ok: true, value: launch.permissionCatalog },
    }
    host.port.modelsRemote = {
      catalog: async () =>
        launch.failModelCatalog
          ? { ok: false, error: { message: 'model catalog unavailable' } }
          : { ok: true, value: launch.modelCatalogValue },
    }
    host.port.sessionRemote = {
      selectModel: async (request) => {
        launch.modelSelectCalls.push(request)
        if (launch.failNextSelectModel !== null) {
          const failure = launch.failNextSelectModel
          launch.failNextSelectModel = null
          return { ok: false, error: failure }
        }
        return { ok: true, value: undefined }
      },
    }
  }
  return host
}
