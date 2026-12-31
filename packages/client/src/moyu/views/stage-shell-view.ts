import { createRef, useEffect, useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import type { ChapterEntry, ListenState, TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import type { Translate } from '../../copy/index.js'
import { displayChapterTitle } from '../../app/util.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenFace } from '../../tts/listen-readout.js'
import type { TtsPlayerState } from '../../tts/listen-session-types.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'
import { resolveListenPrefs } from '../../tts/listen-prefs.js'
import { getTtsDefaults, voiceTableOf, awaitDirectVoices, TtsPlayerError } from '../../tts/player.js'
import { activeFragmentOf } from '../../tts/TtsCastCapsule.js'
import { castCapsuleOf, rateLabel } from '../../tts/listen-readout.js'
import { engineLabelOf, sourceLabel } from '../../tts/engine-rows.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import { paragraphSlotOf } from '../../reader/reader-paragraph.js'
import {
  MOYU_QUICK_DOCK_INSET,
  MOYU_QUICK_MAX_WIDTH,
  MOYU_QUICK_MIN_WIDTH,
  MOYU_QUICK_TOP_OFFSET,
  MOYU_STAGE_FALLBACK_WIDTH,
  clampMoyuDockWidth,
  moyuDefaultDockWidthOf,
  moyuDockWidthBoundsOf,
} from '../geometry.js'
import { measureMoyuStageRect } from '../stage-chrome.js'
import { nextPhase } from '../stream.js'
import {
  averageChapterCharsOf,
  bookCharsOf,
  bookProgressOf,
  chapterFractionForView,
  remainingCharsOf,
  remainingMinutesOf,
} from '../metrics.js'
import { MoyuStageShell } from './stage-shell.js'
import type { MoyuStageShellState } from './stage-shell.js'
import type { MoyuTurnProjection } from './MoyuBody.js'

/** 舞台 DOM 锚点登记：按钮 ref、坞盒、树与标签条都在外壳模块里，不再摊在舞台函数体。 */
export interface MoyuStageRefs {
  stageRoot: RefObject<HTMLDivElement | null>
  dock: RefObject<HTMLElement | null>
  tree: RefObject<HTMLDivElement | null>
  stripTabs: RefObject<HTMLDivElement | null>
  chapterList: RefObject<HTMLDivElement | null>
  addTabBtn: RefObject<HTMLButtonElement | null>
  filesMoreBtn: RefObject<HTMLButtonElement | null>
  searchSettingsBtn: RefObject<HTMLButtonElement | null>
  moreBtn: RefObject<HTMLButtonElement | null>
  viewsBtn: RefObject<HTMLButtonElement | null>
  commandBtn: RefObject<HTMLButtonElement | null>
  workspaceBtn: RefObject<HTMLButtonElement | null>
  presetBtn: RefObject<HTMLButtonElement | null>
  permissionBtn: RefObject<HTMLButtonElement | null>
  chapterBtn: RefObject<HTMLButtonElement | null>
  chapterDetailBtn: RefObject<HTMLButtonElement | null>
  readingStatsBtn: RefObject<HTMLButtonElement | null>
  listenBtn: RefObject<HTMLButtonElement | null>
  listenSettingsBtn: RefObject<HTMLButtonElement | null>
}

export function createMoyuStageRefs(): MoyuStageRefs {
  return {
    stageRoot: createRef<HTMLDivElement>(),
    dock: createRef<HTMLElement>(),
    tree: createRef<HTMLDivElement>(),
    stripTabs: createRef<HTMLDivElement>(),
    chapterList: createRef<HTMLDivElement>(),
    addTabBtn: createRef<HTMLButtonElement>(),
    filesMoreBtn: createRef<HTMLButtonElement>(),
    searchSettingsBtn: createRef<HTMLButtonElement>(),
    moreBtn: createRef<HTMLButtonElement>(),
    viewsBtn: createRef<HTMLButtonElement>(),
    commandBtn: createRef<HTMLButtonElement>(),
    workspaceBtn: createRef<HTMLButtonElement>(),
    presetBtn: createRef<HTMLButtonElement>(),
    permissionBtn: createRef<HTMLButtonElement>(),
    chapterBtn: createRef<HTMLButtonElement>(),
    chapterDetailBtn: createRef<HTMLButtonElement>(),
    readingStatsBtn: createRef<HTMLButtonElement>(),
    listenBtn: createRef<HTMLButtonElement>(),
    listenSettingsBtn: createRef<HTMLButtonElement>(),
  }
}

export function dockMetricsOf(state: Pick<MoyuStageShellState, 'stageRect' | 'savedDockWidth' | 'dragDockWidth'>): {
  stageWidth: number
  dockBounds: ReturnType<typeof moyuDockWidthBoundsOf>
  dockWidth: number
} {
  const stageWidth = state.stageRect?.width ?? MOYU_STAGE_FALLBACK_WIDTH
  const dockBounds = moyuDockWidthBoundsOf(stageWidth)
  const dockWidth =
    state.dragDockWidth ??
    (state.savedDockWidth === null
      ? moyuDefaultDockWidthOf(stageWidth)
      : clampMoyuDockWidth(state.savedDockWidth, stageWidth))
  return { stageWidth, dockBounds, dockWidth }
}

/** 舞台外壳的 React 装配：实例生命周期、窗口尺寸联动、坞宽/测宽与快速打开定位。 */
export function useMoyuStageShell(defaultDockOpen: boolean | undefined): {
  shell: MoyuStageShell
  refs: MoyuStageRefs
} {
  const shellRef = useRef<MoyuStageShell | null>(null)
  if (shellRef.current === null) shellRef.current = new MoyuStageShell(defaultDockOpen)
  const shell = shellRef.current
  const refsRef = useRef<MoyuStageRefs | null>(null)
  if (refsRef.current === null) refsRef.current = createMoyuStageRefs()
  const refs = refsRef.current

  useEffect(() => {
    const close = (): void => shell.dismissTransientMenus()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [shell])

  useEffect(() => () => shell.dispose(), [shell])

  useIsomorphicLayoutEffect(() => {
    const update = (): void => {
      const root = refs.stageRoot.current
      shell.setStageRect(root === null ? null : measureMoyuStageRect(root))
    }
    update()
    const port = refs.stageRoot.current?.closest<HTMLElement>('[data-novel-main]') ?? null
    const observer = typeof ResizeObserver === 'undefined' || port === null ? null : new ResizeObserver(update)
    if (port !== null) observer?.observe(port)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [shell, refs])

  useEffect(() => {
    let stop: (() => void) | null = null
    const teardown = (): void => {
      stop?.()
      stop = null
    }
    const sync = (): void => {
      if (!shell.state.quickOpen) {
        teardown()
        shell.setQuickBox(null)
        return
      }
      if (stop !== null) return
      const measure = (): void => {
        const rect = refs.dock.current?.getBoundingClientRect() ?? null
        if (rect === null || rect.width <= 0) {
          shell.setQuickBox(null)
          return
        }
        const width = Math.max(
          MOYU_QUICK_MIN_WIDTH,
          Math.min(MOYU_QUICK_MAX_WIDTH, Math.round(rect.width - MOYU_QUICK_DOCK_INSET)),
        )
        shell.setQuickBox({
          left: Math.round(rect.left + (rect.width - width) / 2),
          top: Math.round(rect.top + MOYU_QUICK_TOP_OFFSET),
          width,
        })
      }
      window.addEventListener('resize', measure)
      const dock = refs.dock.current
      const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
      if (observer !== null && dock !== null) observer.observe(dock)
      stop = () => {
        window.removeEventListener('resize', measure)
        observer?.disconnect()
      }
      // 首次测量会同步通知订阅者，先登记清理函数再写坐标，防止重入重复注册。
      measure()
    }
    const off = shell.subscribe(sync)
    sync()
    return () => {
      off()
      teardown()
    }
  }, [shell, refs])

  return { shell, refs }
}

export interface DockMetricsInput {
  t: Translate
  revealed: number
  totalChars: number
  toc: ChapterEntry[] | null
  currentChapter: number
  currentContent: ReaderSessionState['chapters'][number]
  currentProjection: MoyuTurnProjection
  readingPos: ReadingPosition | null
  chapterTail: { chapter: number; tail: boolean }
  streaming: boolean
  turnProjections: MoyuTurnProjection[]
}

/** 状态坞读数：四格读数、章末判定与位置槽位。 */
export function useMoyuDockMetrics(input: DockMetricsInput) {
  const {
    t,
    revealed,
    totalChars,
    toc,
    currentChapter,
    currentContent,
    currentProjection,
    readingPos,
    chapterTail,
    streaming,
    turnProjections,
  } = input
  const phase = nextPhase(revealed, totalChars, toc !== null && currentChapter === toc.length - 1 && totalChars > 0)
  const totalChapters = toc?.length ?? 0
  const chapterChars = currentProjection.chars
  const hasChapterText = currentContent !== null && chapterChars > 0
  const chapterParagraphStarts = currentProjection.paragraphStarts
  const chapterParagraphChars = currentProjection.paragraphChars
  const readingSlot =
    readingPos !== null && readingPos.chapterIndex === currentChapter
      ? paragraphSlotOf(chapterParagraphStarts, readingPos.paragraphIndex)
      : -1
  const atChapterTail = chapterTail.chapter === currentChapter && chapterTail.tail
  const chapterFraction = chapterFractionForView({
    hasChapterText,
    streaming,
    atChapterTail,
    lengths: chapterParagraphChars,
    paragraphIndex: readingSlot === -1 ? null : readingSlot,
  })
  const remainingMinutes = hasChapterText ? remainingMinutesOf(chapterChars, chapterFraction) : null
  const chapterMinutes = hasChapterText ? remainingMinutesOf(chapterChars, 0) : null
  const bookProgress = bookProgressOf(currentChapter, chapterFraction, totalChapters)
  const averageChapterChars = useMemo(
    () => averageChapterCharsOf(turnProjections.map((projection) => projection.chars)),
    [turnProjections],
  )
  const bookChars = averageChapterChars === null ? null : bookCharsOf(averageChapterChars, totalChapters)
  const leftChars =
    averageChapterChars === null
      ? null
      : remainingCharsOf(averageChapterChars, currentChapter, chapterFraction, totalChapters)
  const chapterProgressLabel =
    totalChapters > 0 ? t('reader.moyu.dock.chapters', { current: currentChapter + 1, total: totalChapters }) : '—'
  const chapterProgressAria =
    totalChapters > 0
      ? t('reader.moyu.dock.chaptersAria', { current: currentChapter + 1, total: totalChapters })
      : t('reader.moyu.dock.chapterMenu')
  const bookProgressLabel = totalChapters > 0 ? `${bookProgress}%` : '—'
  const bookProgressPercentText =
    totalChapters > 0 ? t('reader.moyu.dock.progressAria', { percent: bookProgress }) : null
  const bookProgressAria = bookProgressPercentText ?? t('reader.moyu.dock.stats')
  const bookProgressDetail = bookProgressPercentText ?? '—'
  const remainingAria = !hasChapterText
    ? t('reader.moyu.dock.chapterDetail')
    : remainingMinutes === null
      ? t('reader.moyu.dock.remainingDone')
      : t('reader.moyu.dock.remainingAria', { minutes: remainingMinutes })
  return {
    phase,
    totalChapters,
    chapterChars,
    hasChapterText,
    chapterParagraphStarts,
    chapterParagraphChars,
    readingSlot,
    atChapterTail,
    chapterFraction,
    remainingMinutes,
    chapterMinutes,
    bookProgress,
    averageChapterChars,
    bookChars,
    leftChars,
    chapterProgressLabel,
    chapterProgressAria,
    bookProgressLabel,
    bookProgressPercentText,
    bookProgressAria,
    bookProgressDetail,
    remainingAria,
  }
}

/** 舞台外壳的 ESC 事件挂载辅助（把 Controller 的浅现场与 DOM 回调收敛在一处）。 */
export function focusDockTabOrTree(refs: MoyuStageRefs): void {
  window.requestAnimationFrame(() => {
    const activeTab = refs.dock.current?.querySelector<HTMLElement>(
      '.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-main',
    )
    if (activeTab !== null && activeTab !== undefined) {
      activeTab.focus()
      return
    }
    refs.tree.current?.focus()
  })
}

/* ── 听书读数与起播入口 ── */

export interface ListenReadout {
  displayedRate: string
  displayedTimerChoice: TimerChoice
  displayedEngineId: string
  matchedSource: TtsSourceInfo | null
  displayedEngineLabel: string
  moyuCastActiveFragment: ReturnType<typeof activeFragmentOf>
  moyuCastCapsule: ReturnType<typeof castCapsuleOf>
  idleSettingsBinding: TtsSettingsBinding
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  idleStartMode: 'chapterStart' | 'reading'
  draftTimerChoice: TimerChoice
  idleStartPosLabel: string
  tailListenLabel: string
  listenChapterLabel: string
  draftRate: number
  listenSources: TtsSourceInfo[] | null
}

/** 待机草稿里的播放参数（不含起播定位：`target` 是控制卡的「开始朗读」专属）。
 *  `startMoyuListen` 与「从本段听」共用同一份构造，避免两处参数集合各自漂移。 */
export function moyuDraftAudioOverrides(listenDraft: MoyuListenDraft): Omit<ListenStartOptions, 'target'> {
  return {
    ...(listenDraft.engineId !== undefined ? { engineId: listenDraft.engineId } : {}),
    ...(listenDraft.voice !== undefined ? { voice: listenDraft.voice } : {}),
    ...(listenDraft.rate !== undefined ? { rate: listenDraft.rate } : {}),
    ...(listenDraft.volume !== undefined ? { volume: listenDraft.volume } : {}),
    ...(listenDraft.timerChoice !== undefined ? { timerChoice: listenDraft.timerChoice } : {}),
  }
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
      setListenDraft((prev) => {
        const next = { ...prev, engineId }
        delete next.voice
        return next
      })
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
      ...moyuDraftAudioOverrides(listenDraft),
      ...(!ignoreDraftTarget && idleStartMode === 'chapterStart'
        ? { target: { chapterIndex: draftStartChapter, paragraphIndex: 0 } }
        : {}),
    }
    setListenPanelOpen(false)
    onListen(Object.keys(opts).length > 0 ? opts : undefined)
  }

  const tailListenLabel = !listen.showing
    ? t('reader.moyu.tail.listen')
    : listenFace.busy
      ? t('reader.moyu.tail.pause')
      : t('reader.moyu.tail.resume')
  const listenEntry = listen.showing ? toc?.[listen.chapterIndex] : undefined
  const listenChapterLabel = listen.showing ? displayChapterTitle(listenEntry?.name, listen.chapterIndex, t) : ''

  return {
    idleStartMode,
    draftTimerChoice: draftTimerChoice,
    idleStartPosLabel,
    displayedRate,
    displayedTimerChoice: displayedTimerChoice as TimerChoice,
    displayedEngineId,
    matchedSource,
    displayedEngineLabel,
    moyuCastActiveFragment,
    moyuCastCapsule,
    idleSettingsBinding,
    startMoyuListen,
    tailListenLabel,
    listenChapterLabel,
    draftRate,
    listenSources,
  }
}
