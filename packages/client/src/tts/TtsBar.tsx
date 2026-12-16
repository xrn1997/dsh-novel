import type { ReactNode, Ref } from 'react'
import { useEffect, useState } from 'react'
import { useCopy } from '../copy/index.js'
import { useStore } from '../app/store.js'
import { castCapsuleOf, lineOf, listenFaceOf, rateLabel, segmentLabel, timerChoiceLabel } from './listen-readout.js'
import { useTimerReadout } from './use-timer-readout.js'
import {
  pauseListening,
  refreshListenPlan,
  setListenRate,
  setListenTimer,
  skipChapter,
  skipParagraph,
  stopListening,
  ttsPlayer,
} from './player.js'
import { listenErrorReporter, runListen, toggleListenPlayback } from './listen-actions.js'
import {
  SETTINGS_ICON,
  TtsSettingsNote,
  TtsSettingsPanel,
  TtsSettingsRows,
  cycleRate,
  nextTimerChoice,
} from './TtsSettings.js'
import { TtsCastDrawer } from './TtsCastDrawer.js'
import { TtsCastCapsule, activeFragmentOf } from './TtsCastCapsule.js'
import { engineTierOf } from './cast-tier.js'
import { TtsDramaExport } from './TtsDramaExport.js'
import { TtsSeekRow } from './TtsSeekRow.js'
import { useTtsSources } from './use-tts-sources.js'

/**
 * 阅读器内嵌听书条：本书是正在听的会话时才由 ReaderView 挂载。条底跟纸走；设置面板复用共享件
 * （`TtsSettings.tsx`，与全局迷你条同一份行清单与浮层契约）。条上只管当前段与常用动作——
 * 「从阅读位置起播」只在这里出现：它读的探针量的是当前打开的书，闸门由挂载条件给出。
 *
 * 进度面只有一条：末行整宽的章内段滑杆（段内时间滑杆不上条，`ADR-0075`——落盘与导航粒度本来就是段）。
 * 文案全走 `useCopy()`；播放失败码在这里翻成人话，裸码不上屏。
 */
export interface TtsBarProps {
  darkController: boolean
  /** 引擎清单读面（打开面板时取一次；注入面与阅读器其余读数同一束） */
  apiGet: <T>(path: string) => Promise<T>
  /** 失败上报：面板取数失败与起播失败都走瞬态层，不在条内自造第二个错误家 */
  pushError: (message: string) => void
  /** 「定位到正在念的段」：滚动归阅读器视图（它才持滚动容器与章块 ref），条只发意图 */
  onLocate: () => void
  /** 「从阅读位置起播」：接回跟读与落位的决定归阅读器视图（探针只回答位置，`ADR-0119`） */
  onStartFromReading: () => void
  /** 条根 ref：跟读自动跟随要量它的高度，作为「正文看得见的底界」（条贴视口底，目标段不许藏它下面） */
  rootRef?: Ref<HTMLDivElement>
  /** 听书设置卡片开关变化通知：供阅读器在卡片打开时让出翻页快捷键 */
  onPanelOpenChange?: (open: boolean) => void
}

export function TtsBar({
  darkController,
  apiGet,
  pushError,
  onLocate,
  onStartFromReading,
  rootRef,
  onPanelOpenChange,
}: TtsBarProps): ReactNode {
  const t = useCopy()
  const st = useStore(ttsPlayer)
  // 整块上屏投影（能否暂停 / 连败停的读数 / 空章抑制）：判据全住 `listen-readout.ts`，这里不重算。
  const face = listenFaceOf(st)
  const [panelOpen, setPanelOpen] = useState(false)
  /** 设置卡内的视图：演员表只是同一个角落容器里的一个视图（ADR-0037：至多一角）。 */
  const [panelView, setPanelView] = useState<'settings' | 'cast'>('settings')
  const sources = useTtsSources(panelOpen, apiGet, pushError)

  useEffect(() => {
    onPanelOpenChange?.(panelOpen)
    return () => {
      onPanelOpenChange?.(false)
    }
  }, [panelOpen, onPanelOpenChange])

  // 定时读数的每秒节拍归 `useTimerReadout`：不挂表时读数只在会话状态变化时挪一格。
  const timer = useTimerReadout(st, t)

  if (!st.active) return null

  const bumpRate = (): void => {
    setListenRate(cycleRate(ttsPlayer.get().rate))
  }
  const bumpTimer = (): void => {
    setListenTimer(nextTimerChoice(ttsPlayer.get().timerChoice))
  }

  const report = listenErrorReporter(t, pushError)
  const run = (pending: Promise<void>): void => {
    runListen(pending, report)
  }

  // 活片说话人胶囊（T1/T2 才存在）+ 卡内视图切换；不另开角落面板，也不新增进度条。
  const castCapsule = castCapsuleOf(st, t)
  const engineVoices = sources?.find((source) => source.id === st.engineId)?.voices ?? []
  const activeFragment = activeFragmentOf(st)
  const closePanel = (): void => {
    setPanelOpen(false)
    setPanelView('settings')
  }
  /** 设置钮与旁白胶囊对称：点开的视图再点一次收起，点另一颗切到那一视图。 */
  const toggleCast = (): void => {
    if (panelOpen && panelView === 'cast') {
      closePanel()
      return
    }
    setPanelView('cast')
    setPanelOpen(true)
  }
  const toggleSettings = (): void => {
    if (panelOpen && panelView === 'settings') {
      closePanel()
      return
    }
    setPanelView('settings')
    setPanelOpen(true)
  }

  return (
    <div
      ref={rootRef}
      data-empty-chapter={!face.hasSegments ? 'true' : undefined}
      className={darkController ? 'novel-dark novel-tts-bar' : 'novel-tts-bar'}
    >
      {panelOpen && (
        <TtsSettingsPanel
          label={panelView === 'cast' ? t('tts.cast.drawerTitle') : t('tts.settings')}
          onClose={closePanel}
          {...(panelView === 'cast'
            ? {
                onBack: () => {
                  setPanelView('settings')
                },
                scrollBody: false,
              }
            : {})}
        >
          {panelView === 'cast' && st.bookKey !== null ? (
            <TtsCastDrawer
              bookKey={st.bookKey}
              engineId={st.engineId}
              chapterIndex={st.chapterIndex}
              tier={engineTierOf(sources, st.engineId)}
              voices={engineVoices}
              collisionBudgetExceeded={st.collisionBudgetExceeded}
              activeFragment={activeFragment}
              hideBackButton
              onBack={() => {
                setPanelView('settings')
              }}
              onBeforeAudition={pauseListening}
              onSaved={() => {
                void refreshListenPlan().catch(() => undefined)
              }}
            />
          ) : (
            <>
              <TtsSettingsRows sources={sources} surface="bar" bookKey={st.bookKey} onOpenCast={toggleCast} />
              <div className="novel-tts-group">
                <div className="novel-tts-actions">
                  <button
                    type="button"
                    className="novel-chip"
                    onClick={() => {
                      onStartFromReading()
                    }}
                  >
                    {t('tts.fromReading')}
                  </button>
                  <button
                    type="button"
                    className="novel-chip"
                    onClick={() => {
                      run(skipChapter(-1))
                    }}
                  >
                    {t('tts.prevChapter')}
                  </button>
                  <button
                    type="button"
                    className="novel-chip"
                    onClick={() => {
                      run(skipChapter(1))
                    }}
                  >
                    {t('tts.nextChapter')}
                  </button>
                </div>
                <TtsSettingsNote />
              </div>
              {st.bookKey !== null && (
                <TtsDramaExport
                  bookKey={st.bookKey}
                  chapterIndex={st.chapterIndex}
                  engineId={st.engineId}
                  mode={st.activeMode}
                  voice={st.voice}
                />
              )}
            </>
          )}
        </TtsSettingsPanel>
      )}
      <div className="novel-tts-nav">
        <button
          className="novel-rdr-ctl"
          aria-label={t('tts.prevParagraph')}
          title={t('tts.prevParagraph')}
          onClick={() => {
            run(skipParagraph(-1))
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M10 3 5 8l5 5" />
          </svg>
        </button>
        <button
          className="novel-tts-play"
          aria-label={face.busy ? t('tts.pause') : t('tts.play')}
          title={face.busy ? t('tts.pause') : t('tts.play')}
          onClick={toggleListenPlayback}
        >
          {face.busy ? (
            <svg aria-hidden="true" viewBox="0 0 16 16">
              <path d="M5.5 3.5v9M10.5 3.5v9" />
            </svg>
          ) : (
            <svg aria-hidden="true" viewBox="0 0 16 16">
              <path d="M5 3l8 5-8 5z" />
            </svg>
          )}
        </button>
        <button
          className="novel-rdr-ctl"
          aria-label={t('tts.nextParagraph')}
          title={t('tts.nextParagraph')}
          onClick={() => {
            run(skipParagraph(1))
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M6 3l5 5-5 5" />
          </svg>
        </button>
      </div>
      <div className="novel-tts-now">
        <div className="novel-tts-now-meta">
          <span className="novel-tts-seg">{segmentLabel(st, t)}</span>
          {castCapsule !== null && <TtsCastCapsule capsule={castCapsule} onClick={toggleCast} />}
        </div>
        <span className="novel-tts-preview">{lineOf(st)}</span>
      </div>
      <div className="novel-tts-chips">
        <button className="novel-rdr-ctl" aria-label={t('tts.locate')} title={t('tts.locate')} onClick={onLocate}>
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <circle cx="8" cy="8" r="3.2" />
            <path d="M8 1.5v2.3M8 12.2v2.3M1.5 8h2.3M12.2 8h2.3" />
          </svg>
        </button>
        <button
          className="novel-rdr-ctl"
          title={t('tts.rate')}
          aria-label={t('tts.rateCycle', { rate: rateLabel(st, t) })}
          onClick={bumpRate}
        >
          {rateLabel(st, t)}
        </button>
        <button
          className="novel-rdr-ctl"
          title={t('tts.timer')}
          aria-label={t('tts.timerCycle', { timer: timerChoiceLabel(st.timerChoice, t) })}
          onClick={bumpTimer}
        >
          {timer.label}
        </button>
        <button
          className={panelOpen ? 'novel-rdr-ctl novel-tts-on' : 'novel-rdr-ctl'}
          aria-label={t('tts.settings')}
          title={t('tts.settings')}
          aria-expanded={panelOpen}
          onClick={toggleSettings}
        >
          {SETTINGS_ICON}
        </button>
        <button className="novel-rdr-ctl" aria-label={t('tts.stop')} title={t('tts.stop')} onClick={stopListening}>
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      {/* 连败暂停的可见读数：`role=status` 让读屏在不抢焦点的情况下播报；真开口后停因清零，
          这一行随状态消失。文案走 `copy/tts.ts`，组件不持数字以外的字。 */}
      {face.failedHint !== null ? (
        <div className="novel-tts-fail" role="status">
          {t('tts.failedHint', { n: face.failedHint })}
        </div>
      ) : null}
      {/* 章内进度滑杆：整行宽、拖到任意段即起播（段粒度 = 听书位置的落盘粒度）。
          value 与浮窗填充同出 `chapterProgressOf` 的连续 value，这里取整到段——
          同一个读数的两种控件形态（条是段粒度滑杆、浮窗是连续填充）。空章不渲染。 */}
      <TtsSeekRow st={st} hasSegments={face.hasSegments} className="novel-tts-chapter-seek" />
    </div>
  )
}
