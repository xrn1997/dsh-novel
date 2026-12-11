/**
 * 听书上屏读数的唯一换算处：段读数、定时读数、章内进度算式、语速读数、当前句取值。
 * 同一份会话状态被四个表面各自解释（段号 1 基换算写过四遍、定时各说各话、章内进度两套公式），
 * 换算与成品判断只住这里，表面只取成品；改读数形状时改这里，不许在表面重算。
 *
 * `listenFaceOf` 是**整块上屏投影**：能否暂停、连败停的可见读数、有没有段 / 真实进度、音色表。
 * 它只吃播放层已公布的成品事实（`halt` / `segmentProgress` / `voiceTable`），不拿计数器与阈值对比。
 *
 * 零 React、零 store、不读墙钟：倒计时时刻由调用方注入 `now`。状态以**结构子集**入参——
 * 刻意不 import `player.ts`：读数是叶子，拖进播放层会让任何取读数的文件背上整台状态机。
 */

import type { Translate } from '../copy/index.js'
import { formatClock } from '../app/util.js'
import type { VoiceTable } from './output-contract.js'
import type { TtsEmotionTag, TtsEngineTier, TtsMode } from '@dsh-novel/shared/wire.js'
import { isNarratorSpeaker, isProtagonistSpeaker, isTtsEmotionTag } from '@dsh-novel/shared/wire.js'

/** 读数吃的会话状态面：与 `TtsPlayerState` 逐一同构的子集，播放层改字段时这里当场红。 */
export interface ListenReadoutState {
  paragraphCount: number
  paragraphIndex: number
  paragraphText: string
  rate: number
  timerChoice: number | 'chapter' | null
  timerEndAt: number | null
  playing: boolean
  loading: boolean
  halt: { reason: 'consecutive-failures'; failures: number } | null
  /** 当前分支有没有段内计时介质：false = 段进度恒零，画静态轨道。 */
  segmentProgress: boolean
  /** 当前引擎该露哪张音色表。 */
  voiceTable: VoiceTable
  /** 分片模式的章内字数加权原料：缺席 = 按段号均分（T0 / 旧的整段路径）。 */
  totalChars?: number
  completedChars?: number
  activeFragmentChars?: number
  // ── 活分片读数（可选：旧调用方 / 单测只构造自己关心的子集）────────────────
  activeFragmentId?: string | null
  activeFragmentText?: string | null
  activeSpeakerId?: string | null
  activeSpeakerName?: string | null
  activeEmotionTag?: TtsEmotionTag | null
  /** 这一片被降级成旁白音色时的原因码（黄标；不是失败）。 */
  activeDegradedReason?: string | null
  effectiveTier?: TtsEngineTier | null
  activeMode?: TtsMode | null
}

/** 「此刻按下去是暂停」的唯一判据：**在放 ∨ 准备中**。缺了 loading，屏幕上的环能暂停、Space 却调
 *  resume（被 loading 挡回），同一条意图在键盘与指针上分叉。环、条按钮、键盘与阅读器 pill 共用它。 */
export function isPlayBusy(st: ListenReadoutState): boolean {
  return st.playing || st.loading
}

/** 整块上屏投影：四个表面与阅读器只读它，不在各自的渲染里重算「连败到线」「空章」「音色表看哪边」。 */
export interface ListenFace {
  busy: boolean
  /** 连败到阈值而停的可见读数（连续失败次数）；null = 没因连败停，提示行不渲染。 */
  failedHint: number | null
  /** 有没有段读数（空章抑制）：false = 本章没有可朗读单元，段号 / 徽标 / 进度条都不摆。 */
  hasSegments: boolean
  /** 段内进度是不是真实读数（直出型没有计时介质 → 浮窗进度环画静态轨道）。 */
  hasProgress: boolean
  /** 当前引擎该露哪张音色表：`platform` = 浏览器语音表，`engine` = 引擎源声明的音色表。 */
  voiceTable: VoiceTable
}

/** 上屏投影的唯一实现。停因带次数（文案的另一半由 `copy/tts.ts` 的 `tts.failedHint` 拼）。 */
export function listenFaceOf(st: ListenReadoutState): ListenFace {
  return {
    busy: isPlayBusy(st),
    failedHint: st.halt === null ? null : st.halt.failures,
    hasSegments: st.paragraphCount > 0,
    hasProgress: st.segmentProgress,
    voiceTable: st.voiceTable,
  }
}

/** 段进度现场（`ttsProgress` 的形状）：当前播放单元已出声的秒数与总秒数。 */
export interface ListenReadoutProgress {
  position: number
  duration: number
}

/** 段读数：1 基 n/total；空章回「没有可朗读的段落」，不摆 0/0。 */
export function segmentLabel(st: ListenReadoutState, t: Translate): string {
  return st.paragraphCount === 0
    ? t('tts.emptyChapter')
    : t('tts.segment', { n: st.paragraphIndex + 1, total: st.paragraphCount })
}

/** 迷你面上的紧凑段读数（`n/total`）；空章同 `segmentLabel`，不摆 0/0。 */
export function miniSegmentLabel(st: ListenReadoutState, t: Translate): string {
  return st.paragraphCount === 0
    ? t('tts.emptyChapter')
    : t('tts.mini.seg', { n: st.paragraphIndex + 1, total: st.paragraphCount })
}

export interface TimerReadout {
  label: string
  /** 分钟档正在走表：只有这一档摆倒计时（本章档摆档位名、没定摆「定时」）。 */
  counting: boolean
}

/** 定时档位的显示名：设置卡 chip、条上 aria-label 与 `timerReadout` 共用一份映射。档位是「选了什么」，
 *  倒计时是「还剩多久」，两者分家。 */
export function timerChoiceLabel(choice: number | 'chapter' | null, t: Translate): string {
  if (choice === null) return t('tts.timer.off')
  if (choice === 'chapter') return t('tts.timer.chapter')
  return t('tts.timer.minutes', { n: choice })
}

/** 定时读数：档位与倒计时同一份答案（听力条 / 迷你条共用）；`now` 由调用方注入，本模块不读墙钟。 */
export function timerReadout(st: ListenReadoutState, t: Translate, now: number): TimerReadout {
  // 计时门：只有分钟档且落了到点时刻才走表；本章档没有到点时刻，摆倒计时会造出不存在的剩余时间。
  const counting = st.timerChoice !== null && st.timerChoice !== 'chapter' && st.timerEndAt !== null
  const label =
    counting && st.timerEndAt !== null
      ? formatClock(Math.max(0, (st.timerEndAt - now) / 1000))
      : st.timerChoice === null
        ? t('tts.timer')
        : timerChoiceLabel(st.timerChoice, t)
  return { label, counting }
}

export interface ChapterProgress {
  /** 本章段数（0 = 空章） */
  count: number
  /** 段内比例，夹进 [0,1]；直出型没有计时介质，恒 0 */
  ratio: number
  /** 段号 + 段内比例的连续位置，夹回 [0, count]——两个控件吃同一个 value */
  value: number
  /** value 占本章的比例 [0,1]；空章为 0（不是 NaN） */
  pct: number
  /** 段读数（与 `segmentLabel` 同一把尺），给滑杆的 title / aria 用 */
  readout: string
}

/** 章内进度算式：段粒度滑杆（`value`）与浮层连续填充（`pct`）共用这一份——「同一 value 的两种控件形态」。 */
export function chapterProgressOf(
  st: ListenReadoutState,
  progress: ListenReadoutProgress,
  t: Translate,
): ChapterProgress {
  const count = st.paragraphCount
  const ratio = progress.duration > 0 ? Math.min(1, progress.position / progress.duration) : 0
  const value = Math.min(count, st.paragraphIndex + ratio)
  // 分片模式：按章内字数加权（已完成片 + 当前片 × 片内比例）/ 总字数。MP3 流式没有总时长时，
  // 段号均分会在片间跳变；字数权重让唯一那根章内进度条连续走（ADR-0075：不新增第二条滑杆）。
  const totalChars = st.totalChars ?? 0
  const weighted =
    totalChars > 0
      ? (Math.max(0, st.completedChars ?? 0) + Math.max(0, st.activeFragmentChars ?? 0) * ratio) / totalChars
      : 0
  const pct = count <= 0 ? 0 : totalChars > 0 ? Math.min(1, Math.max(0, weighted)) : value / count
  return { count, ratio, value, pct, readout: segmentLabel(st, t) }
}

/** 语速读数：`{rate}x`。 */
export function rateLabel(st: Pick<ListenReadoutState, 'rate'>, t: Translate): string {
  return t('tts.rateValue', { rate: st.rate })
}

/** 情绪标签的可读名：十键只住 `copy/tts.ts`，组件不持第二张表；越界值按缺省键取词。 */
export function emotionLabelOf(tag: TtsEmotionTag | null | undefined, t: Translate): string {
  return t(`tts.emotion.${isTtsEmotionTag(tag) ? tag : 'neutral'}` as Parameters<Translate>[0])
}

/** 说话人胶囊的成品读数：只说「谁 · 什么情绪」，黄标只是旁侧一枚小警告。 */
export interface CastCapsuleReadout {
  /** 可见字（`苏晴 · 轻声`）。 */
  text: string
  /** 紧凑名（`苏晴`）：收起态 208px 迷你胶囊只放人名不挤爆，完整信息留给 `ariaLabel`。 */
  shortText: string
  /** 无障碍名（把「点此打开演员表」说全）。 */
  ariaLabel: string
  /** 这一片被降级：旁侧黄标（悬停提示，不弹阻塞框）。 */
  degraded: boolean
}

/**
 * 说话人胶囊的唯一判据：有活分片、有说话人、且引擎确实在做分片（T1/T2）。
 * T0 单声没有角色可报；旁白片在播放层就没写 `activeSpeakerName`，这里不必认识内部 id。
 */
export function castCapsuleOf(st: ListenReadoutState, t: Translate): CastCapsuleReadout | null {
  if (st.effectiveTier === null || st.effectiveTier === undefined || st.effectiveTier === 'T0') return null
  if (st.activeFragmentId === null || st.activeFragmentId === undefined) return null
  // 旁白片没有角色名：规划器未归因对白还会把 speakerId 写成 `__narrator__` / 显示名写成
  // `narrator`。两种都按旁白取字典词，绝不把内部占位符或英文裸名上屏。
  const speakerName = st.activeSpeakerName ?? ''
  const narration = isNarratorSpeaker(st.activeSpeakerId) || speakerName === ''
  const name = narration
    ? t('tts.cast.narrator')
    : isProtagonistSpeaker(st.activeSpeakerId) || isProtagonistSpeaker(speakerName)
      ? t('tts.cast.protagonist')
      : speakerName
  const emotion = narration ? t('tts.emotion.neutral') : emotionLabelOf(st.activeEmotionTag, t)
  return {
    text: t('tts.cast.capsule', { name, emotion }),
    shortText: name,
    ariaLabel: t('tts.cast.capsuleAria', { name, emotion }),
    degraded: st.activeDegradedReason !== null && st.activeDegradedReason !== undefined,
  }
}

/** 当前句：空串语义只此一处判——空串回 null（没有当前句），渲染点据此不出这一行。 */
export function lineOf(st: ListenReadoutState): string | null {
  return st.paragraphText === '' ? null : st.paragraphText
}
