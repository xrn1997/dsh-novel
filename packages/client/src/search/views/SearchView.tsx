import { useSearchShortcut } from '../../ui/shortcuts.js'
import { Icon } from '../../ui/icons.js'
import type { ReactNode } from 'react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { SEARCH_BOOKS_CAP } from '@dsh-novel/shared/wire.js'
import { firstLineOf } from '@dsh-novel/shared/message.js'
import { describeError } from '../../app/api.js'
import { plural, useCopy } from '../../copy/index.js'
import type { Translate } from '../../copy/index.js'
import { searchSummarySegments } from '../../copy/search-summary.js'
import { prodJobViewDeps } from '../../app/deps.js'
import type { JobViewDeps, RowActionDeps } from '../../app/deps.js'
import { ensurePanelShelf } from '../../shelf/panel-shelf.js'
import { useSearchJob } from '../search-job.js'
import { useSearchLanding } from '../search-landing.js'
import type { SearchLanding } from '../search-landing.js'
import { bookRowKey, deriveRound } from '../search-view-model.js'
import type { GroupView, RoundView } from '../search-view-model.js'
import { addShelfSeat } from '../../shelf/shelf-model.js'
import { navigate, prefsStore, routeStore, useStore, useStoreValue } from '../../app/store.js'
import { EmptyState, ProgressBar, searchPct, StatusBadge } from '../../ui/bits.js'
import { BookRow, HitRow } from './SearchRows.js'

/** 搜索：提交一轮**后台任务** + 按游标轮询增量渲染 + 默认按书一行、逐源那一档降级成页尾折叠。
 *  两条轴都要在：整库逐源铺开翻不完，而「源好坏各自可见」是这条链路的排查轴——降级不是删除。
 *  在途循环归 `client/search/search-job.ts`：本组件不持有批请求，切 tab 卸载不丢整轮。
 *  陈旧回调防线在 `search-job`（轮次身份 = jobId）；轮级派生住 `shared/round-summary.ts`，
 *  两条轴的行身份与逐源回读住 `search-view-model.ts`。测试钉子：placeholder「书名 / 作者」、
 *  form aria-label「搜索书籍」、空态两分支文案。 */

export function SearchView({ deps = prodJobViewDeps }: { deps?: JobViewDeps }): ReactNode {
  const t = useCopy()
  const shortcut = useSearchShortcut()
  const plain = useStoreValue(prefsStore, (p) => p.readingMode === 'moyu')
  const { route } = useStore(routeStore)
  const initialKeyword = route.name === 'search' ? (route.keyword ?? '') : ''
  const [perSource, setPerSource] = useState(false)
  const [keyword, setKeyword] = useState(initialKeyword)
  const { round, error, submit, cancel } = useSearchJob(deps, t)
  /** mount 提交的一次性闸：ref 防 StrictMode 同实例二次 effect。 */
  const consumed = useRef<string | null>(null)
  useEffect(() => {
    if (initialKeyword === '' || consumed.current === initialKeyword) return
    consumed.current = initialKeyword
    void submit(initialKeyword)
    // route.keyword 只消费一次，提交即摘除：routeStore 跨卸载存活，不摘的话重挂载会重新提交，
    // 而服务端搜索读面是单槽（新提交即替换、旧轮被杀）。摘除后重挂载只剩 search-job 的「挂载即恢复」。
    navigate({ name: 'search' })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  /** 恢复轮次时回填搜索框（每挂载至多一次、只在框为空时）：结果配一个空输入框会像没搜过。 */
  const filled = useRef(false)
  useEffect(() => {
    if (round === null || filled.current || keyword !== '') return
    filled.current = true
    setKeyword(round.keyword)
  }, [round]) // eslint-disable-line react-hooks/exhaustive-deps
  /** 落架基线：投影随面板卸载清空，而 routeStore 跨卸载存活——面板重开时已在架的书会重写成
   *  「＋ 加书架」，故先读一次服务端书架（`ADR-0046`）；只为基线，不带 bookKey。 */
  useEffect(() => {
    void ensurePanelShelf({
      apiGet: deps.apiGet,
      describeError: (e: unknown): string => describeError(e, t),
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const running = round !== null && round.running
  const progress = round !== null && round.running ? { done: round.done, total: round.total } : null
  /** 一轮的现场：memo 身份 = (轮次 id, 关键词, 组数)——组只增不减，三者不变现场就不变；
   *  累积器由 `client/search/search-job.ts` 单点持有，派生在 `search-view-model.deriveRound`。 */
  const view = useMemo<RoundView | null>(
    () => (round === null ? null : deriveRound(round)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [round?.id, round?.keyword, round?.groups.length],
  )
  /** 落架账住 `panel-shelf.ts`，加架排队住 `search-landing.ts`；写口仍是 `addShelfSeat`，
   *  视图只把它包成 `addSeat` 注入并保留回执措辞。 */
  const landing = useSearchLanding({ addSeat: (input) => addShelfSeat(input, deps) })
  const summary = view !== null && !running ? view.summary : null
  // 空参与集与「搜了没命中」是两件事：前者 total=0（源全停用/未导入），后者有源但零分组
  const emptyPlan = progress === null && round !== null && round.total === 0

  // 进度算式的单点在 bits.searchPct（按源数算 + clamp；与任务式的 jobPct 不同口径，已裁各自具名不合并）
  const pct = searchPct(round === null ? null : { done: round.done, total: round.total })
  const live =
    progress !== null ? (
      progress.total === 0 ? (
        <>{t('search.starting')}</>
      ) : (
        <>
          {t('search.progress.prefix')}
          <b>{progress.done}</b>
          {plural(t, progress.total, 'search.progress.suffix.one', 'search.progress.suffix.other', {
            total: progress.total,
          })}
        </>
      )
    ) : summary === null || (summary.searched === 0 && !round?.cancelled) || view === null ? null : (
      <>
        {/* 视野收过一条时收口必须两个数并报：只报 hits 与默认视野对不上号。 */}
        {searchSummarySegments(t, {
          searched: summary.searched,
          hits: summary.hits,
          merged: view.merged.total,
          answered: summary.answered,
          relevant: summary.kept,
          failed: summary.failed,
          stopped: round?.cancelled === true,
        }).map((seg, i) => (seg.emphasis ? <b key={i}>{seg.text}</b> : <Fragment key={i}>{seg.text}</Fragment>))}
      </>
    )
  return (
    <div ref={shortcut.root} data-novel-view="search" data-plain={plain} className="novel-view">
      <div className="novel-wrap">
        <div className="novel-search-bar">
          <button className="novel-link-btn muted novel-search-back" onClick={() => navigate({ name: 'shelf' })}>
            <Icon name="left" size={14} />
            {t('search.back')}
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit(keyword)
            }}
            className="novel-search-form"
            aria-label={t('search.label')}
          >
            <label className="novel-searchbox">
              <Icon name="search" size={17} />
              <input
                ref={shortcut.input}
                aria-keyshortcuts={shortcut.hint?.aria}
                title={shortcut.hint?.text}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={t('search.placeholder')}
                aria-label={t('search.label')}
              />
            </label>
            <button type="submit" className="novel-btn primary" disabled={running}>
              {running ? t('search.searching') : t('search.submit')}
            </button>
          </form>
        </div>
        <div data-novel-search-progress data-running={running} className="novel-search-prog">
          <ProgressBar pct={pct} label={t('search.label')} />
          {live === null && !running ? null : (
            <div className="novel-prog-text">
              <span>{live}</span>
              {/* 停止 = 不再往下搜，**已搜出来的全部留下**（服务端只进终态、不清结果）。 */}
              {running ? (
                <button type="button" className="novel-btn sm" onClick={cancel}>
                  {t('search.cancel')}
                </button>
              ) : null}
            </div>
          )}
        </div>
        {error === null ? null : (
          <div className="novel-err novel-note-md">{t('search.interrupted', { detail: error })}</div>
        )}
        {view !== null &&
          progress === null &&
          error === null &&
          !round?.cancelled &&
          view.parts.length === 0 &&
          (emptyPlan ? (
            <EmptyState title={t('search.empty.noSources.title')} hint={t('search.empty.noSources.hint')} />
          ) : (
            <EmptyState title={t('search.empty.noHits.title')} hint={t('search.empty.noHits.hint')} />
          ))}
        {/* 按书在前：一本一行；整轮都被判 suspect 时这一档是空的。 */}
        {view !== null && view.bookViews.length > 0 && (
          <ul data-novel-books>
            {view.bookViews.map((item) => (
              <BookRow key={bookRowKey(item.book)} item={item} plain={plain} deps={deps} landing={landing} />
            ))}
          </ul>
        )}
        {view !== null && view.merged.total > view.bookViews.length && (
          <div className="novel-note-sm">
            {plural(t, view.merged.total, 'search.books.capped.one', 'search.books.capped.other', {
              n: view.merged.total,
              cap: SEARCH_BOOKS_CAP,
            })}
          </div>
        )}
        {/* 逐源那一档不删、降级到页尾折叠：各家给了几条、哪一家未响应，仍是排查轴 */}
        {view !== null && view.parts.length !== 0 && (
          <details
            className="novel-fail"
            data-novel-per-source
            onToggle={(event) => setPerSource(event.currentTarget.open)}
          >
            <summary>
              <Icon name="sources" />
              {perSource
                ? plural(
                    t,
                    view.parts.length,
                    'search.perSource.summary.open.one',
                    'search.perSource.summary.open.other',
                    {
                      n: view.parts.length,
                    },
                  )
                : plural(t, view.parts.length, 'search.perSource.summary.one', 'search.perSource.summary.other', {
                    n: view.parts.length,
                  })}
              <Icon name="down" className="novel-book-chev" />
            </summary>
            {(perSource || view.summary.hits + view.parts.length <= 40) &&
              renderGroups(view.groupViews, deps, landing, t)}
          </details>
        )}
      </div>
    </div>
  )
}

/** 按源那一档（页尾折叠内容）：逐源分组，默认视野只摆 kept（判据与档序在 `shared/relevance`），
 *  suspect 收进组内折叠——「判掉了但还在」不是「一条都没判掉」。计数两个数都给、单位是**条**。
 *  行 key 由轮级派生预计算（`search-view-model` 的 `GroupView`），纯下标 key 会在重排时串行态。
 *  失败组也留在 `groupViews` 里，由本函数按 `error` 挪进失败折叠。 */
function renderGroups(groupViews: GroupView[], deps: RowActionDeps, landing: SearchLanding, t: Translate): ReactNode {
  const hits = groupViews.filter((gv) => gv.partition.group.error === undefined)
  const failed = groupViews.filter((gv) => gv.partition.group.error !== undefined)
  if (hits.length === 0 && failed.length === 0) return null
  return (
    <div className="novel-groups">
      {hits.map((gv) => {
        const g = gv.partition.group
        const { kept, suspect } = gv.partition.part
        return (
          <section key={g.sourceId} className="novel-group">
            <header className="novel-group-head">
              <strong>{g.sourceName}</strong>
              {/* 状态走 bits.StatusBadge（文案随当前语言，原始状态字不进 UI） */}
              <StatusBadge status={g.status} />
              <span className="novel-muted">
                {suspect.length === 0
                  ? plural(t, kept.length, 'search.group.hits.one', 'search.group.hits.other', { n: kept.length })
                  : t('search.group.relevant', { n: kept.length, total: g.hits.length })}
              </span>
            </header>
            <div className="novel-list">
              {gv.keptRows.map((r, i) => (
                <HitRow key={gv.keptKeys[i]} row={r} deps={deps} landing={landing} />
              ))}
            </div>
            {suspect.length === 0 ? null : (
              <details className="novel-fail">
                <summary>
                  {plural(t, suspect.length, 'search.group.suspect.one', 'search.group.suspect.other', {
                    n: suspect.length,
                  })}
                </summary>
                <div className="novel-list novel-fail-list">
                  {gv.suspectRows.map((r, i) => (
                    <HitRow key={gv.suspectKeys[i]} row={r} deps={deps} landing={landing} />
                  ))}
                </div>
              </details>
            )}
          </section>
        )
      })}
      {failed.length === 0 ? null : (
        <details className="novel-fail">
          <summary>
            {plural(t, failed.length, 'search.group.failed.one', 'search.group.failed.other', { n: failed.length })}
          </summary>
          <div className="novel-group novel-fail-list">
            {failed.map((gv) => {
              const g = gv.partition.group
              return (
                <div key={g.sourceId}>
                  <span>{g.sourceName}</span>
                  <span className="novel-err"> · {g.error?.code}</span>
                  <div className="novel-note-sm">
                    {g.error === undefined ? null : firstLineOf(g.error.message)}
                    {g.statusDetail === undefined
                      ? null
                      : t('search.statusDetail', { detail: firstLineOf(g.statusDetail) })}
                  </div>
                </div>
              )
            })}
          </div>
        </details>
      )}
    </div>
  )
}
