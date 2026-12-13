import type { AgentContext, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ComposerAttachment,
  DraftAttachmentId,
  DraftFileUploads,
  InputState,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MoyuHostPort, MoyuSessionId, MoyuSessionInput, MoyuSnapshotSource } from './host.js'
import type { MoyuLexicon } from './tokens.js'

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
  | {
      readonly ok: false
      readonly reason: 'conflict' | 'busy' | 'unavailable' | 'error'
      readonly sessionId?: MoyuSessionId
      readonly message?: string
    }

export type MoyuDraftSubmitResult =
  | { readonly kind: 'submitted'; readonly sessionId: MoyuSessionId }
  | { readonly kind: 'accepted'; readonly sessionId: MoyuSessionId; readonly message: string | null }
  /** 宿主把这一发当命令处理（action 执行 / popup 打开 / claimed 命令的 `submitting` 执行）：
   *  既不是消息被接收，也不是失败——插件不导航、不报「未完成」（`ADR-0112` 决定 5）。 */
  | { readonly kind: 'handled' }
  | { readonly kind: 'retained'; readonly message: string | null }
  | { readonly kind: 'idle' }

export interface MoyuDraftLease {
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

export const initialSnapshot: MoyuDraftSnapshot = {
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

/** 宿主抛出来的东西不保证是 Error：绑定/提交的每条失败径都要同一句人话。 */
export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export interface MoyuProjectionFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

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

export function isFrozenPhase(phase: InputState['phase']): boolean {
  return phase === 'adjudicating' || phase === 'submitting' || phase === 'sending'
}

export function parsePlanActive(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const plan = value as { active?: unknown; pending?: unknown }
  return plan.pending === true ? plan.active !== true : plan.active === true
}

export function parseSessionModel(
  value: unknown,
): { provider: string; model: string; reasoningEffort?: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const next = (value as { next?: unknown }).next
  if (typeof next !== 'object' || next === null) return null
  const selection = next as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (
    typeof selection.provider !== 'string' ||
    selection.provider === '' ||
    typeof selection.model !== 'string' ||
    selection.model === ''
  ) {
    return null
  }
  return {
    provider: selection.provider,
    model: selection.model,
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== ''
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
  }
}

export function parseSessionPermission(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const currentValue = (value as { currentValue?: unknown }).currentValue
  return typeof currentValue === 'string' && currentValue !== '' ? currentValue : null
}

export function attachmentsOf(current: MoyuDraftLease): readonly ComposerAttachment[] {
  return current.input.state.getSnapshot().attachmentIds.flatMap((id) => {
    const attachment = current.attachments.get(id)
    return attachment === undefined ? [] : [attachment]
  })
}

export function sessionOfBinding(binding: unknown): unknown {
  return (binding as { session?: unknown } | undefined)?.session
}

/** 会话输入触发器的热词表读取：走它公开的会话侧控制器；服务缺席、形状不认或读失败一律按空表算
 *  （宿主端口是 `ctx.get` 的可选读，旧代 / 受限 Peer 上这一格可能根本没有）。 */
export function lexiconSourceOf(port: MoyuHostPort, actx: AgentContext): MoyuSnapshotSource<MoyuLexicon> | null {
  const inputTriggers = port.inputTriggers
  if (inputTriggers === undefined) return null
  try {
    const source: unknown = inputTriggers.sessionOf(actx).lexicon
    if (typeof source !== 'object' || source === null) return null
    const candidate = source as Partial<MoyuSnapshotSource<MoyuLexicon>>
    return typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function'
      ? (candidate as MoyuSnapshotSource<MoyuLexicon>)
      : null
  } catch {
    return null
  }
}
