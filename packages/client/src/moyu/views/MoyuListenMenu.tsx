import { Icon } from '../../ui/icons.js'
/** 听书弹层（舞台底缘的 `<MoyuMenu open={menu === 'listen'}>`）：待机控制卡、设置卡与演员表。
 *  自持播放层（`ttsPlayer` / `listenFace`）与控制器的弹层现场；舞台只交听书范围与读数成品，
 *  不再把 40 余个扁平回调与读数逐项传进来。 */
import type { ReactNode, RefObject } from 'react'
import { useCopy } from '../../copy/index.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { PageActions } from '../../reader/reading-layout.js'
import type { ListenReadout } from './use-moyu-listen-readout.js'
import { listenFaceOf, segmentLabel, timerChoiceLabel } from '../../tts/listen-readout.js'
import { useTimerReadout } from '../../tts/use-timer-readout.js'
import type { TimerChoice } from '../../tts/TtsSettings.js'
import {
  TtsSettingsNote,
  TtsSettingsPanel,
  TtsSettingsRows,
  cycleRate,
  nextTimerChoice,
} from '../../tts/TtsSettings.js'
import { TtsCastCapsule } from '../../tts/TtsCastCapsule.js'
import { TtsCastDrawer } from '../../tts/TtsCastDrawer.js'
import { TtsDramaExport } from '../../tts/TtsDramaExport.js'
import { engineTierOf } from '../../tts/cast-tier.js'
import { runListen, toggleListenPlayback } from '../../tts/listen-actions.js'
import {
  pauseListening,
  refreshListenPlan,
  setListenRate,
  setListenTimer,
  skipChapter,
  skipParagraph,
  stopListening,
  ttsPlayer,
} from '../../tts/player.js'
import { useStore } from '../../app/store.js'
import type { MoyuStageController } from './moyu-stage-controller.js'
import { GaugeIcon } from './moyu-icons.js'
import { MoyuMenu } from './moyu-menu.js'

/** 待机卡草稿：播放参数与起播定位（与 `resolveListenPrefs` 的入参同形）。
 *  舞台持有它，听书弹层按它画待机读数并就地改。 */
export interface MoyuListenDraft {
  engineId?: string
  voice?: string | null
  rate?: number
  volume?: number
  timerChoice?: TimerChoice
  startMode?: 'reading' | 'chapterStart'
  startChapter?: number
}

/** 菜单的 props 面：只保留舞台独有的会话 / 读数与 DOM 锚点，其余从播放层与控制器自取。 */
export interface MoyuListenMenuProps {
  actions: PageActions
  startIsScan: boolean
  controller: MoyuStageController
  listen: ListenScope
  readout: ListenReadout
  bookKey: string
  currentChapter: number
  listenBtnRef: RefObject<HTMLButtonElement | null>
  listenSettingsBtnRef: RefObject<HTMLButtonElement | null>
  reportTtsError: (cause: unknown) => void
  onStartFromReading: () => void
  locateLiveParagraph: () => void
}

/** 听书弹层视图：自持播放层与控制器弹层状态；`MoyuMenu` 关闭时回 `null`。 */
export function MoyuListenMenu(props: MoyuListenMenuProps): ReactNode {
  const {
    actions,
    controller,
    listen,
    readout,
    bookKey,
    currentChapter,
    listenBtnRef,
    listenSettingsBtnRef,
    reportTtsError,
    onStartFromReading,
    locateLiveParagraph,
  } = props
  const t = useCopy()
  const tts = useStore(ttsPlayer)
  const listenFace = listenFaceOf(tts)
  const { menu, listenPanelOpen, listenSettingsView } = useStore(controller.store)
  const { setMenu, setListenPanelOpen, setListenSettingsView, setListenDraft } = controller
  const {
    displayedRate,
    displayedTimerChoice,
    displayedEngineId,
    matchedSource,
    displayedEngineLabel,
    moyuCastActiveFragment,
    moyuCastCapsule,
    idleSettingsBinding,
    idleStartMode,
    idleStartPosLabel,
    listenChapterLabel,
    draftRate,
    draftTimerChoice,
    startMoyuListen,
    listenSources,
  } = readout
  const canStart =
    idleSettingsBinding.chapterIndex === currentChapter
      ? actions.canListen
      : !actions.pending && !actions.imageOnly && !props.startIsScan

  // 定时读数自己每秒滴答：只在弹层组件内重渲染，不把整座舞台根部带着 1Hz 重绘。
  const timerReadout = useTimerReadout(tts, t)
  const listenTimerChipValue =
    listen.showing && timerReadout.counting ? timerReadout.label : timerChoiceLabel(displayedTimerChoice, t)

  return (
    <>
      <MoyuMenu
        open={menu === 'listen'}
        trigger={listenBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={
          listenPanelOpen
            ? listenSettingsView === 'cast'
              ? t('tts.cast.drawerTitle')
              : t('tts.settings')
            : t('reader.moyu.listen.startTitle')
        }
        onClose={() => {
          setMenu(null)
          setListenPanelOpen(false)
        }}
      >
        <div
          className={`novel-moyu-listen${listenPanelOpen ? ` is-settings${listenSettingsView === 'cast' ? ' is-cast' : ''}` : ''}`}
        >
          {!listen.showing && !canStart && (actions.imageOnly || props.startIsScan) && (
            <div role="status">{t(actions.imageOnly ? 'reader.pdf.noTextBook' : 'reader.pdf.noTextListen')}</div>
          )}
          {listenPanelOpen ? (
            <TtsSettingsPanel
              label={listenSettingsView === 'cast' ? t('tts.cast.drawerTitle') : t('tts.settings')}
              onClose={() => {
                setListenSettingsView('settings')
                setListenPanelOpen(false)
              }}
              {...(listenSettingsView === 'cast'
                ? {
                    onBack: () => {
                      setListenSettingsView('settings')
                    },
                    scrollBody: false,
                  }
                : {})}
            >
              {listenSettingsView === 'cast' ? (
                <TtsCastDrawer
                  bookKey={bookKey}
                  engineId={displayedEngineId}
                  tier={engineTierOf(listenSources, displayedEngineId)}
                  voices={matchedSource?.voices ?? []}
                  collisionBudgetExceeded={listen.showing && tts.collisionBudgetExceeded}
                  activeFragment={moyuCastActiveFragment}
                  hideBackButton
                  onBack={() => {
                    setListenSettingsView('settings')
                  }}
                  onBeforeAudition={pauseListening}
                  onSaved={() => {
                    setListenDraft((prev) => {
                      if (prev.voice === undefined) return prev
                      const next = { ...prev }
                      delete next.voice
                      return next
                    })
                    void refreshListenPlan().catch(() => undefined)
                  }}
                />
              ) : (
                <>
                  <TtsSettingsRows
                    sources={listenSources}
                    surface="bar"
                    bookKey={bookKey}
                    onOpenCast={() => {
                      setListenSettingsView('cast')
                    }}
                    {...(listen.showing ? {} : { binding: idleSettingsBinding })}
                  />
                  <div className="novel-tts-group">
                    <div className="novel-tts-actions">
                      {listen.showing ? (
                        <>
                          <button
                            type="button"
                            className="novel-chip"
                            disabled={!actions.canListen}
                            title={actions.scan ? t('reader.pdf.noTextListen') : undefined}
                            onClick={onStartFromReading}
                          >
                            {t('tts.fromReading')}
                          </button>
                          <button
                            type="button"
                            className="novel-chip"
                            onClick={() => {
                              runListen(skipChapter(-1), reportTtsError)
                            }}
                          >
                            {t('tts.prevChapter')}
                          </button>
                          <button
                            type="button"
                            className="novel-chip"
                            onClick={() => {
                              runListen(skipChapter(1), reportTtsError)
                            }}
                          >
                            {t('tts.nextChapter')}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="novel-moyu-listen-inline-start"
                            disabled={!canStart}
                            onClick={() => {
                              startMoyuListen(false)
                            }}
                          >
                            {t('reader.moyu.listen.start')}
                          </button>
                          {idleStartMode === 'chapterStart' && (
                            <button
                              type="button"
                              className="novel-chip"
                              disabled={!actions.canListen}
                              onClick={() => {
                                startMoyuListen(true)
                              }}
                            >
                              {t('tts.fromReading')}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                    <TtsSettingsNote />
                  </div>
                  {listen.showing && (
                    <TtsDramaExport
                      bookKey={bookKey}
                      chapterIndex={tts.chapterIndex}
                      engineId={tts.engineId}
                      mode={tts.activeMode}
                      voice={tts.voice}
                    />
                  )}
                </>
              )}
            </TtsSettingsPanel>
          ) : (
            <>
              <div className="novel-moyu-listen-head">
                <span className="novel-moyu-listen-title">{t('reader.moyu.listen.startTitle')}</span>
                <span className="novel-moyu-listen-status">
                  {listen.showing && (
                    <span
                      className={`novel-moyu-listen-dot${listenFace.busy ? ' is-playing' : ''}`}
                      aria-hidden="true"
                    />
                  )}
                  <span>
                    {listen.showing
                      ? listenFace.hasSegments
                        ? segmentLabel(tts, t)
                        : '—'
                      : t('reader.moyu.listen.off')}
                  </span>
                </span>
              </div>
              {moyuCastCapsule !== null && (
                <div className="novel-moyu-listen-cast">
                  <TtsCastCapsule
                    capsule={moyuCastCapsule}
                    onClick={() => {
                      setListenSettingsView('cast')
                      setListenPanelOpen(true)
                    }}
                  />
                </div>
              )}
              {listen.showing && listenFace.failedHint !== null ? (
                <div className="novel-moyu-listen-hint is-error" role="status">
                  {t('tts.failedHint', { n: listenFace.failedHint })}
                </div>
              ) : listen.showing && !listenFace.hasSegments ? (
                <div className="novel-moyu-listen-hint">{t('tts.emptyChapter')}</div>
              ) : null}
              <div className="novel-moyu-listen-hero">
                {listen.showing ? (
                  <div className="novel-moyu-listen-transport">
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-step"
                      aria-label={t('tts.prevParagraph')}
                      onClick={() => {
                        runListen(skipParagraph(-1), reportTtsError)
                      }}
                    >
                      <Icon name="previous" />
                    </button>
                    <button
                      type="button"
                      data-dialog-initial
                      className={`novel-moyu-listen-btn novel-moyu-listen-toggle${listenFace.busy ? '' : ' is-paused'}`}
                      aria-label={listenFace.busy ? t('tts.pause') : t('tts.play')}
                      onClick={toggleListenPlayback}
                    >
                      <Icon name={listenFace.busy ? 'pause' : 'play'} />
                      <span>{listenFace.busy ? t('tts.pause') : t('tts.play')}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-stop"
                      aria-label={t('tts.stop')}
                      onClick={stopListening}
                    >
                      <Icon name="stop" />
                      <span>{t('reader.moyu.dock.stop')}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-step"
                      aria-label={t('tts.nextParagraph')}
                      onClick={() => {
                        runListen(skipParagraph(1), reportTtsError)
                      }}
                    >
                      <Icon name="next" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-dialog-initial
                    className="novel-moyu-listen-btn novel-moyu-listen-start"
                    aria-label={t('reader.moyu.listen.start')}
                    disabled={!canStart}
                    onClick={() => {
                      startMoyuListen(false)
                    }}
                  >
                    <Icon name="play" />
                    <span>{t('reader.moyu.listen.start')}</span>
                  </button>
                )}
              </div>
              <div className="novel-moyu-listen-grid">
                <button
                  type="button"
                  className="novel-moyu-listen-btn novel-moyu-listen-tile"
                  aria-label={t('tts.rateCycle', { rate: displayedRate })}
                  onClick={() => {
                    if (listen.showing) setListenRate(cycleRate(tts.rate))
                    else setListenDraft((prev) => ({ ...prev, rate: cycleRate(draftRate) }))
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <GaugeIcon />
                    <span>{t('tts.rate')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{displayedRate}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`novel-moyu-listen-btn novel-moyu-listen-tile${displayedTimerChoice !== null ? ' is-on' : ''}`}
                  aria-label={t('tts.timerCycle', { timer: timerChoiceLabel(displayedTimerChoice, t) })}
                  onClick={() => {
                    if (listen.showing) setListenTimer(nextTimerChoice(tts.timerChoice))
                    else setListenDraft((prev) => ({ ...prev, timerChoice: nextTimerChoice(draftTimerChoice) }))
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.3">
                      <circle cx="8" cy="8" r="5.5" />
                      <path d="M8 4.8V8.2L10.3 9.6" />
                    </svg>
                    <span>{t('tts.timer')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{listenTimerChipValue}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`novel-moyu-listen-btn novel-moyu-listen-tile${
                    listen.showing
                      ? listen.chapterIndex !== currentChapter
                        ? ' is-on'
                        : ''
                      : idleStartMode === 'chapterStart'
                        ? ' is-on'
                        : ''
                  }`}
                  aria-label={
                    listen.showing ? t('tts.locate') : t('reader.moyu.listen.startPosCycle', { pos: idleStartPosLabel })
                  }
                  title={listen.showing && listen.chapterIndex !== currentChapter ? listenChapterLabel : undefined}
                  onClick={() => {
                    if (listen.showing) {
                      locateLiveParagraph()
                      return
                    }
                    setListenDraft((prev) => {
                      if (idleStartMode === 'chapterStart') {
                        const next: MoyuListenDraft = { ...prev, startMode: 'reading' }
                        delete next.startChapter
                        return next
                      }
                      return { ...prev, startMode: 'chapterStart' }
                    })
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.3">
                      <circle cx="8" cy="8" r="3" />
                      <path d="M8 1.8V4M8 12V14.2M1.8 8H4M12 8H14.2" />
                    </svg>
                    <span>{listen.showing ? t('reader.moyu.dock.locate') : t('reader.moyu.listen.startPos')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>
                      {listen.showing
                        ? listen.chapterIndex !== currentChapter
                          ? t('tts.mini.chapter', { n: listen.chapterIndex + 1 })
                          : t('reader.moyu.listen.locateCurrent')
                        : idleStartPosLabel}
                    </span>
                  </span>
                </button>
                <button
                  ref={listenSettingsBtnRef}
                  type="button"
                  className="novel-moyu-listen-btn novel-moyu-listen-tile"
                  aria-label={t('tts.settings')}
                  aria-expanded={listenPanelOpen}
                  onClick={() => {
                    setListenPanelOpen(true)
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <Icon name="settings" />
                    <span>{t('reader.moyu.dock.settings')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{displayedEngineLabel}</span>
                    <Icon name="right" />
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      </MoyuMenu>
    </>
  )
}
