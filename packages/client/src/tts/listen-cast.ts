import type { TtsBookCastView, TtsMode } from '@dsh-novel/shared/wire.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { castSaveKeyOf } from './listen-session-types.js'
import type {
  CastSaveOutcome,
  CastSaveState,
  CastSaveSummary,
  ListenPlatform,
  TtsPlayerState,
} from './listen-session-types.js'

/** 旁白保存票据（会话内部）：每次保存前领一张；结算只认票据，不认哪张设置卡还挂着。 */
interface VoiceSaveTicket {
  bookKey: string
  engineId: string
  id: number
}

/** 按架位与朗读源记录最近确认值和仍在界面上生效的乐观修改。 */
interface VoiceSaveTrack {
  pending: { id: number; settled: Promise<void>; finish: () => void } | null
  confirmedId: number
  confirmedVoice: string | null
}

function castSummaryOf(view: Pick<TtsBookCastView, 'mode' | 'narratorVoiceId' | 'narratorScoped'>): CastSaveSummary {
  return {
    mode: view.mode,
    narratorScoped: view.narratorScoped === true,
    narratorVoiceId: view.narratorVoiceId,
  }
}

export interface CastSaveDeps {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  /** 播放状态里的旁白落位；实时会话的乐观更新与回滚都经它。 */
  setListenVoice(voice: string | null, opts?: { deferPlanRefresh?: boolean }): boolean
  /** 重拉本章计划（`restartOnNull` = 取不到新计划时按新旁白重排既有片单）。 */
  refreshPlan(restartOnNull: boolean): Promise<void>
}

/**
 * 选角保存协调器：旁白与模式的乐观态、串行票据、回滚与章计划刷新都住这里。
 * 常驻会话持有它，设置卡的卸载不再有机会把协议带偏（`ADR-0072` / `ADR-0183`）。
 */
export class CastSaveController {
  /** 选角保存读面（按架位 + 朗读源）：乐观值、最近确认回执与模式忙碌位。 */
  readonly store: Store<CastSaveState> = createStore<CastSaveState>({ pending: {}, confirmed: {} })
  private readonly deps: CastSaveDeps
  /** 旁白保存账：设置卡可以卸载重挂，账不能跟着卡走。 */
  private readonly voiceSaveTracks = new Map<string, VoiceSaveTrack>()
  private voiceSaveSeq = 0
  /** 在途保存的尝试号（按 key）：旧尝试结算不得清掉新尝试的乐观值。 */
  private readonly castVoiceAttempts = new Map<string, number>()
  private readonly castModeAttempts = new Map<string, number>()
  private castModeSeq = 0

  constructor(deps: CastSaveDeps) {
    this.deps = deps
  }

  /** 采纳一次选角读数（设置面的 GET /tts/cast 回包）。 */
  adoptCastView(
    bookKey: string,
    engineId: string,
    view: Pick<TtsBookCastView, 'mode' | 'narratorVoiceId' | 'narratorScoped'>,
  ): void {
    this.patchConfirmed(castSaveKeyOf(bookKey, engineId), castSummaryOf(view))
  }

  /**
   * 保存旁白音色：领票 · 乐观态 · PUT /tts/cast · 结算（确认 / 回滚）· 章计划刷新，全在这一发里。
   * 实时会话（当前书 + 当前源）走播放状态；待机 / 他书走读面乐观值；设置卡卸载后旧回包仍按票据收编。
   */
  async saveNarratorVoice(bookKey: string, engineId: string, voice: string | null): Promise<CastSaveOutcome> {
    const key = castSaveKeyOf(bookKey, engineId)
    const ticket = this.beginVoiceSave(bookKey, engineId)
    this.castVoiceAttempts.set(key, ticket.id)
    this.patchPending(key, (prev) => ({ ...prev, voice }))
    const st = this.deps.state.get()
    const live = st.bookKey === bookKey && st.engineId === engineId
    const deferred = live ? this.deps.setListenVoice(voice, { deferPlanRefresh: true }) : false
    try {
      const view = await this.deps.platform.saveCast({ bookKey, engineId, narratorVoiceId: voice })
      const latest = this.confirmVoiceSave(ticket, voice)
      if (latest) this.patchConfirmed(key, castSummaryOf(view))
      this.clearPendingVoice(key, ticket.id)
      if (!latest) return { saved: false, view }
      const now = this.deps.state.get()
      if (!live || now.bookKey !== bookKey || now.engineId !== engineId) return { saved: true, view }
      // 另一张设置卡可能已经失败并回滚，此时要让播放器也跟上刚确认的值。
      if (now.voice !== voice) this.deps.setListenVoice(voice)
      else if (deferred) void this.deps.refreshPlan(true).catch(() => undefined)
      return { saved: true, view }
    } catch (error) {
      const rollback = this.rollbackVoiceSave(ticket)
      this.clearPendingVoice(key, ticket.id)
      if (rollback === undefined) return { saved: false, error }
      const now = this.deps.state.get()
      if (live && now.bookKey === bookKey && now.engineId === engineId) {
        const revertDeferred = this.deps.setListenVoice(rollback, { deferPlanRefresh: deferred })
        if (revertDeferred) void this.deps.refreshPlan(true).catch(() => undefined)
      }
      return { saved: false, error, rollbackVoice: rollback }
    }
  }

  /** 保存选角模式（实时 / 待机同一条路）：乐观模式 · PUT /tts/cast · 结算；实时会话成功后再重拉章计划。 */
  async saveCastMode(bookKey: string, engineId: string, mode: TtsMode): Promise<CastSaveOutcome> {
    const key = castSaveKeyOf(bookKey, engineId)
    const attempt = ++this.castModeSeq
    this.castModeAttempts.set(key, attempt)
    this.patchPending(key, (prev) => ({ ...prev, mode }))
    try {
      const view = await this.deps.platform.saveCast({ bookKey, engineId, mode })
      const latest = this.castModeAttempts.get(key) === attempt
      if (!latest) return { saved: false, view }
      this.castModeAttempts.delete(key)
      this.clearPendingMode(key)
      this.patchConfirmed(key, castSummaryOf(view))
      const st = this.deps.state.get()
      if (st.active && st.bookKey === bookKey && st.engineId === engineId) {
        try {
          await this.deps.refreshPlan(false)
        } catch (refreshError) {
          return { saved: true, view, refreshError }
        }
      }
      return { saved: true, view }
    } catch (error) {
      const latest = this.castModeAttempts.get(key) === attempt
      if (latest) {
        this.castModeAttempts.delete(key)
        this.clearPendingMode(key)
      }
      return { saved: false, error }
    }
  }

  /** 该键是否有在途旁白保存：章计划取数要等选角落盘（空音色读服务端存档）。 */
  pendingVoiceSave(bookKey: string, engineId: string): Promise<void> | undefined {
    return this.voiceSaveTracks.get(castSaveKeyOf(bookKey, engineId))?.pending?.settled
  }

  /** 会话换书 / 停止时清掉旁白保存账：旧会话的保存回包不再有机会写进新会话。 */
  clearVoiceSaves(): void {
    for (const track of this.voiceSaveTracks.values()) track.pending?.finish()
    this.voiceSaveTracks.clear()
  }

  /** 测试复位：选角读面回到空表（生产只有整进程卸载才走）。 */
  reset(): void {
    this.castVoiceAttempts.clear()
    this.castModeAttempts.clear()
    this.store.set({ pending: {}, confirmed: {} })
  }

  /** 设置面发起旁白保存：领票并记这一笔尝试（基准 = 该键最近已确认值，或会话此刻的旁白）。 */
  private beginVoiceSave(bookKey: string, engineId: string): VoiceSaveTicket {
    const key = castSaveKeyOf(bookKey, engineId)
    let track = this.voiceSaveTracks.get(key)
    if (track === undefined) {
      const st = this.deps.state.get()
      const live = st.bookKey === bookKey && st.engineId === engineId
      const base = live ? st.voice : (this.store.get().confirmed[key]?.narratorVoiceId ?? null)
      // 以本轮之前的序号为下界，停止后重开同一本书也不接纳前一轮的回包。
      track = { pending: null, confirmedId: this.voiceSaveSeq, confirmedVoice: base }
      this.voiceSaveTracks.set(key, track)
    }
    const id = ++this.voiceSaveSeq
    // 连续改旁白时等待同一次结算，较早的回包不能放行新章的计划读取。
    if (track.pending === null) {
      let finish: () => void = () => undefined
      const settled = new Promise<void>((resolve) => {
        finish = resolve
      })
      track.pending = { id, settled, finish }
    } else {
      track.pending.id = id
    }
    return { bookKey, engineId, id }
  }

  /** 保存成功只推进确认值。若更新的尝试已失败，迟到的成功仍可接替回滚值。 */
  private confirmVoiceSave(ticket: VoiceSaveTicket, voice: string | null): boolean {
    const track = this.voiceSaveTracks.get(castSaveKeyOf(ticket.bookKey, ticket.engineId))
    if (track === undefined || ticket.id <= track.confirmedId) return false
    track.confirmedId = ticket.id
    track.confirmedVoice = voice
    if (track.pending !== null && track.pending.id !== ticket.id) return false
    track.pending?.finish()
    track.pending = null
    return true
  }

  /** 保存失败：该键最新一笔失败时交回该键最近确认值（实时会话是否回写播放器由调用侧另核，待机调用方据此回滚草稿）；返回 undefined = 旧失败忽略。 */
  private rollbackVoiceSave(ticket: VoiceSaveTicket): string | null | undefined {
    const track = this.voiceSaveTracks.get(castSaveKeyOf(ticket.bookKey, ticket.engineId))
    if (track === undefined || track.pending?.id !== ticket.id) return undefined
    track.pending.finish()
    track.pending = null
    return track.confirmedVoice
  }

  private patchPending(
    key: string,
    update: (prev: { voice?: string | null; mode?: TtsMode }) => { voice?: string | null; mode?: TtsMode },
  ): void {
    const st = this.store.get()
    const next = update(st.pending[key] ?? {})
    const pending = { ...st.pending }
    if (next.voice === undefined && next.mode === undefined) Reflect.deleteProperty(pending, key)
    else pending[key] = next
    this.store.set({ ...st, pending })
  }

  private clearPendingVoice(key: string, attempt: number): void {
    if (this.castVoiceAttempts.get(key) !== attempt) return
    this.castVoiceAttempts.delete(key)
    this.patchPending(key, (prev) => {
      const next = { ...prev }
      Reflect.deleteProperty(next, 'voice')
      return next
    })
  }

  private clearPendingMode(key: string): void {
    this.patchPending(key, (prev) => {
      const next = { ...prev }
      Reflect.deleteProperty(next, 'mode')
      return next
    })
  }

  private patchConfirmed(key: string, summary: CastSaveSummary): void {
    const st = this.store.get()
    this.store.set({ ...st, confirmed: { ...st.confirmed, [key]: summary } })
  }
}
