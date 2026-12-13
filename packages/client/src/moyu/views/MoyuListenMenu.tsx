/** 听书弹层（舞台底缘的 `<MoyuMenu open={menu === 'listen'}>`）：待机控制卡、设置卡与演员表。
 *  从 `MoyuStage.tsx` 原样搬出的子树，只搬家不改行为：播放 / 暂停 / 上一段 / 下一段 / 语速 / 定时 /
 *  起播定位与设置视图切换的 onClick 时序都保持原样。播放状态、草稿与设置绑定仍住舞台。 */
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import type { TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { TtsPlayerState } from '../../tts/player.js'
import type { TtsCastActiveFragment } from '../../tts/TtsCastDrawer.js'
import { TtsCastDrawer } from '../../tts/TtsCastDrawer.js'
import type { CastCapsuleReadout, ListenFace } from '../../tts/listen-readout.js'
import { segmentLabel, timerChoiceLabel } from '../../tts/listen-readout.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import {
  SETTINGS_ICON,
  TtsSettingsNote,
  TtsSettingsPanel,
  TtsSettingsRows,
  cycleRate,
  nextTimerChoice,
} from '../../tts/TtsSettings.js'
import { TtsCastCapsule } from '../../tts/TtsCastCapsule.js'
import { TtsDramaExport } from '../../tts/TtsDramaExport.js'
import { engineTierOf } from '../../tts/cast-tier.js'
import { runListen } from '../../tts/listen-actions.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { ChevronLeftIcon, ChevronRightIcon, GaugeIcon } from './moyu-icons.js'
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

/** 菜单的 props 面：字段名沿用舞台上原来的变量名，调用点按同一个字面量构造。 */
export interface MoyuListenMenuProps {
  /** 文案取词口（舞台传 `useCopy()` 的结果，菜单不自己取词）。 */
  t: Translate
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  listenBtnRef: RefObject<HTMLButtonElement | null>
  listenSettingsBtnRef: RefObject<HTMLButtonElement | null>
  listen: ListenScope
  tts: TtsPlayerState
  bookKey: string
  currentChapter: number
  listenPanelOpen: boolean
  setListenPanelOpen: Dispatch<SetStateAction<boolean>>
  listenSettingsView: 'settings' | 'cast'
  setListenSettingsView: Dispatch<SetStateAction<'settings' | 'cast'>>
  listenSources: TtsSourceInfo[] | null
  matchedSource: TtsSourceInfo | null
  displayedEngineId: string
  displayedEngineLabel: string
  displayedRate: string
  /** 播放层的定时档位是宽 `number`（设置卡可落任意分钟），待机草稿才是窄档。 */
  displayedTimerChoice: number | 'chapter' | null
  listenTimerChipValue: string
  listenFace: ListenFace
  moyuCastActiveFragment: TtsCastActiveFragment | null
  moyuCastCapsule: CastCapsuleReadout | null
  idleSettingsBinding: TtsSettingsBinding
  idleStartMode: 'reading' | 'chapterStart'
  idleStartPosLabel: string
  listenChapterLabel: string
  draftRate: number
  draftTimerChoice: TimerChoice
  setListenDraft: Dispatch<SetStateAction<MoyuListenDraft>>
  setListenRate: (rate: number) => void
  setListenTimer: (minutes: number | 'chapter' | null) => void
  pauseListening: () => void
  refreshListenPlan: () => Promise<void>
  resumeFollow: () => void
  playFromReadingPosition: () => Promise<void>
  reportTtsError: (cause: unknown) => void
  skipChapter: (delta: 1 | -1) => Promise<void>
  skipParagraph: (delta: 1 | -1) => Promise<void>
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  locateLiveParagraph: () => void
  toggleListenPlayback: () => void
  stopListening: () => void
}

/** 只渲染：所有 state 与回调都由舞台持有；`MoyuMenu` 关闭时自己回 `null`，挂载语义与原实现一致。 */
export function MoyuListenMenu(props: MoyuListenMenuProps): ReactNode {
  const {
    t,
    menu,
    setMenu,
    listenBtnRef,
    listenSettingsBtnRef,
    listen,
    tts,
    bookKey,
    currentChapter,
    listenPanelOpen,
    setListenPanelOpen,
    listenSettingsView,
    setListenSettingsView,
    listenSources,
    matchedSource,
    displayedEngineId,
    displayedEngineLabel,
    displayedRate,
    displayedTimerChoice,
    listenTimerChipValue,
    listenFace,
    moyuCastActiveFragment,
    moyuCastCapsule,
    idleSettingsBinding,
    idleStartMode,
    idleStartPosLabel,
    listenChapterLabel,
    draftRate,
    draftTimerChoice,
    setListenDraft,
    setListenRate,
    setListenTimer,
    pauseListening,
    refreshListenPlan,
    resumeFollow,
    playFromReadingPosition,
    reportTtsError,
    skipChapter,
    skipParagraph,
    startMoyuListen,
    locateLiveParagraph,
    toggleListenPlayback,
    stopListening,
  } = props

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
                            onClick={() => {
                              resumeFollow()
                              runListen(playFromReadingPosition(), reportTtsError)
                            }}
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
                      <ChevronLeftIcon />
                    </button>
                    <button
                      type="button"
                      data-dialog-initial
                      className={`novel-moyu-listen-btn novel-moyu-listen-toggle${listenFace.busy ? '' : ' is-paused'}`}
                      aria-label={listenFace.busy ? t('tts.pause') : t('tts.play')}
                      onClick={toggleListenPlayback}
                    >
                      {listenFace.busy ? (
                        <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.8">
                          <path d="M5.5 3.5V12.5" />
                          <path d="M10.5 3.5V12.5" />
                        </svg>
                      ) : (
                        <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M5 3.4L12.5 8L5 12.6Z" />
                        </svg>
                      )}
                      <span>{listenFace.busy ? t('tts.pause') : t('tts.play')}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-stop"
                      aria-label={t('tts.stop')}
                      onClick={stopListening}
                    >
                      <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" />
                      </svg>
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
                      <ChevronRightIcon />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-dialog-initial
                    className="novel-moyu-listen-btn novel-moyu-listen-start"
                    aria-label={t('reader.moyu.listen.start')}
                    onClick={() => {
                      startMoyuListen(false)
                    }}
                  >
                    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M5 3.4L12.5 8L5 12.6Z" />
                    </svg>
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
                    {SETTINGS_ICON}
                    <span>{t('reader.moyu.dock.settings')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{displayedEngineLabel}</span>
                    <ChevronRightIcon />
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
