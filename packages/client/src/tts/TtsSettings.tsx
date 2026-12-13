import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { TtsBookCastView, TtsMode, TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import {
  ROUTES,
  TTS_MODES,
  TTS_RATE,
  TTS_RESERVED_ID_PREFIX,
  TTS_VOLUME,
  bodies,
  defaultTtsModeForTier,
  queries,
  ttsModesForTier,
} from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend } from '../app/api.js'
import { useCopy } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { useStore } from '../app/store.js'
import { rangePercent } from '../app/util.js'
import { SIZE_PRESETS, miniBarStore, resetMiniBarSize, setMiniBarSize } from './mini-bar-state.js'
import { pushError } from '../app/transient.js'
import { useDialogContract } from '../ui/dialog.js'
import { engineTierOf } from './cast-tier.js'
import { sourceLabel, engineLabelOf } from './engine-rows.js'
import { listenFaceOf, rateLabel, timerChoiceLabel } from './listen-readout.js'
import { ttsErrorMessage } from './tts-error.js'
import {
  directVoicesStore,
  jumpToChapter,
  refreshListenPlan,
  setListenEngine,
  setListenRate,
  setListenTimer,
  setListenVoice,
  setListenVolume,
  ttsPlayer,
  watchDirectVoices,
} from './player.js'
import type { DirectVoice } from './player.js'

/** 听书设置面的共享件（`ADR-0100`）：阅读器内条与全局迷你条共读同一份行清单与浮层契约——
 *  离开阅读器不该把语速 / 定时 / 引擎 / 音色 / 音量 / 起播章一起丢掉。行序归 `README.md`「听书与有声剧」。
 *  「从阅读位置起播」与上一章 / 下一章动作行仍归 `TtsBar` 自己拼（它读的探针量的是当前打开的书）。
 */
export const RATE = TTS_RATE
export const TIMER_MINUTES = [15, 30, 60] as const

export type TimerChoice = (typeof TIMER_MINUTES)[number] | 'chapter' | null

/** 阅读器条 / 摸鱼控制器的定时钮与设置卡 chip 共用的档位顺序：关闭 → 15 → 30 → 60 → 本章结束；
 *  钮上单击沿这一圈前进一档。 */
export const TIMER_SEQUENCE = [null, ...TIMER_MINUTES, 'chapter'] as const

/** 语速钮单击循环的档位（设置卡滑杆仍可落到 0.1 的任意档）：升幂排列；当前值不在档位上时先落到
 *  下一个更大的档，越过上限回最低档。与 `nextTimerChoice` 同居设置面，阅读器条 / 摸鱼控制器共用这一份。 */
export const RATE_STEPS = [TTS_RATE.min, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, TTS_RATE.max] as const

export function cycleRate(rate: number): number {
  for (const step of RATE_STEPS) {
    if (step > rate) return step
  }
  return RATE_STEPS[0]
}

/** 定时档位单击循环：关闭 → 15 → 30 → 60 → 本章结束 → 关闭。非预设分钟数先落到下一档，没有就落到本章结束。 */
export function nextTimerChoice(choice: number | 'chapter' | null): TimerChoice {
  const at = TIMER_SEQUENCE.findIndex((step) => step === choice)
  if (at >= 0) return TIMER_SEQUENCE[(at + 1) % TIMER_SEQUENCE.length] ?? null
  if (typeof choice !== 'number') return null
  return TIMER_MINUTES.find((minutes) => minutes > choice) ?? 'chapter'
}

/** 设置入口的图示（阅读器条与浮窗共用）：两根滑杆加短竖杆钮——零填实，与播放 / 停止同一套线性语言。
 *  隐喻取「参数可调」不取齿轮：齿轮在 13–14px 下会被读成太阳 / 亮度。 */
export const SETTINGS_ICON = (
  <svg aria-hidden="true" viewBox="0 0 16 16">
    <path d="M2.5 5.5h11M2.5 10.5h11M9 3.8v3.4M6 8.8v3.4" />
  </svg>
)

/** 设置卡片：非模态（没有遮罩），但键盘与焦点走 `useDialogContract` 的同一份契约。头行左边是卡名
 *  （`aria-labelledby` 落点），右边是**中性**关闭钮：原来的第一颗是定时档的「关闭」chip，
 *  按 Enter 会静默取消定时；它同时补上非模态卡缺的可见出口。
 *  顶栏的两颗钮职责不同：左侧「←」只退一级（演员表 → 设置主视图），右侧「✕」始终收整张卡；
 *  `Esc` 跟左侧同义（有二级视图先退，没有才收卡）。 */
export function TtsSettingsPanel({
  label,
  onClose,
  onBack,
  backLabel,
  scrollBody = true,
  children,
}: {
  label: string
  /** 收整张卡（顶栏 ✕，以及没有二级视图时的 Esc）。 */
  onClose: () => void
  /** 二级子视图（如演员表）传入时：顶栏左端挂返回图标按钮，同时作为 Esc 的逐层退回。 */
  onBack?: () => void
  backLabel?: string
  /** 默认整卡滚动；演员表把滚动收到角色列表一层，模式与「当前朗读」固定不动。 */
  scrollBody?: boolean
  children: ReactNode
}): ReactNode {
  const t = useCopy()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const titleId = useId()
  useDialogContract({ panelRef, onClose: onBack ?? onClose })
  return (
    <div
      ref={panelRef}
      className="novel-tts-panel"
      role="dialog"
      aria-labelledby={titleId}
      {...(scrollBody ? {} : { 'data-scroll': 'inner' })}
    >
      <div className="novel-tts-panel-head">
        {onBack !== undefined && (
          <button
            type="button"
            className="novel-tts-panel-back"
            aria-label={backLabel ?? t('tts.cast.backToSettings')}
            title={backLabel ?? t('tts.cast.backToSettings')}
            onClick={onBack}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16">
              <path d="M10 3 5 8l5 5" />
            </svg>
          </button>
        )}
        <span className="novel-tts-panel-title" id={titleId}>
          {label}
        </span>
        <button
          type="button"
          className="novel-tts-panel-close"
          data-dialog-initial={onBack === undefined ? undefined : ''}
          aria-label={t('tts.settingsClose')}
          title={t('tts.settingsClose')}
          onClick={onClose}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      {children}
    </div>
  )
}

/** 直出型音色表：读数取 `player.ts` 的现场，挂载时补一次量并订 `voiceschanged`——只在渲染里同步
 *  `getVoices()` 会把这一行永远藏掉。 */
export function useDirectVoices(): DirectVoice[] {
  const { list } = useStore(directVoicesStore)
  useEffect(watchDirectVoices, [])
  return list
}

/** 原生 `<select>` 弹出列表会按全表最宽 `<option>` 撑开，CSS 裁不到原生菜单；按半角单位收敛单条展示宽度，完整文本留给 `title`。 */
export const SELECT_OPTION_MAX_UNITS = 34

function visualUnits(text: string): number {
  let units = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    units += code >= 0x1100 ? 2 : 1
  }
  return units
}

/** 将下拉选项标签归一化为单行并按视觉半角宽度截断：短文本原样保留，超宽按码点边界收尾 `…`。 */
export function clampSelectOptionLabel(text: string, maxUnits = SELECT_OPTION_MAX_UNITS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (visualUnits(clean) <= maxUnits) return clean
  const limit = Math.max(2, maxUnits - 2)
  let used = 0
  let out = ''
  for (const ch of clean) {
    const w = (ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1
    if (used + w > limit) break
    out += ch
    used += w
  }
  return `${out.trimEnd()}…`
}

/** 音色行的读面：平台表带语区，订阅与宿主源的音色表只有名字——同一张 select 吃两种来源。 */
type VoiceRow = { id: string; name: string; lang?: string }

/** 设置行可选外部绑定：缺席时直连正在播的 `ttsPlayer`；摸鱼待机未开播前由调用方接入草稿状态，
 *  让用户先调语速 / 音量 / 音色 / 定时 / 引擎 / 起播章再开播，且不触碰他书在播会话。 */
export interface TtsSettingsBinding {
  rate: number
  volume: number
  engineId: string
  voice: string | null
  voiceTable: 'platform' | 'engine'
  timerChoice: number | 'chapter' | null
  chapterIndex: number
  chapterNames: readonly string[]
  onRate: (rate: number) => void
  onVolume: (volume: number) => void
  onVoice: (voice: string | null) => void
  onTimer: (choice: TimerChoice) => void
  onEngine: (engineId: string) => Promise<void> | void
  onChapter: (index: number) => Promise<void> | void
}

/** 六行设置（语速 / 音量 / 音色 / 定时 / 引擎 / 起播章）+ T1/T2 朗读模式与演员表入口。
 *  T0 引擎不渲染模式切换与演员表死入口（`ADR-0130` / `README.md`「听书与有声剧」）。 */
export function TtsSettingsRows({
  sources,
  surface,
  binding,
  bookKey,
  onOpenCast,
}: {
  sources: TtsSourceInfo[] | null
  /** 哪一份设置面在摆这张卡：浮窗尺寸是浮窗自己的现场，只投影给 `float`（`ADR-0080`）。 */
  surface: 'float' | 'bar'
  binding?: TtsSettingsBinding
  /** 当前书键：供在设置首页就地切换朗读模式（缺席时读取正在播的 `ttsPlayer.bookKey`）。 */
  bookKey?: string | null
  /** 切到卡内的演员表视图（同一个角落容器；`ADR-0037` 不许另开第二角）。 */
  onOpenCast?: () => void
}): ReactNode {
  const t = useCopy()
  const st = useStore(ttsPlayer)
  const mini = useStore(miniBarStore)
  // 音色行看哪张表是上屏投影的一部分（直出型 = 平台表，字节型 = 引擎源声明），组件不自己拿 mode 判。
  const face = listenFaceOf(st)

  const activeRate = binding === undefined ? st.rate : binding.rate
  const activeVolume = binding === undefined ? st.volume : binding.volume
  const activeEngineId = binding === undefined ? st.engineId : binding.engineId
  const activeVoiceTable = binding === undefined ? face.voiceTable : binding.voiceTable
  const activeTimerChoice = binding === undefined ? st.timerChoice : binding.timerChoice
  const activeChapterIndex = binding === undefined ? st.chapterIndex : binding.chapterIndex
  const activeChapterNames = binding === undefined ? st.chapterNames : binding.chapterNames

  const effectiveBookKey = bookKey ?? st.bookKey
  const hasBinding = binding !== undefined
  const narratorScopedEngine = activeVoiceTable === 'engine' && !activeEngineId.startsWith(TTS_RESERVED_ID_PREFIX)
  // 清单未到时按最宽档放行（与 `cast-tier.ts` 的 engineTierOf 同一判据）：别让网络读面把入口锁死。
  const tier = engineTierOf(sources, activeEngineId)
  const showCastSection = tier !== 'T0' && onOpenCast !== undefined

  type CastSnapshot = {
    bookKey: string
    engineId: string
    mode: TtsMode
    narratorScoped: boolean
    narratorVoiceId: string | null
  }
  const [fetchedCast, setFetchedCast] = useState<CastSnapshot | null>(null)
  const [optimisticMode, setOptimisticMode] = useState<TtsMode | null>(null)
  const [optimisticVoice, setOptimisticVoice] = useState<{
    bookKey: string
    engineId: string
    voice: string | null
  } | null>(null)
  const [modeBusy, setModeBusy] = useState(false)
  const voiceSaveSeqRef = useRef(0)
  const pendingRollbackVoiceRef = useRef<{
    bookKey: string | null
    engineId: string
    voice: string | null
  } | null>(null)
  const activeContextRef = useRef({ bookKey: effectiveBookKey, engineId: activeEngineId })
  activeContextRef.current = { bookKey: effectiveBookKey, engineId: activeEngineId }

  useEffect(() => {
    setFetchedCast(null)
    setOptimisticMode(null)
    setOptimisticVoice(null)
    pendingRollbackVoiceRef.current = null
    const needCast = showCastSection || (hasBinding && narratorScopedEngine)
    if (!needCast || effectiveBookKey === null) return
    if (!hasBinding && st.activeMode !== null) return
    let alive = true
    void apiGet<TtsBookCastView>(queries.ttsCast({ bookKey: effectiveBookKey, engineId: activeEngineId, lite: true }))
      .then((view) => {
        if (!alive) return
        setFetchedCast({
          bookKey: effectiveBookKey,
          engineId: activeEngineId,
          mode: view.mode,
          narratorScoped: view.narratorScoped === true,
          narratorVoiceId: view.narratorVoiceId,
        })
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [showCastSection, hasBinding, narratorScopedEngine, effectiveBookKey, activeEngineId, st.activeMode])

  const castMatching =
    fetchedCast !== null && fetchedCast.bookKey === effectiveBookKey && fetchedCast.engineId === activeEngineId
      ? fetchedCast
      : null
  const matchingOptimisticVoice =
    optimisticVoice !== null &&
    optimisticVoice.bookKey === effectiveBookKey &&
    optimisticVoice.engineId === activeEngineId
      ? optimisticVoice
      : null
  const fetchedMode = castMatching?.mode ?? null
  const activeVoice =
    binding === undefined
      ? st.voice
      : matchingOptimisticVoice !== null
        ? matchingOptimisticVoice.voice
        : narratorScopedEngine && castMatching !== null && castMatching.narratorScoped
          ? castMatching.narratorVoiceId
          : binding.voice

  const currentMode: TtsMode | null =
    tier === 'T0'
      ? null
      : (optimisticMode ?? (binding === undefined ? st.activeMode : null) ?? fetchedMode ?? defaultTtsModeForTier(tier))

  /** 选角写口的**唯一入口**：模式与旁白都从这里发，别在事件处理里再手抄一份 body 与错误映射。 */
  const saveCast = (patch: { mode?: TtsMode; narratorVoiceId?: string }): Promise<TtsBookCastView> | null => {
    if (effectiveBookKey === null) return null
    return apiSend<TtsBookCastView>(
      ROUTES.ttsCastPut,
      bodies.ttsCastPut({ bookKey: effectiveBookKey, engine: activeEngineId, ...patch }),
    )
  }

  const switchMode = (nextMode: TtsMode): void => {
    if (effectiveBookKey === null || modeBusy) return
    if (tier === 'T1' && nextMode === 'expressive') return
    const targetBook = effectiveBookKey
    const targetEngine = activeEngineId
    setOptimisticMode(nextMode)
    setModeBusy(true)
    void saveCast({ mode: nextMode })?.then(
      (view) => {
        setFetchedCast({
          bookKey: targetBook,
          engineId: targetEngine,
          mode: view.mode,
          narratorScoped: view.narratorScoped === true,
          narratorVoiceId: view.narratorVoiceId,
        })
        setOptimisticMode(null)
        setModeBusy(false)
        if (binding === undefined) {
          void refreshListenPlan().catch((error: unknown) => {
            // 模式已落库，但这一章仍会按旧计划播放：不许静默，给下次起播留一句可行动提示
            pushError(t('tts.mode.savedNoRefresh', { detail: ttsErrorMessage(t, error) }))
          })
        }
      },
      (error: unknown) => {
        setOptimisticMode(null)
        setModeBusy(false)
        pushError(ttsErrorMessage(t, error))
      },
    )
  }

  const platformVoices: VoiceRow[] = useDirectVoices()
  const voices: VoiceRow[] | null =
    activeVoiceTable === 'platform'
      ? platformVoices.length > 0
        ? platformVoices
        : null
      : (sources?.find((source) => source.id === activeEngineId)?.voices ?? null)
  const voiceValue = voices?.some((voice) => voice.id === activeVoice) === true ? (activeVoice ?? '') : ''

  // 档位读会话自己（`ttsPlayer`）或待机绑定草稿，不读组件本地态。
  const timerChoice = activeTimerChoice
  const setTimer = (choice: TimerChoice): void => {
    if (binding === undefined) setListenTimer(choice)
    else binding.onTimer(choice)
  }

  const engineIds = sources?.map((source) => source.id) ?? []
  const engineOptions = sources ?? []
  const chapterFullTitle = (index: number): string => {
    const prefix = t('tts.mini.chapter', { n: index + 1 })
    const cleanName = (activeChapterNames[index] ?? '').replace(/\s+/g, ' ').trim()
    return cleanName === '' ? prefix : `${prefix} ${cleanName}`
  }
  const currentChapterTitle =
    activeChapterIndex >= 0 && activeChapterIndex < activeChapterNames.length
      ? chapterFullTitle(activeChapterIndex)
      : undefined
  // 全书章名一次铺成 option：元素数组按章名清单 memo，段间推进时 React 拿到同一批引用即可跳过协调。
  const chapterOptions = useMemo(
    () =>
      activeChapterNames.map((name, index) => {
        const prefix = t('tts.mini.chapter', { n: index + 1 })
        const cleanName = name.replace(/\s+/g, ' ').trim()
        const full = cleanName === '' ? prefix : `${prefix} ${cleanName}`
        return (
          <option key={index} value={index} title={full}>
            {clampSelectOptionLabel(full)}
          </option>
        )
      }),
    [activeChapterNames, t],
  )

  return (
    <>
      <div className="novel-tts-group">
        <div className="novel-tts-row">
          <span className="novel-tts-label">{t('tts.rate')}</span>
          <input
            className="novel-tts-range"
            type="range"
            min={RATE.min}
            max={RATE.max}
            step={RATE.step}
            aria-label={t('tts.rate')}
            value={activeRate}
            style={{ '--novel-range-fill': rangePercent(activeRate, RATE.min, RATE.max) } as CSSProperties}
            onChange={(event) => {
              const next = Number(event.target.value)
              if (binding === undefined) setListenRate(next)
              else binding.onRate(next)
            }}
          />
          <span className="novel-tts-val">{rateLabel({ rate: activeRate }, t)}</span>
        </div>
        <div className="novel-tts-row">
          <span className="novel-tts-label">{t('tts.volume')}</span>
          <input
            className="novel-tts-range"
            type="range"
            min={TTS_VOLUME.min}
            max={TTS_VOLUME.max}
            step={TTS_VOLUME.step}
            aria-label={t('tts.volume')}
            value={activeVolume}
            style={
              { '--novel-range-fill': rangePercent(activeVolume, TTS_VOLUME.min, TTS_VOLUME.max) } as CSSProperties
            }
            onChange={(event) => {
              const next = Number(event.target.value)
              if (binding === undefined) setListenVolume(next)
              else binding.onVolume(next)
            }}
          />
          <span className="novel-tts-val">{t('tts.volumeValue', { percent: Math.round(activeVolume * 100) })}</span>
        </div>
        {voices !== null && (
          <div className="novel-tts-row">
            <span className="novel-tts-label">{t('tts.voice')}</span>
            <span className="novel-select-wrap">
              <select
                className="novel-tts-select"
                aria-label={t('tts.voice')}
                value={voiceValue}
                onChange={(event) => {
                  const next = event.target.value === '' ? null : event.target.value
                  const persist = narratorScopedEngine ? saveCast({ narratorVoiceId: next ?? '' }) : null
                  if (binding === undefined) {
                    // builtin: / platform 不走 /tts/cast 选角落盘；分片模式下先落盘再重拉计划，防止清空旁白时 GET /tts/plan 跑在 PUT /tts/cast 前读回旧旁白。
                    if (persist !== null) {
                      const seq = ++voiceSaveSeqRef.current
                      const targetBook = effectiveBookKey
                      const targetEngine = activeEngineId
                      if (
                        pendingRollbackVoiceRef.current === null ||
                        pendingRollbackVoiceRef.current.bookKey !== targetBook ||
                        pendingRollbackVoiceRef.current.engineId !== targetEngine
                      ) {
                        pendingRollbackVoiceRef.current = {
                          bookKey: targetBook,
                          engineId: targetEngine,
                          voice: ttsPlayer.get().voice,
                        }
                      }
                      const deferred = setListenVoice(next, { deferPlanRefresh: true })
                      void persist.then(
                        () => {
                          if (voiceSaveSeqRef.current === seq) pendingRollbackVoiceRef.current = null
                          const now = ttsPlayer.get()
                          if (
                            deferred &&
                            voiceSaveSeqRef.current === seq &&
                            now.bookKey === targetBook &&
                            now.engineId === targetEngine
                          ) {
                            void refreshListenPlan({ restartOnNull: true }).catch(() => undefined)
                          }
                        },
                        (error: unknown) => {
                          pushError(ttsErrorMessage(t, error))
                          if (voiceSaveSeqRef.current !== seq) return
                          const rollbackVoice = pendingRollbackVoiceRef.current?.voice ?? null
                          pendingRollbackVoiceRef.current = null
                          const now = ttsPlayer.get()
                          if (now.bookKey === targetBook && now.engineId === targetEngine) {
                            const revertDeferred = setListenVoice(rollbackVoice, { deferPlanRefresh: deferred })
                            if (revertDeferred) {
                              void refreshListenPlan({ restartOnNull: true }).catch(() => undefined)
                            }
                          }
                        },
                      )
                    } else {
                      setListenVoice(next)
                    }
                  } else if (persist !== null && effectiveBookKey !== null) {
                    const seq = ++voiceSaveSeqRef.current
                    const targetBook = effectiveBookKey
                    const targetEngine = activeEngineId
                    if (
                      pendingRollbackVoiceRef.current === null ||
                      pendingRollbackVoiceRef.current.bookKey !== targetBook ||
                      pendingRollbackVoiceRef.current.engineId !== targetEngine
                    ) {
                      pendingRollbackVoiceRef.current = {
                        bookKey: targetBook,
                        engineId: targetEngine,
                        voice: activeVoice,
                      }
                    }
                    setOptimisticVoice({ bookKey: targetBook, engineId: targetEngine, voice: next })
                    binding.onVoice(next)
                    void persist.then(
                      (view) => {
                        if (voiceSaveSeqRef.current !== seq) return
                        pendingRollbackVoiceRef.current = null
                        if (
                          activeContextRef.current.bookKey === targetBook &&
                          activeContextRef.current.engineId === targetEngine
                        ) {
                          setFetchedCast({
                            bookKey: targetBook,
                            engineId: targetEngine,
                            mode: view.mode,
                            narratorScoped: view.narratorScoped === true,
                            narratorVoiceId: view.narratorVoiceId,
                          })
                          setOptimisticVoice(null)
                        }
                      },
                      (error: unknown) => {
                        pushError(ttsErrorMessage(t, error))
                        if (voiceSaveSeqRef.current !== seq) return
                        const rollbackVoice = pendingRollbackVoiceRef.current?.voice ?? null
                        pendingRollbackVoiceRef.current = null
                        if (
                          activeContextRef.current.bookKey === targetBook &&
                          activeContextRef.current.engineId === targetEngine
                        ) {
                          setOptimisticVoice(null)
                          binding.onVoice(rollbackVoice)
                        }
                      },
                    )
                  } else {
                    binding.onVoice(next)
                  }
                }}
              >
                <option value="">{t('tts.voiceDefault')}</option>
                {/* 平台音色带语区（见 `browserTtsVoices`）：几十支跨语种的音色只给名字就是让用户盲选。 */}
                {voices.map((voice) => {
                  const lang = voice.lang ?? ''
                  const full = lang ? t('tts.voiceOption', { name: voice.name, lang }) : voice.name
                  const display = (() => {
                    if (!lang) return clampSelectOptionLabel(voice.name)
                    const cleanFull = full.replace(/\s+/g, ' ').trim()
                    if (visualUnits(cleanFull) <= SELECT_OPTION_MAX_UNITS) return cleanFull
                    const suffixUnits = visualUnits(t('tts.voiceOption', { name: '', lang }))
                    const nameBudget = Math.max(8, SELECT_OPTION_MAX_UNITS - suffixUnits)
                    return t('tts.voiceOption', { name: clampSelectOptionLabel(voice.name, nameBudget), lang })
                  })()
                  return (
                    <option key={voice.id} value={voice.id} title={full}>
                      {display}
                    </option>
                  )
                })}
              </select>
              <svg className="novel-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m4 6 4 4 4-4" />
              </svg>
            </span>
          </div>
        )}
      </div>

      <div className="novel-tts-group">
        <div className="novel-tts-row">
          <span className="novel-tts-label">{t('tts.timer')}</span>
          <div className="novel-tts-timer-grid">
            {TIMER_SEQUENCE.map((choice) => (
              <button
                key={choice === null ? 'off' : choice}
                type="button"
                className={timerChoice === choice ? 'novel-chip on' : 'novel-chip'}
                aria-pressed={timerChoice === choice}
                onClick={() => {
                  setTimer(choice)
                }}
              >
                {timerChoiceLabel(choice, t)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="novel-tts-group">
        <div className="novel-tts-row">
          <span className="novel-tts-label">{t('tts.engine')}</span>
          <span className="novel-select-wrap">
            <select
              className="novel-tts-select"
              aria-label={t('tts.engine')}
              value={activeEngineId}
              onChange={(event) => {
                // 换到直出源要先等语音表（等待与判据都在 `setListenEngine`）；失败时 DOM 的受控值必须写回实际生效值。
                const select = event.currentTarget
                const nextEngine = select.value
                runSelectAction(
                  () => (binding === undefined ? setListenEngine(nextEngine) : binding.onEngine(nextEngine)),
                  (error) => {
                    select.value = binding === undefined ? ttsPlayer.get().engineId : activeEngineId
                    pushError(ttsErrorMessage(t, error))
                  },
                )
              }}
            >
              {/* 清单未到 / 当前引擎已不在清单里：仍把现值摆出来（选中态不说谎），不静默换成别的引擎。 */}
              {(sources === null || !engineIds.includes(activeEngineId)) &&
                (() => {
                  const label = engineLabelOf(t, activeEngineId)
                  return (
                    <option value={activeEngineId} title={label}>
                      {clampSelectOptionLabel(label)}
                    </option>
                  )
                })()}
              {engineOptions.map((source) => {
                const label = sourceLabel(t, source)
                return (
                  <option key={source.id} value={source.id} title={label}>
                    {clampSelectOptionLabel(label)}
                  </option>
                )
              })}
            </select>
            <svg className="novel-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4 6 4 4 4-4" />
            </svg>
          </span>
        </div>
        {(binding === undefined || activeChapterNames.length > 0) && (
          <div className="novel-tts-row">
            <span className="novel-tts-label">{t('tts.startChapter')}</span>
            <span className="novel-select-wrap">
              <select
                className="novel-tts-select"
                aria-label={t('tts.startChapter')}
                title={currentChapterTitle}
                value={activeChapterIndex}
                onChange={(event) => {
                  // 与引擎下拉同一条：跳章失败时选中的章没有生效，受控值写回实际会话的章号。
                  const select = event.currentTarget
                  const nextIndex = Number(select.value)
                  runSelectAction(
                    () => (binding === undefined ? jumpToChapter(nextIndex) : binding.onChapter(nextIndex)),
                    (error) => {
                      select.value = String(binding === undefined ? ttsPlayer.get().chapterIndex : activeChapterIndex)
                      pushError(ttsErrorMessage(t, error))
                    },
                  )
                }}
              >
                {chapterOptions}
              </select>
              <svg className="novel-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
                <path d="m4 6 4 4 4-4" />
              </svg>
            </span>
          </div>
        )}
        {surface === 'float' ? (
          <div className="novel-tts-row">
            <span className="novel-tts-label">{t('tts.floatSize')}</span>
            <div className="novel-tts-float-sizes">
              {SIZE_PRESETS.map((preset) => {
                const on = presetOn(preset.width, preset.height, mini.w, mini.h)
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={on ? 'novel-tts-chip on' : 'novel-tts-chip'}
                    aria-pressed={on}
                    onClick={() => {
                      setMiniBarSize(preset.width, preset.height)
                    }}
                  >
                    {t(`tts.floatSize.${preset.id}`)}
                  </button>
                )
              })}
              <button type="button" className="novel-tts-chip" onClick={resetMiniBarSize}>
                {t('tts.floatSizeReset')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {showCastSection && (
        <div className="novel-tts-group">
          {effectiveBookKey !== null && (
            <div className="novel-tts-row">
              <span className="novel-tts-label">{t('tts.mode.label')}</span>
              <div className="novel-tts-mode-grid">
                {TTS_MODES.map((mode) => {
                  const allowed = ttsModesForTier(tier).includes(mode)
                  const label = t(`tts.mode.${mode}` as Parameters<Translate>[0])
                  const active = currentMode === mode
                  return (
                    <button
                      key={mode}
                      type="button"
                      className={active ? 'novel-chip on' : 'novel-chip'}
                      aria-pressed={active}
                      disabled={!allowed || modeBusy}
                      title={allowed ? label : t('tts.mode.tierLocked', { mode: label })}
                      onClick={() => {
                        switchMode(mode)
                      }}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          <button type="button" className="novel-tts-cast-entry" onClick={onOpenCast}>
            <span className="novel-tts-cast-entry-text">
              <span className="novel-tts-cast-entry-title">{t('tts.cast.open')}</span>
              <span className="novel-tts-cast-entry-hint">{t('tts.cast.entryHint')}</span>
            </span>
            <svg className="novel-tts-cast-entry-chev" aria-hidden="true" viewBox="0 0 16 16">
              <path d="M6 3l5 5-5 5" />
            </svg>
          </button>
        </div>
      )}
    </>
  )
}

/** 同步执行 select 变更动作（避免无谓推迟到微任务），并统一兜住同步抛错与异步 reject。 */
function runSelectAction(apply: () => Promise<void> | void, onError: (error: unknown) => void): void {
  try {
    void Promise.resolve(apply()).catch(onError)
  } catch (error: unknown) {
    onError(error)
  }
}

/** 档位高亮：两轴都没调过时算缺省档（中）；否则按两轴数值匹配。 */
function presetOn(width: number, height: number, w: number | null, h: number | null): boolean {
  const current = { w: w ?? DEFAULT_PRESET.width, h: h ?? DEFAULT_PRESET.height }
  return current.w === width && current.h === height
}

const DEFAULT_PRESET = SIZE_PRESETS[1]

/** 两处设置面共用同一句位置提示，不在各条上另写抄本。 */
export function TtsSettingsNote(): ReactNode {
  const t = useCopy()
  return <div className="novel-tts-note">{t('tts.positionNote')}</div>
}
