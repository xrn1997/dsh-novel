import type { Store } from '../app/store.js'
import type { BranchCapabilities, BranchMode } from './output-contract.js'
import { readingProbeNow } from '../reader/reading-probe.js'
import { modeOf } from './listen-session-types.js'
import type {
  PlayerRun,
  StartFromReadingPositionInput,
  StartListeningInput,
  TtsPlayerState,
} from './listen-session-types.js'
import type { TtsDefaults } from './tts-defaults.js'

/** 起播面从会话借到的读面与动作。 */
export interface StartPeer {
  readonly state: Store<TtsPlayerState>
  capabilitiesOf(mode: BranchMode): BranchCapabilities
  startSessionOutcome(p: StartListeningInput, inheritVoice?: boolean): Promise<PlayerRun | null>
}

/** 听书缺省生效值变化时的空闲投影（活跃时不打断播放）：engineId 变化换 mode 与能力面。 */
export function applyIdleDefaults(peer: StartPeer, d: TtsDefaults): void {
  if (peer.state.get().active) return
  const mode = modeOf(d.engineId)
  const capabilities = peer.capabilitiesOf(mode)
  peer.state.set({
    engineId: d.engineId,
    rate: d.rate,
    volume: d.volume,
    mode,
    segmentProgress: capabilities.segmentProgress,
    voiceTable: capabilities.voiceTable,
  })
}

/** 在**当前这本书**的会话里换到阅读位置起播：位置解析与起播管线都归 `startFromReadingPosition`。 */
export async function playFromReadingPosition(peer: StartPeer): Promise<void> {
  const st = peer.state.get()
  if (st.bookKey === null || st.sourceId === null) return
  await startFromReadingPosition(peer, {
    sourceId: st.sourceId,
    bookKey: st.bookKey,
    title: st.title,
  })
}

/** 「从阅读位置起播」的唯一解析链：显式目标 → 实时探针 → 当前章 → 书架 progress；解析结果交给同一条取数管线。 */
export async function startFromReadingPosition(peer: StartPeer, p: StartFromReadingPositionInput): Promise<void> {
  const st = peer.state.get()
  const activeSame = st.active && st.bookKey === p.bookKey && st.sourceId === p.sourceId
  const timerChoice = p.timerChoice !== undefined ? p.timerChoice : activeSame ? st.timerChoice : null
  const timerEndAt = p.timerChoice !== undefined ? null : activeSame ? st.timerEndAt : null
  let target = p.target ?? null
  if (target === null) {
    const probe = readingProbeNow()
    if (probe !== null) {
      try {
        target = probe()
      } catch {
        target = null
      }
    }
  }
  const base: StartListeningInput = {
    sourceId: p.sourceId,
    bookKey: p.bookKey,
    title: p.title,
    resume: 'position',
    ...(timerChoice === null ? {} : { timer: { choice: timerChoice, endAt: timerEndAt } }),
    ...(activeSame ? { engineId: st.engineId, voice: st.voice, rate: st.rate, volume: st.volume } : {}),
    ...(p.engineId !== undefined ? { engineId: p.engineId } : {}),
    ...(p.voice !== undefined ? { voice: p.voice } : {}),
    ...(p.rate !== undefined ? { rate: p.rate } : {}),
    ...(p.volume !== undefined ? { volume: p.volume } : {}),
    ...(target !== null
      ? { chapterIndex: target.chapterIndex, paragraphIndex: target.paragraphIndex }
      : {
          // 「当前章」是**阅读器的**当前章（调用方给），不是播放层记着的那一章：探针量不到时
          // （正文未落版、舞台在轨迹页），拿播放层那一章当兜底会把「从阅读位置起播」送回旧章。
          ...(p.fallbackChapter !== undefined
            ? { fallbackChapter: p.fallbackChapter }
            : activeSame
              ? { fallbackChapter: st.chapterIndex }
              : {}),
          fallbackToShelfParagraph: true,
        }),
  }
  await peer.startSessionOutcome(base, activeSame && base.engineId === st.engineId && p.voice === undefined)
}
