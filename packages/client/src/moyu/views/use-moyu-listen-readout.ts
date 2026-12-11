import { useMemo } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ChapterEntry, ListenState, TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenFace } from '../../tts/listen-readout.js'
import type { TtsPlayerState } from '../../tts/listen-session-types.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'
import { resolveListenPrefs } from '../../tts/listen-prefs.js'
import { getTtsDefaults, voiceTableOf, awaitDirectVoices, TtsPlayerError } from '../../tts/player.js'
import { activeFragmentOf } from '../../tts/TtsCastCapsule.js'
import { castCapsuleOf, rateLabel, segmentLabel, timerChoiceLabel } from '../../tts/listen-readout.js'
import { engineLabelOf, sourceLabel } from '../../tts/engine-rows.js'

export interface ListenReadout {
  displayedRate: string
  displayedTimerChoice: TimerChoice
  listenTimerChipValue: string
  displayedEngineId: string
  matchedSource: TtsSourceInfo | null
  displayedEngineLabel: string
  moyuCastActiveFragment: ReturnType<typeof activeFragmentOf>
  moyuCastCapsule: ReturnType<typeof castCapsuleOf>
  idleSettingsBinding: TtsSettingsBinding
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  draftStartChapter: number
  idleStartMode: 'chapterStart' | 'reading'
  draftTimerChoice: TimerChoice
  idleStartPosLabel: string
  listenRate: string
  listenLiveSegments: boolean
  tailListenLabel: string
  listenHalted: number | null
  listenAria: string
  listenChapterLabel: string
  draftEngineId: string
  draftRate: number
  draftVolume: number
  draftVoice: string | null
  savedListen: unknown
}

/** 听书读数：待机/在播两套参数、坞面 aria、设置绑定与起播入口都从这里出。 */
export function useMoyuListenReadout(input: {
  t: Translate
  listen: ListenScope
  tts: TtsPlayerState
  listenFace: ListenFace
  toc: ChapterEntry[] | null
  currentChapter: number
  listenDraft: MoyuListenDraft
  setListenDraft: (update: (prev: MoyuListenDraft) => MoyuListenDraft) => void
  savedListen: Pick<ListenState, 'engineId' | 'voice' | 'rate' | 'volume'> | null
  listenTimer: { counting: boolean; label: string }
  listenSources: TtsSourceInfo[] | null
  onListen: (options?: ListenStartOptions) => void
  setListenPanelOpen: (open: boolean) => void
}): ListenReadout {
  const {
    t,
    listen,
    tts,
    listenFace,
    toc,
    currentChapter,
    listenDraft,
    setListenDraft,
    savedListen,
    listenTimer,
    onListen,
    setListenPanelOpen,
    listenSources,
  } = input
  const idleDefaults = getTtsDefaults()
  // 与起播解析链同源（唯一实现 listen-prefs.ts）：屏上写什么，点起播就用什么。
  const {
    engineId: draftEngineId,
    voice: draftVoice,
    rate: draftRate,
    volume: draftVolume,
  } = resolveListenPrefs(listenDraft, savedListen, idleDefaults)
  const draftTimerChoice = listenDraft.timerChoice ?? null
  const draftStartChapter =
    listenDraft.startChapter !== undefined &&
    toc !== null &&
    listenDraft.startChapter >= 0 &&
    listenDraft.startChapter < toc.length
      ? listenDraft.startChapter
      : currentChapter
  const hasCustomStartChapter = listenDraft.startChapter !== undefined && draftStartChapter !== currentChapter
  const idleStartMode = hasCustomStartChapter || listenDraft.startMode === 'chapterStart' ? 'chapterStart' : 'reading'
  const idleStartPosLabel = hasCustomStartChapter
    ? t('tts.mini.chapter', { n: draftStartChapter + 1 })
    : idleStartMode === 'chapterStart'
      ? t('reader.moyu.listen.posChapterStart')
      : t('reader.moyu.listen.posReading')

  const displayedRate = listen.showing ? rateLabel(tts, t) : rateLabel({ rate: draftRate }, t)
  const displayedTimerChoice = listen.showing ? tts.timerChoice : draftTimerChoice
  const listenTimerChipValue =
    listen.showing && listenTimer.counting ? listenTimer.label : timerChoiceLabel(displayedTimerChoice, t)
  const displayedEngineId = listen.showing ? tts.engineId : draftEngineId
  const matchedSource = listenSources?.find((source) => source.id === displayedEngineId) ?? null
  const displayedEngineLabel =
    matchedSource !== null ? sourceLabel(t, matchedSource) : engineLabelOf(t, displayedEngineId)
  const moyuCastActiveFragment = listen.showing ? activeFragmentOf(tts) : null
  const moyuCastCapsule = listen.showing ? castCapsuleOf(tts, t) : null

  /* 设置视图铺的是全书章名：引用不稳会让千章书在每个揭示 tick 上重建整批 `<option>`
     （与下面 `chapterFiles` 的「70ms 揭示 tick 不带着千章名重算」同一条理由）。 */
  const draftChapterNames = useMemo(() => toc?.map((entry) => entry.name) ?? [], [toc])
  const idleSettingsBinding: TtsSettingsBinding = {
    rate: draftRate,
    volume: draftVolume,
    engineId: draftEngineId,
    voice: draftVoice,
    voiceTable: voiceTableOf(draftEngineId),
    timerChoice: draftTimerChoice,
    chapterIndex: draftStartChapter,
    chapterNames: draftChapterNames,
    onRate: (rate) => setListenDraft((prev) => ({ ...prev, rate })),
    onVolume: (volume) => setListenDraft((prev) => ({ ...prev, volume })),
    onVoice: (voice) => setListenDraft((prev) => ({ ...prev, voice })),
    onTimer: (timerChoice) => setListenDraft((prev) => ({ ...prev, timerChoice })),
    onEngine: async (engineId) => {
      // 换到直出源先等平台语音表，与播放层 `setListenEngine` 同一条判据（判据本身住播放层）。
      if (voiceTableOf(engineId) === 'platform' && engineId !== draftEngineId) {
        const ok = await awaitDirectVoices()
        if (!ok) throw new TtsPlayerError('TTS_NO_VOICES')
      }
      setListenDraft((prev) => ({ ...prev, engineId, voice: null }))
    },
    onChapter: (index) => {
      setListenDraft((prev) => ({ ...prev, startChapter: index, startMode: 'chapterStart' }))
    },
  }

  /**
   * 起播：草稿里的**播放参数**一律带出（看到什么就播什么），`起播定位` 只归控制卡自己的
   * 「开始朗读」——轮尾与菜单的快捷入口按当前阅读位置起播，不替用户跳去卡里预选的另一章。
   */
  const startMoyuListen = (ignoreDraftTarget = false): void => {
    const opts: ListenStartOptions = {
      ...(listenDraft.engineId !== undefined ? { engineId: listenDraft.engineId } : {}),
      ...(listenDraft.voice !== undefined ? { voice: listenDraft.voice } : {}),
      ...(listenDraft.rate !== undefined ? { rate: listenDraft.rate } : {}),
      ...(listenDraft.volume !== undefined ? { volume: listenDraft.volume } : {}),
      ...(listenDraft.timerChoice !== undefined ? { timerChoice: listenDraft.timerChoice } : {}),
      ...(!ignoreDraftTarget && idleStartMode === 'chapterStart'
        ? { target: { chapterIndex: draftStartChapter, paragraphIndex: 0 } }
        : {}),
    }
    setListenPanelOpen(false)
    onListen(Object.keys(opts).length > 0 ? opts : undefined)
  }

  const listenRate = rateLabel(tts, t)
  const listenLiveSegments = listen.showing && listenFace.hasSegments
  const tailListenLabel = !listen.showing
    ? t('reader.moyu.tail.listen')
    : listenFace.busy
      ? t('reader.moyu.tail.pause')
      : t('reader.moyu.tail.resume')
  /* 连败暂停不随弹层一起收起：坞面留一枚错误点，并把停因带进读屏标签（原因文案仍在弹层头行）。
     这是对 `ADR-0125` 决定 4「异常态留字、不静默」的收窄落点，见 `ADR-0129` 决定 3。 */
  const listenHalted = listen.showing ? listenFace.failedHint : null
  const listenAria =
    listenHalted === null
      ? listenLiveSegments
        ? t('reader.moyu.dock.listenActiveAria', { segment: segmentLabel(tts, t) })
        : t('reader.moyu.dock.listenAria')
      : t('reader.moyu.dock.listenHaltedAria', {
          segment: listenLiveSegments ? segmentLabel(tts, t) : t('tts.emptyChapter'),
          n: listenHalted,
        })
  const listenEntry = listen.showing ? toc?.[listen.chapterIndex] : undefined
  const listenChapterLabel = listen.showing
    ? listenEntry === undefined || listenEntry.name.trim() === ''
      ? t('reader.chapterFallback', { n: listen.chapterIndex + 1 })
      : listenEntry.name
    : ''

  return {
    draftStartChapter,
    idleStartMode,
    draftTimerChoice: draftTimerChoice,
    idleStartPosLabel,
    displayedRate,
    displayedTimerChoice: displayedTimerChoice as TimerChoice,
    listenTimerChipValue,
    displayedEngineId,
    matchedSource,
    displayedEngineLabel,
    moyuCastActiveFragment,
    moyuCastCapsule,
    idleSettingsBinding,
    startMoyuListen,
    listenRate,
    listenLiveSegments,
    tailListenLabel,
    listenHalted,
    listenAria,
    listenChapterLabel,
    draftEngineId,
    draftVoice,
    draftRate,
    draftVolume,
    savedListen,
  }
}
