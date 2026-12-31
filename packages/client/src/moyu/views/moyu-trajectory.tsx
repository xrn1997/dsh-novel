import { Icon } from '../../ui/icons.js'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useCopy } from '../../copy/index.js'
import { toggleInSet } from './stage-shell.js'

/* ── 轨迹三段式（宿主 TrajectoryView 口径）：
   1. 32px 工具栏（时长开关 + ⊞/⊟ 轮次 / 调用 + 右置 164px 搜索）
   2. 50px 三泳道时间线（输入 / 模型 / 工具，支持时长比例切档、点击定位、拖选范围）
   3. 满幅双列事件表（84px event + auto content，无表头、无 44px 轮次头、无四列指标）
      + 右侧内联分栏检视器（38% clamp 320..440，可调宽，概述/预览/原始内容 或 概述/参数/结果/计时）。 */

export type MoyuTrajectoryEventKind = 'user' | 'tool' | 'message'

export interface MoyuTrajectoryEvent {
  readonly key: string
  readonly kind: MoyuTrajectoryEventKind
  readonly step: number
  readonly requestNumber?: number
  readonly summary: string
  readonly toolName?: string
  readonly toolArgs?: string
  readonly toolResult?: string
  readonly rawText: string
  readonly durationSeconds: number
  readonly tokensLabel: string
  readonly durationLabel: string
}

export interface MoyuTrajectoryTurn {
  /** 1 基轮号（宿主 `turn.label`）。 */
  readonly turn: number
  readonly chapterIndex: number
  /** 章名。 */
  readonly name: string
  readonly events: readonly MoyuTrajectoryEvent[]
  readonly detail: {
    readonly paragraphs: string
    readonly chars: string
    readonly reveal: string
    readonly tok: string
  }
}

export interface MoyuTrajectoryProps {
  readonly turns: readonly MoyuTrajectoryTurn[]
  readonly selectedKey: string | null
  readonly query: string
  readonly onQueryChange: (query: string) => void
  readonly onSelectKey: (key: string | null) => void
  readonly onOpenInReader: (chapterIndex: number) => void
}

type DetailTab = 'overview' | 'preview' | 'raw' | 'args' | 'result' | 'timing'

interface TimelineBar {
  readonly event: MoyuTrajectoryEvent
  readonly turn: MoyuTrajectoryTurn
  readonly lane: 0 | 1 | 2
  readonly start: number
  readonly end: number
  readonly searchMatch: boolean
}

function ClockIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 4.75V8l2.25 1.5" />
    </svg>
  )
}

function KindIcon({ kind }: { kind: MoyuTrajectoryEventKind }): ReactNode {
  if (kind === 'user') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="5.5" r="2.6" />
        <path d="M3.2 13.5c.8-2.3 2.6-3.4 4.8-3.4s4 1.1 4.8 3.4" />
      </svg>
    )
  }
  if (kind === 'tool') {
    return (
      <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M14 3.3a3.8 3.8 0 0 1-4.8 4.8l-5.1 5.1a1.6 1.6 0 1 1-2.3-2.3l5.1-5.1A3.8 3.8 0 0 1 11.7 1l-2.3 2.3 2.3 2.3L14 3.3Z" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.2L9.4 6.6L13.8 8L9.4 9.4L8 13.8L6.6 9.4L2.2 8L6.6 6.6Z" />
    </svg>
  )
}

function laneOf(kind: MoyuTrajectoryEventKind): 0 | 1 | 2 {
  if (kind === 'user') return 0
  if (kind === 'message') return 1
  return 2
}

function matchesEvent(_turn: MoyuTrajectoryTurn, event: MoyuTrajectoryEvent, q: string): boolean {
  if (q === '') return true
  const hay = [event.summary, event.toolName ?? '', event.toolArgs ?? '', event.toolResult ?? '']
    .join('\n')
    .toLowerCase()
  return hay.includes(q)
}

export function MoyuTrajectory(props: MoyuTrajectoryProps): ReactNode {
  const { turns, selectedKey, query, onQueryChange, onSelectKey, onOpenInReader } = props
  const t = useCopy()
  const [actualDuration, setActualDuration] = useState(false)
  const [foldedTurns, setFoldedTurns] = useState<Set<number>>(() => new Set())
  const [foldedCalls, setFoldedCalls] = useState<Set<number>>(() => new Set())
  const [rangeSelection, setRangeSelection] = useState<[number, number] | null>(null)
  const hoverLineRef = useRef<HTMLSpanElement | null>(null)
  /** 悬停线直接改 style：指针每移动一像素就 setState 会把整张事件表与检视器一起重绘。 */
  const moveHover = (ratio: number): void => {
    const line = hoverLineRef.current
    if (line === null) return
    line.style.left = `${ratio * 100}%`
    line.style.display = ''
  }
  const clearHover = (): void => {
    const line = hoverLineRef.current
    if (line !== null) line.style.display = 'none'
  }
  const [detailTab, setDetailTab] = useState<DetailTab>('overview')
  const [detailWidth, setDetailWidth] = useState<number | null>(null)

  const paneRef = useRef<HTMLDivElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragOriginRef = useRef<number | null>(null)
  const splitDragRef = useRef<{ x: number; width: number } | null>(null)

  const normalizedQuery = query.trim().toLowerCase()

  const allTurnsCollapsed = turns.length > 0 && turns.every((turn) => foldedTurns.has(turn.chapterIndex))
  const allCallsCollapsed = turns.length > 0 && turns.every((turn) => foldedCalls.has(turn.chapterIndex))

  const toggleAllTurns = (): void => {
    setFoldedTurns(allTurnsCollapsed ? new Set() : new Set(turns.map((turn) => turn.chapterIndex)))
  }

  const toggleAllCalls = (): void => {
    setFoldedCalls(allCallsCollapsed ? new Set() : new Set(turns.map((turn) => turn.chapterIndex)))
  }

  const toggleTurn = (chapterIndex: number): void => setFoldedTurns((prev) => toggleInSet(prev, chapterIndex))
  const toggleTurnCalls = (chapterIndex: number): void => setFoldedCalls((prev) => toggleInSet(prev, chapterIndex))

  const { bars, turnBoundaries, eventRows } = useMemo(() => {
    const flat: Array<{ turn: MoyuTrajectoryTurn; event: MoyuTrajectoryEvent; weight: number; searchMatch: boolean }> =
      []
    for (const turn of turns) {
      for (const event of turn.events) {
        const weight = actualDuration ? Math.max(0.4, event.durationSeconds) : 1
        flat.push({
          turn,
          event,
          weight,
          searchMatch: matchesEvent(turn, event, normalizedQuery),
        })
      }
    }
    const totalWeight = flat.reduce((sum, item) => sum + item.weight, 0)
    const computedBars: TimelineBar[] = []
    const boundaries: number[] = []
    let cursor = 0
    let lastTurn: number | null = null
    for (const item of flat) {
      const start = totalWeight <= 0 ? 0 : cursor / totalWeight
      cursor += item.weight
      const end = totalWeight <= 0 ? 0 : cursor / totalWeight
      if (lastTurn !== null && lastTurn !== item.turn.turn) boundaries.push(start)
      lastTurn = item.turn.turn
      computedBars.push({
        event: item.event,
        turn: item.turn,
        lane: laneOf(item.event.kind),
        start,
        end,
        searchMatch: item.searchMatch,
      })
    }
    return { bars: computedBars, turnBoundaries: boundaries, eventRows: flat }
  }, [turns, actualDuration, normalizedQuery])

  const barMap = useMemo(() => {
    const map = new Map<string, TimelineBar>()
    for (const bar of bars) map.set(bar.event.key, bar)
    return map
  }, [bars])

  const selectedEntry = useMemo(() => {
    if (selectedKey === null) return null
    return eventRows.find((entry) => entry.event.key === selectedKey) ?? null
  }, [eventRows, selectedKey])

  useEffect(() => {
    setDetailTab('overview')
  }, [selectedKey])

  const ratioFromPointer = (event: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (rect === undefined || rect.width <= 0) return 0
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
  }

  const selectAndScrollTo = (key: string): void => {
    onSelectKey(key)
    const row = paneRef.current?.querySelector<HTMLElement>(`tr[data-event-key="${key}"]`)
    if (row !== null && row !== undefined && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' })
    }
  }

  const focusStateFor = (key: string): 'inside' | 'outside' | undefined => {
    if (rangeSelection === null) return undefined
    const bar = barMap.get(key)
    if (bar === undefined) return 'outside'
    const [min, max] = rangeSelection
    return bar.end >= min && bar.start <= max ? 'inside' : 'outside'
  }

  const activeTurnNumber = selectedEntry?.turn.turn ?? null

  const availableTabs: ReadonlyArray<{ id: DetailTab; label: string }> =
    selectedEntry === null
      ? []
      : selectedEntry.event.kind === 'tool'
        ? [
            { id: 'overview', label: t('reader.moyu.trajectory.tab.overview') },
            { id: 'args', label: t('reader.moyu.trajectory.tab.args') },
            { id: 'result', label: t('reader.moyu.trajectory.tab.result') },
            { id: 'timing', label: t('reader.moyu.trajectory.tab.timing') },
          ]
        : [
            { id: 'overview', label: t('reader.moyu.trajectory.tab.overview') },
            { id: 'preview', label: t('reader.moyu.trajectory.tab.preview') },
            { id: 'raw', label: t('reader.moyu.trajectory.tab.raw') },
          ]

  const currentTab = availableTabs.some((tab) => tab.id === detailTab) ? detailTab : 'overview'

  return (
    <div className="novel-moyu-traj">
      <div className="novel-moyu-traj-toolbar" role="toolbar" aria-label={t('reader.moyu.trajectory.toolbarAria')}>
        <div className="novel-moyu-traj-toolbar-inner">
          <div className="novel-moyu-traj-actions">
            <button
              type="button"
              className="novel-moyu-traj-toggle"
              aria-pressed={actualDuration}
              onClick={() => setActualDuration((value) => !value)}
            >
              <ClockIcon />
              {t('reader.moyu.trajectory.duration')}
            </button>
            <button
              type="button"
              className="novel-moyu-traj-action"
              aria-label={
                allTurnsCollapsed ? t('reader.moyu.trajectory.expandTurns') : t('reader.moyu.trajectory.collapseTurns')
              }
              aria-pressed={allTurnsCollapsed}
              onClick={toggleAllTurns}
            >
              <span className="novel-moyu-traj-action-icon" aria-hidden="true">
                {allTurnsCollapsed ? '⊞' : '⊟'}
              </span>
              {t('reader.moyu.trajectory.turns')}
            </button>
            <button
              type="button"
              className="novel-moyu-traj-action"
              aria-label={
                allCallsCollapsed ? t('reader.moyu.trajectory.expandCalls') : t('reader.moyu.trajectory.collapseCalls')
              }
              aria-pressed={allCallsCollapsed}
              onClick={toggleAllCalls}
            >
              <span className="novel-moyu-traj-action-icon" aria-hidden="true">
                {allCallsCollapsed ? '⊞' : '⊟'}
              </span>
              {t('reader.moyu.trajectory.calls')}
            </button>
          </div>
          <div className="novel-moyu-traj-search">
            <span className="novel-moyu-traj-search-icon" aria-hidden="true">
              <Icon name="search" />
            </span>
            <input
              type="search"
              className="novel-moyu-traj-search-input"
              aria-label={t('reader.moyu.trajectory.search')}
              placeholder={t('reader.moyu.trajectory.searchPlaceholder')}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
            />
          </div>
        </div>
      </div>

      <section className="novel-moyu-traj-timeline" aria-label={t('reader.moyu.trajectory.timelineAria')}>
        <div className="novel-moyu-traj-plot">
          <div className="novel-moyu-traj-lanes-labels" aria-hidden="true">
            <span>{t('reader.moyu.trajectory.lane.input')}</span>
            <span>{t('reader.moyu.trajectory.lane.model')}</span>
            <span>{t('reader.moyu.trajectory.lane.tools')}</span>
          </div>
          <div
            ref={trackRef}
            className="novel-moyu-traj-track"
            tabIndex={0}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              const ratio = ratioFromPointer(event)
              dragOriginRef.current = ratio
              if (typeof event.currentTarget.setPointerCapture === 'function') {
                event.currentTarget.setPointerCapture(event.pointerId)
              }
            }}
            onPointerMove={(event) => {
              const ratio = ratioFromPointer(event)
              moveHover(ratio)
              if (dragOriginRef.current !== null && Math.abs(ratio - dragOriginRef.current) > 0.01) {
                setRangeSelection([Math.min(dragOriginRef.current, ratio), Math.max(dragOriginRef.current, ratio)])
              }
            }}
            onPointerUp={(event) => {
              if (dragOriginRef.current !== null) {
                const ratio = ratioFromPointer(event)
                if (Math.abs(ratio - dragOriginRef.current) <= 0.01) {
                  setRangeSelection(null)
                }
                dragOriginRef.current = null
              }
            }}
            onPointerLeave={() => {
              clearHover()
            }}
            onDoubleClick={() => {
              setRangeSelection(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && rangeSelection !== null) {
                event.preventDefault()
                event.stopPropagation()
                setRangeSelection(null)
              }
            }}
          >
            {turnBoundaries.map((pct, index) => (
              <span
                key={`tb-${index}`}
                className="novel-moyu-traj-turn-tick"
                style={{ left: `${pct * 100}%` }}
                aria-hidden="true"
              />
            ))}
            {rangeSelection !== null && (
              <span
                className="novel-moyu-traj-range-band"
                style={{
                  left: `${rangeSelection[0] * 100}%`,
                  width: `${(rangeSelection[1] - rangeSelection[0]) * 100}%`,
                }}
                aria-hidden="true"
              />
            )}
            <span
              ref={hoverLineRef}
              className="novel-moyu-traj-hover-line"
              style={{ left: '0%', display: 'none' }}
              aria-hidden="true"
            />
            {bars.map((bar) => {
              const focus = focusStateFor(bar.event.key)
              return (
                <button
                  key={bar.event.key}
                  type="button"
                  className="novel-moyu-traj-span"
                  aria-label={`${bar.turn.name} · ${bar.event.summary}`}
                  data-kind={bar.event.kind}
                  data-current={selectedKey === bar.event.key ? 'true' : undefined}
                  data-selected={focus === 'outside' ? 'false' : undefined}
                  data-search-match={bar.searchMatch ? undefined : 'false'}
                  style={
                    {
                      '--novel-traj-lane': bar.lane,
                      left: `${bar.start * 100}%`,
                      width: `${Math.max(0.8, (bar.end - bar.start) * 100)}%`,
                    } as CSSProperties
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    selectAndScrollTo(bar.event.key)
                  }}
                />
              )
            })}
          </div>
        </div>
      </section>

      <div className="novel-moyu-traj-split">
        <div ref={paneRef} className="novel-moyu-traj-pane">
          <table className="novel-moyu-traj-table">
            <colgroup>
              <col className="novel-moyu-traj-col-event" />
              <col className="novel-moyu-traj-col-content" />
            </colgroup>
            <tbody>
              {turns.map((turn) => {
                const matched = turn.events.filter((event) => matchesEvent(turn, event, normalizedQuery))
                if (matched.length === 0) return null
                const isTurnFolded = foldedTurns.has(turn.chapterIndex)
                const isCallsFolded = foldedCalls.has(turn.chapterIndex)
                const userEvent = matched.find((event) => event.kind === 'user') ?? matched[0]
                const toolEvents = matched.filter((event) => event.kind === 'tool')
                const visibleEvents: MoyuTrajectoryEvent[] = isTurnFolded
                  ? userEvent !== undefined
                    ? [userEvent]
                    : []
                  : isCallsFolded
                    ? matched.filter((event) => event.kind !== 'tool')
                    : matched
                const insertCollapsedCallsAt =
                  !isTurnFolded && isCallsFolded && toolEvents.length > 0 ? (userEvent !== undefined ? 1 : 0) : -1

                const rows: ReactNode[] = []
                visibleEvents.forEach((event, index) => {
                  const isTurnStart = index === 0
                  const isTurnEnd = !isTurnFolded && index === visibleEvents.length - 1
                  const isRowSelected = selectedKey === event.key
                  const isActiveTurn = activeTurnNumber === turn.turn
                  rows.push(
                    <tr
                      key={event.key}
                      tabIndex={0}
                      data-event-key={event.key}
                      data-kind={event.kind}
                      data-turn-start={isTurnStart ? 'true' : undefined}
                      data-turn-end={isTurnEnd ? 'true' : undefined}
                      data-selected={isRowSelected ? 'true' : undefined}
                      data-timeline-focus={focusStateFor(event.key)}
                      onClick={() => onSelectKey(isRowSelected ? null : event.key)}
                      onDoubleClick={() => {
                        if (isTurnStart || event.kind === 'message') toggleTurn(turn.chapterIndex)
                      }}
                      onKeyDown={(keyEvent) => {
                        if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
                          keyEvent.preventDefault()
                          onSelectKey(isRowSelected ? null : event.key)
                        }
                      }}
                    >
                      <td className="novel-moyu-traj-event-cell">
                        {event.requestNumber !== undefined && (
                          <span
                            className="novel-moyu-traj-req-dot"
                            data-label={t('reader.moyu.trajectory.requestLabel', { n: event.requestNumber })}
                            aria-hidden="true"
                          />
                        )}
                        {isActiveTurn && <span className="novel-moyu-traj-turn-rail" aria-hidden="true" />}
                        {isRowSelected && <span className="novel-moyu-traj-sel-rail" aria-hidden="true" />}
                        {isTurnStart && (
                          <span className={`novel-moyu-traj-turn-badge${isActiveTurn ? ' is-active' : ''}`}>
                            <span className="novel-moyu-traj-turn-full">
                              {t('reader.moyu.trajectory.turnLabel', { turn: turn.turn })}
                            </span>
                            <span className="novel-moyu-traj-turn-compact">
                              {t('reader.moyu.trajectory.turnCompact', { turn: turn.turn })}
                            </span>
                          </span>
                        )}
                        <div className="novel-moyu-traj-event-inner">
                          <span className="novel-moyu-traj-kind-slot">
                            <span className={`novel-moyu-traj-tag is-${event.kind}`}>
                              <span className="novel-moyu-traj-tag-icon" aria-hidden="true">
                                <KindIcon kind={event.kind} />
                              </span>
                              <span className="novel-moyu-traj-tag-label">
                                {t(`reader.moyu.trajectory.kind.${event.kind}`)}
                              </span>
                            </span>
                          </span>
                        </div>
                      </td>
                      <td className="novel-moyu-traj-content-cell">
                        {event.kind === 'tool' ? (
                          <span className="novel-moyu-traj-result-preview">
                            <span className="novel-moyu-traj-result-req">
                              <span className="novel-moyu-traj-tool-name">
                                {event.toolName ?? t('reader.moyu.trajectory.toolNameRead')}
                              </span>
                              <span className="novel-moyu-traj-tool-args">{event.toolArgs ?? event.summary}</span>
                            </span>
                            <span className="novel-moyu-traj-inline-res">
                              <span className="novel-moyu-traj-arrow" aria-hidden="true">
                                →
                              </span>
                              <span className="novel-moyu-traj-inline-res-text">{event.toolResult ?? ''}</span>
                            </span>
                          </span>
                        ) : (
                          <span className="novel-moyu-traj-content-text">{event.summary}</span>
                        )}
                      </td>
                    </tr>,
                  )

                  if (index + 1 === insertCollapsedCallsAt) {
                    const firstTool = toolEvents[0]
                    rows.push(
                      <tr key={`calls-summary-${turn.chapterIndex}`} data-collapsed-summary="calls">
                        <td className="novel-moyu-traj-event-cell">
                          {isActiveTurn && <span className="novel-moyu-traj-turn-rail" aria-hidden="true" />}
                        </td>
                        <td className="novel-moyu-traj-content-cell">
                          <button
                            type="button"
                            className="novel-moyu-traj-summary-btn"
                            onClick={() => toggleTurnCalls(turn.chapterIndex)}
                          >
                            {t('reader.moyu.trajectory.collapsedCalls', {
                              calls: toolEvents.length,
                              name: firstTool?.toolName ?? t('reader.moyu.trajectory.toolNameRead'),
                            })}
                          </button>
                        </td>
                      </tr>,
                    )
                  }
                })

                if (isTurnFolded) {
                  rows.push(
                    <tr key={`turn-summary-${turn.chapterIndex}`} data-collapsed-summary="turn" data-turn-end="true">
                      <td className="novel-moyu-traj-event-cell">
                        {activeTurnNumber === turn.turn && (
                          <span className="novel-moyu-traj-turn-rail" aria-hidden="true" />
                        )}
                      </td>
                      <td className="novel-moyu-traj-content-cell">
                        <button
                          type="button"
                          className="novel-moyu-traj-summary-btn"
                          onClick={() => toggleTurn(turn.chapterIndex)}
                        >
                          {t('reader.moyu.trajectory.collapsedTurn', {
                            steps: 1,
                            calls: toolEvents.length,
                          })}
                        </button>
                      </td>
                    </tr>,
                  )
                }

                return rows
              })}
            </tbody>
          </table>
        </div>

        {selectedEntry !== null && (
          <aside
            className="novel-moyu-traj-details"
            aria-label={t('reader.moyu.trajectory.detailTitle')}
            style={detailWidth === null ? undefined : { width: detailWidth }}
          >
            <div
              className="novel-moyu-traj-details-resize"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('reader.moyu.dockResize')}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                const parent = event.currentTarget.parentElement
                if (parent === null) return
                event.preventDefault()
                event.currentTarget.setPointerCapture(event.pointerId)
                splitDragRef.current = { x: event.clientX, width: parent.getBoundingClientRect().width }
              }}
              onPointerMove={(event) => {
                const origin = splitDragRef.current
                if (origin === null) return
                const next = Math.min(560, Math.max(280, Math.round(origin.width + origin.x - event.clientX)))
                setDetailWidth(next)
              }}
              onPointerUp={(event) => {
                event.currentTarget.releasePointerCapture(event.pointerId)
                splitDragRef.current = null
              }}
              onLostPointerCapture={() => {
                splitDragRef.current = null
              }}
            />
            <div className="novel-moyu-traj-details-head">
              <div className="novel-moyu-traj-details-title">
                <span className={`novel-moyu-traj-tag is-${selectedEntry.event.kind}`}>
                  {t(`reader.moyu.trajectory.kind.${selectedEntry.event.kind}`)}
                </span>
                <span className="novel-moyu-traj-details-loc">
                  {t('reader.moyu.trajectory.stepLoc', {
                    turn: selectedEntry.turn.turn,
                    step: selectedEntry.event.step,
                  })}
                </span>
              </div>
              <button
                type="button"
                className="novel-moyu-traj-detail-close"
                aria-label={t('reader.moyu.trajectory.detailClose')}
                onClick={() => onSelectKey(null)}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="novel-moyu-traj-detail-tabs" role="tablist">
              {availableTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={currentTab === tab.id}
                  className={`novel-moyu-traj-detail-tab${currentTab === tab.id ? ' is-on' : ''}`}
                  onClick={() => setDetailTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="novel-moyu-traj-detail-body" role="tabpanel">
              {currentTab === 'overview' && (
                <>
                  <dl className="novel-moyu-traj-detail-rows">
                    <div>
                      <dt>{t('reader.moyu.trajectory.meta.status')}</dt>
                      <dd>{t('reader.moyu.trajectory.meta.statusDone')}</dd>
                    </div>
                    <div>
                      <dt>{t('reader.moyu.trajectory.meta.tokens')}</dt>
                      <dd>{selectedEntry.event.tokensLabel}</dd>
                    </div>
                    <div>
                      <dt>{t('reader.moyu.trajectory.meta.duration')}</dt>
                      <dd>{selectedEntry.event.durationLabel}</dd>
                    </div>
                    <div>
                      <dt>{t('reader.moyu.trajectory.detailParagraphs')}</dt>
                      <dd>{selectedEntry.turn.detail.paragraphs}</dd>
                    </div>
                    <div>
                      <dt>{t('reader.moyu.trajectory.detailChars')}</dt>
                      <dd>{selectedEntry.turn.detail.chars}</dd>
                    </div>
                  </dl>
                  <div className="novel-moyu-traj-detail-preview">
                    <pre className="novel-moyu-traj-detail-pre">{selectedEntry.event.rawText}</pre>
                  </div>
                </>
              )}
              {currentTab === 'preview' && (
                <div className="novel-moyu-traj-detail-preview">
                  <pre className="novel-moyu-traj-detail-pre">{selectedEntry.event.rawText}</pre>
                </div>
              )}
              {currentTab === 'raw' && (
                <div className="novel-moyu-traj-detail-preview">
                  <pre className="novel-moyu-traj-detail-pre">
                    {JSON.stringify(
                      {
                        turn: selectedEntry.turn.turn,
                        step: selectedEntry.event.step,
                        kind: selectedEntry.event.kind,
                        summary: selectedEntry.event.summary,
                      },
                      null,
                      2,
                    )}
                  </pre>
                </div>
              )}
              {currentTab === 'args' && (
                <div className="novel-moyu-traj-detail-preview">
                  <pre className="novel-moyu-traj-detail-pre">
                    {JSON.stringify({ path: selectedEntry.event.toolArgs ?? selectedEntry.event.summary }, null, 2)}
                  </pre>
                </div>
              )}
              {currentTab === 'result' && (
                <div className="novel-moyu-traj-detail-preview">
                  <pre className="novel-moyu-traj-detail-pre">{selectedEntry.event.rawText}</pre>
                </div>
              )}
              {currentTab === 'timing' && (
                <dl className="novel-moyu-traj-detail-rows">
                  <div>
                    <dt>{t('reader.moyu.trajectory.meta.duration')}</dt>
                    <dd>{selectedEntry.event.durationLabel}</dd>
                  </div>
                  <div>
                    <dt>{t('reader.moyu.trajectory.detailReveal')}</dt>
                    <dd>{selectedEntry.turn.detail.reveal}</dd>
                  </div>
                  <div>
                    <dt>{t('reader.moyu.trajectory.detailTok')}</dt>
                    <dd>{selectedEntry.turn.detail.tok}</dd>
                  </div>
                </dl>
              )}
              <button
                type="button"
                className="novel-moyu-traj-detail-open"
                onClick={() => onOpenInReader(selectedEntry.turn.chapterIndex)}
              >
                {t('reader.moyu.openInReader')}
              </button>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
