import { useSearchShortcut } from '../../ui/shortcuts.js'
import { Icon } from '../../ui/icons.js'
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { LOCAL_BOOK_EXTENSIONS, LOCAL_SOURCE_ID, queries } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { plural, useCopy } from '../../copy/index.js'
import { prodShelfDeps } from '../../app/deps.js'
import type { ShelfDeps } from '../../app/deps.js'
import { loadPanelShelf, panelShelf, shelfWrites, setPanelShelfFilter, setPanelShelfKeyword } from '../panel-shelf.js'
import { navigate, prefsStore, useStore, useStoreValue } from '../../app/store.js'
import { ttsPlayer } from '../../tts/player.js'
import type { LocalImportResponse, ShelfEntry } from '@dsh-novel/shared/wire.js'
import { coverFallbackChar, EmptyState, ProgressBar, WarningList } from '../../ui/bits.js'
import { Dialog } from '../../ui/dialog.js'
import { SearchRoundBar } from '../../search/views/SearchRoundBar.js'
import {
  deleteBookCopy,
  deleteBooksCopy,
  filterShelfBooks,
  localImportLabel,
  localImportNote,
  SHELF_FILTERS,
  shelfCardMeta,
  shelfSourceTag,
} from '../shelf-model.js'
import { coverTintClass, sourceTintClass } from '../../app/util.js'

/** 本地书保留源 id 归 wire 契约（`LOCAL_SOURCE_ID`）：不要手抄 '__local__'，双份即漂移。 */

/** 书架：标题与搜索、筛选、书单，网格末位常驻导入卡。摸鱼模式下用无封面的紧凑列表。
 * 不做「搜一本书」引导卡——同一职责不留第二个入口。筛选与卡片元信息归 shelf-model。
 * 承载元素口径：卡片与引导卡是真 <button>，删除钮是其**兄弟**而非后代（守卫 ui-system）；零行内 style。
 *
 * 多选态（批量删除）：「选择」入态后筛选簇让位给批量条，卡片点击改为勾选。「全选」= 当前筛选可见的书
 * （筛选在多选态定格）。选择态是**现场**（组件 state，不进 store）；批量走一次 POST shelf/batch-delete。
 *
 * 本地书导入：分流按**内容**在服务端做（ZIP 魔数）；**有持久告警时不跳**，就地摆出回执——跳走等于
 * 把有损事项吞掉。测试钉子文案住 `copy/shelf.ts`，改文案先改字典。
 */

export function ShelfView({ deps = prodShelfDeps }: { deps?: ShelfDeps }): ReactNode {
  const t = useCopy()
  const shortcut = useSearchShortcut()
  // 书架读取面、筛选/关键字与落架账都住面板期投影（`panel-shelf`）：切 tab 再回来不被卸载洗掉。
  const { books, error: loadError, keyword, filter, landed } = useStore(panelShelf)
  /** 「正在听」只投影播放层的一格原语：整店订阅会让每段推进（段号、当前句）都把整张网格重渲染。 */
  const plain = useStoreValue(prefsStore, (p) => p.readingMode === 'moyu')
  const playingBookKey = useStoreValue(ttsPlayer, (s) => (s.playing ? s.bookKey : null))
  const [imgFailed, setImgFailed] = useState<Record<string, boolean>>({})
  // 文件选择器提示可选扩展名，真实格式和有损导入说明以服务端回执为准。
  const [importError, setImportError] = useState<string | null>(null)
  /** 导入回执现场（**只在有持久警告时**）：服务端回执原样持有；有警告时不自动进阅读器。 */
  const [imported, setImported] = useState<LocalImportResponse | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null) // 导入入口的触发方 = 网格引导卡/空架兜底卡
  /** 本视图是否仍在场。`navigate` 是模块级 store 动作，卸载后的 `.then` 照样执行——不加闸，导入落地时
   *  用户已被切走却会被拽进阅读器。在场走场景内提示，切走走瞬态层。 */
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  // 删除书籍（卡片 ✕ → 模态确认 → DELETE shelf/:key；本地书服务端连删磁盘文件）
  const [pendingDel, setPendingDel] = useState<{ books: ShelfEntry[]; batch: boolean } | null>(null)
  const [delError, setDelError] = useState<string | null>(null)
  const [delBusy, setDelBusy] = useState(false)
  // 多选现场：selectMode + 已勾选的 bookKey（批请求的 targets 由 books 过滤得出 = 书架序）。
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const clearDel = (): void => {
    setPendingDel(null)
    setDelError(null)
    setDelBusy(false)
  }
  const cancelDel = (): void => {
    if (!delBusy) clearDel()
  }
  const exitSelect = (): void => {
    setSelectMode(false)
    setSelected([])
  }
  const toggleSelect = (bookKey: string): void => {
    setSelected((prev) => (prev.includes(bookKey) ? prev.filter((k) => k !== bookKey) : [...prev, bookKey]))
  }
  /** 模态在场期间的键盘接管不在这层：契约唯一住址是 `views/dialog.tsx`，本层只交标题、内容与钮。 */
  /** 确认删除：**入口决定路径**——单本 ✕ 走 DELETE shelf/:key，多选走一次 POST shelf/batch-delete。
   *  成功才本地过滤 + 清勾选（失败半场卡片保留）。 */
  const confirmDelete = (): void => {
    if (pendingDel === null || delBusy) return
    const { books: targets, batch } = pendingDel
    const targetKeys = new Set(targets.map((b) => b.bookKey))
    // 两个入口都保证至少一本（单本 ✕ 恒给 [b]，多选入口挡过空集）：这一支不可达。
    const [only] = targets
    if (only === undefined) return
    setDelBusy(true)
    void shelfWrites.remove(deps.apiSend, batch ? targetKeys : only.bookKey).then(
      () => {
        setSelected((prev) => prev.filter((k) => !targetKeys.has(k)))
        if (batch) setSelectMode(false) // 批量成功即收工（这一批现场已消费完）
        clearDel()
      },
      (e: unknown) => {
        // 失败留在模态内：错误就地呈现，可重试可取消（错误不再散落到页面流里粘屏）
        setDelError(describeError(e, t))
        setDelBusy(false)
      },
    )
  }
  /** 取书架：失败由投影落成 `[] + error`，不许伪装成空架（网络失败写成空数组会渲染「书架空空」）。 */
  const loadShelf = (): void => {
    void loadPanelShelf({
      apiGet: deps.apiGet,
      describeError: (e) => describeError(e, t),
    }).then((outcome) => {
      if (!aliveRef.current) return
      if (outcome === 'stale') return loadShelf()
      // 读面成功才清封面失败表：一次瞬时失败不许在面板存活期内永久降级；`failed` / `stale` 不清——判据取这一发落点。
      if (outcome === 'ok') setImgFailed({})
    })
  }
  const lastLanded = useRef<typeof landed | null>(null)
  useEffect(() => {
    // 从搜索页回来时，旧的入架写入可能晚于首次 GET。缺行要重取包含来源名的完整列表。
    const before = lastLanded.current
    lastLanded.current = landed
    if (before === null || (landed.size > (books?.length ?? 0) && [...landed].some((key) => !before.has(key)))) {
      loadShelf()
    }
  }, [landed]) // eslint-disable-line react-hooks/exhaustive-deps
  const search = (): void => {
    if (keyword.trim() !== '') navigate({ name: 'search', keyword: keyword.trim() })
  }
  /** 当前筛选下的可见条目（网格、全选、计数共用同一份派生） */
  const shown = books === null ? [] : filterShelfBooks(books, filter)
  // 选中集合一次建好：网格逐卡与批量删除都用 O(1) 命中，不再对每本 O(n) includes。
  const selectedSet = new Set(selected)
  /** 「全选」= 当前筛选可见的书（筛选在多选态定格，故这条口径有唯一答案） */
  const selectAllVisible = (): void => setSelected(shown.map((b) => b.bookKey))
  /** 「删除所选」→ 开模态：**点击时刻快照**选中项（模态在场期间书架怎么变都不改这批目标） */
  const openBatchConfirm = (): void => {
    const targets = (books ?? []).filter((b) => selectedSet.has(b.bookKey))
    if (targets.length === 0 || pendingDel !== null) return
    setDelError(null)
    setPendingDel({ books: targets, batch: true })
  }
  const importCard = (
    <button
      className="novel-card novel-card-ghost"
      aria-label={t('shelf.import')}
      onClick={() => fileRef.current?.click()}
    >
      <span className="novel-ghost-cover">
        <span className="novel-ghost-plus" aria-hidden="true">
          +
        </span>
        <span className="novel-card-title">{t('shelf.import')}</span>
        <span className="novel-card-meta">{t('shelf.importHint')}</span>
      </span>
    </button>
  )
  /** 有警告的导入留在本页：先把新书摆进网格（服务端真相，含来源投影），再让用户自己点进阅读器 */
  const openImported = (): void => {
    const b = imported
    if (b === null) return
    setImported(null)
    navigate({ name: 'reader', sourceId: b.sourceId, bookKey: b.bookKey, title: b.title })
  }
  return (
    <div ref={shortcut.root} data-novel-view="shelf" data-plain={plain} className="novel-view">
      <div className="novel-wrap">
        <header className="novel-shelf-head">
          <h1 className="novel-shelf-title">
            {t('shelf.title')}
            {books === null || books.length === 0 ? null : (
              <span className="novel-shelf-count">
                {plural(t, books.length, 'count.books.one', 'count.books.other')}
              </span>
            )}
          </h1>
          {/* 行2：搜索框单独一行（聚合搜索 = 找新书入口，与书架筛选不是同一语义组）。 */}
          <div className="novel-shelf-search">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                search()
              }}
              aria-label={t('shelf.search.label')}
            >
              <label className="novel-searchbox">
                <Icon name="search" size={17} />
                <input
                  ref={shortcut.input}
                  aria-keyshortcuts={shortcut.hint?.aria}
                  title={shortcut.hint?.text}
                  value={keyword}
                  onChange={(e) => setPanelShelfKeyword(e.target.value)}
                  placeholder={t('shelf.search.placeholder')}
                  aria-label={t('shelf.search.label')}
                />
              </label>
              <button type="submit" className="novel-btn primary">
                {t('shelf.search.submit')}
              </button>
            </form>
            <span className="novel-shelf-search-note">{t('shelf.search.scope')}</span>
          </div>
          {/* 行3：书架筛选簇（有书才渲染——空架/加载中没有可筛的东西）；排序灰字跟簇尾。
              多选态里这一行让位给批量条（复用书源管理的 .novel-selbar 与同款词汇）——筛选
              随入场定格，「全选」的口径才有唯一答案。 */}
          {books === null || books.length === 0 ? null : selectMode ? (
            <div data-novel-selbar className="novel-selbar novel-shelf-selbar">
              <strong>
                {plural(t, selected.length, 'shelf.selected.one', 'shelf.selected.other', { n: selected.length })}
              </strong>
              <span className="novel-selbar-links">
                <button className="novel-link-btn" onClick={selectAllVisible}>
                  {t('shelf.selectAll')}
                </button>
                <button className="novel-link-btn" onClick={() => setSelected([])}>
                  {t('shelf.clearSelection')}
                </button>
              </span>
              <span className="novel-grow" />
              <span className="novel-selbar-end">
                <button className="novel-btn sm danger" disabled={selected.length === 0} onClick={openBatchConfirm}>
                  {t('shelf.deleteSelected')}
                </button>
                <button className="novel-btn sm ghost" onClick={exitSelect}>
                  <Icon name="exitSelect" size={14} />
                  {t('shelf.exitSelect')}
                </button>
              </span>
            </div>
          ) : (
            <div className="novel-shelf-filter">
              <div className="novel-seg" role="group" aria-label={t('shelf.filter.label')}>
                {SHELF_FILTERS.map((f) => (
                  <button
                    key={f.key}
                    className={filter === f.key ? 'on' : undefined}
                    aria-pressed={filter === f.key}
                    onClick={() => setPanelShelfFilter(f.key)}
                  >
                    {t(f.labelKey)}
                  </button>
                ))}
              </div>
              <span className="novel-sep" aria-hidden="true" />
              <button className="novel-check-toggle" onClick={() => setSelectMode(true)}>
                <Icon name="select" />
                {t('shelf.select')}
              </button>
              <span className="novel-sep" aria-hidden="true" />
              <span className="novel-shelf-sort">{t('shelf.sortNote')}</span>
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            aria-label={t('shelf.import')}
            accept={Object.values(LOCAL_BOOK_EXTENSIONS).flat().join(',')}
            className="novel-file-hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f === undefined) return
              setImportError(null)
              setImported(null)
              void deps.apiUpload<LocalImportResponse>(queries.localImport({ name: f.name }), f).then(
                (book) => {
                  if (!aliveRef.current) {
                    deps.pushOk(t('shelf.notice.imported', { title: book.title, note: localImportNote(book, t) }))
                    return
                  }
                  if (book.warnings.length > 0) {
                    setImported(book) // 跳走就吞了交代：留在本页把它说完
                    loadShelf()
                    return
                  }
                  navigate({ name: 'reader', sourceId: book.sourceId, bookKey: book.bookKey, title: book.title })
                },
                (err: unknown) => {
                  // 透出服务端给出的损坏、加密、超限等具体原因。
                  const text = describeError(err, t)
                  if (aliveRef.current) setImportError(text)
                  else deps.pushError(t('shelf.notice.importFailed', { detail: text }))
                },
              )
            }}
          />
        </header>
        {/* 「本轮搜索」条：退出搜索页之后回得去那一轮的唯一入口（终态；在跑的那一格归常驻泳道）。
            它读的是 `search-surface` 的全局镜像，轮询单实例住常驻状态层——书架不自己轮询。 */}
        <SearchRoundBar />
        {/* 错误面：导入/加载两处场景内提示；删除错误在确认模态内就地呈现，不散落页面流 */}
        {importError === null ? null : (
          <div role="alert" className="novel-err novel-note-sm">
            {importError}
          </div>
        )}
        {/* 导入回执（只在有持久警告时）：书名/作者/封面直接用服务端回执，不是本地猜的。 */}
        {imported === null ? null : (
          <div className="novel-import-note" role="status">
            <div className="novel-import-head">
              {imported.coverUrl === undefined || imgFailed[imported.bookKey] === true ? (
                <span className="novel-cover-fallback sm">{t('shelf.local')}</span>
              ) : (
                <img
                  className="novel-cover"
                  src={imported.coverUrl}
                  alt=""
                  loading="lazy"
                  onError={() => setImgFailed((m) => ({ ...m, [imported.bookKey]: true }))}
                />
              )}
              <div className="novel-import-who">
                <div className="novel-card-title">{t('shelf.receipt.title', { title: imported.title })}</div>
                <div className="novel-muted novel-note-sm">
                  {imported.author === undefined
                    ? localImportLabel(imported, t)
                    : `${imported.author} · ${localImportLabel(imported, t)}`}
                </div>
              </div>
            </div>
            <div className="novel-prefs-label">
              {plural(t, imported.warnings.length, 'shelf.receipt.notes.one', 'shelf.receipt.notes.other', {
                n: imported.warnings.length,
              })}
            </div>
            <WarningList warnings={imported.warnings} />
            <div className="novel-import-acts">
              <button className="novel-btn sm" onClick={() => setImported(null)}>
                {t('shelf.receipt.later')}
              </button>
              <button className="novel-btn sm primary" onClick={openImported}>
                {t('shelf.receipt.start')}
              </button>
            </div>
          </div>
        )}
        {/* 删除在途时取消钮、Esc、遮罩都不关闭确认框；失败留在原书的框内重试。 */}
        {pendingDel === null
          ? null
          : (() => {
              const [only] = pendingDel.books
              // 单本入口恒带 1 本：`only` 缺席这一支不可达，落到多选口径只为不造第四条渲染分支
              const copy =
                pendingDel.batch || only === undefined
                  ? deleteBooksCopy(pendingDel.books, t)
                  : deleteBookCopy(only.title, only.sourceId === LOCAL_SOURCE_ID, t)
              return (
                <Dialog
                  title={copy.confirm}
                  onClose={cancelDel}
                  actions={
                    <>
                      <button className="novel-btn sm" onClick={cancelDel} disabled={delBusy}>
                        {t('common.cancel')}
                      </button>
                      <button className="novel-btn sm danger solid" onClick={confirmDelete} disabled={delBusy}>
                        {t('shelf.delete.confirm')}
                      </button>
                    </>
                  }
                >
                  {copy.warn === null ? (
                    <div className="novel-modal-body">{t('shelf.delete.online')}</div>
                  ) : (
                    <div className="novel-modal-warn">{copy.warn}</div>
                  )}
                  {delBusy ? <div className="novel-modal-body">{t('shelf.delete.busy')}</div> : null}
                  {delError === null ? null : (
                    <div className="novel-err novel-note-sm">{t('shelf.delete.failed', { detail: delError })}</div>
                  )}
                </Dialog>
              )
            })()}
        {loadError === null ? null : (
          <div className="novel-err novel-note-md">{t('shelf.loadFailed', { detail: loadError })}</div>
        )}
        {books === null ? (
          // 骨架按网格占位：文字→整屏网格的一跳会顶掉用户刚看清的位置
          <div className="novel-grid">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="novel-cell" aria-hidden="true">
                <div className="novel-sk novel-sk-cover" />
                <div className="novel-sk novel-sk-line" />
                <div className="novel-sk novel-sk-line sm" />
              </div>
            ))}
          </div>
        ) : books.length === 0 ? (
          loadError === null ? (
            // 真零本：空态文案（测试钉子原文）+ 单卡导入兜底——空架也要有导入入口（引导卡是唯一入口）
            <>
              <EmptyState title={t('shelf.empty.title')} hint={t('shelf.empty.hint')} />
              <div className="novel-grid solo">{importCard}</div>
            </>
          ) : (
            <EmptyState title={t('shelf.unavailable')} hint={t('shelf.empty.hint')} />
          )
        ) : (
          <div className="novel-grid">
            {shown.map((b) => {
              const isLocal = b.sourceId === LOCAL_SOURCE_ID
              const failed = imgFailed[b.bookKey] === true
              const meta = shelfCardMeta(b, t)
              const srcTag = shelfSourceTag(b, t)
              // 书架只有一条消费位置（progress）：「正在听」只标播放层**此刻在放**的那一本，暂停即不再声称。
              const nowPlaying = playingBookKey === b.bookKey
              const picked = selectedSet.has(b.bookKey)
              return (
                <div
                  key={b.bookKey}
                  data-novel-shelf-book
                  className={`novel-cell${selectMode ? ' sel' : ''}${picked ? ' on' : ''}`}
                >
                  <button
                    className="novel-card"
                    // 多选态里卡片就是勾选件（aria-pressed 如实）；两种态下都是真 <button>。
                    aria-label={
                      selectMode
                        ? picked
                          ? t('shelf.unpick', { title: b.title })
                          : t('shelf.pick', { title: b.title })
                        : t('shelf.read', { title: b.title })
                    }
                    aria-pressed={selectMode ? picked : undefined}
                    onClick={() => {
                      if (selectMode) {
                        toggleSelect(b.bookKey)
                        return
                      }
                      navigate({ name: 'reader', sourceId: b.sourceId, bookKey: b.bookKey, title: b.title })
                    }}
                  >
                    <span data-novel-shelf-cover className="novel-cover-box">
                      {/* 在摸鱼模式下跳过封面请求，切换布局仍共用同一个书架和进度。 */}
                      {plain ? null : b.coverUrl !== undefined && !failed ? (
                        <img
                          className="novel-cover"
                          src={b.coverUrl}
                          alt=""
                          loading="lazy"
                          onError={() => setImgFailed((m) => ({ ...m, [b.bookKey]: true }))}
                        />
                      ) : (
                        <span className={`novel-cover-fallback ${isLocal ? 'sm' : coverTintClass(b.title)}`}>
                          <span className="novel-cover-char">{coverFallbackChar(b.title)}</span>
                        </span>
                      )}
                      {/* 封面顶左 = 「正在听」徽标（出流角标，不吃任何一行文字的宽度；待在书名行
                              里会把长书名挤成省略号——读数与判据见
                              tests/browser/shelf-nowplaying-layout.test.tsx）。多选态顶左归勾选标记，
                              徽标让位（与「勾选占左上」的既有角落政策同一条判据；在听哪一本仍由迷你条说）。 */}
                      {nowPlaying && !selectMode ? (
                        <span data-novel-now-playing className="novel-card-now">
                          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M2 9h3v6H2zM8 3h3v18H8zM14 6h3v12h-3zM20 10h3v4h-3z" />
                          </svg>
                          {t('tts.shelf.nowPlaying')}
                        </span>
                      ) : null}
                      {/* 来源只标一次，本地与在线共用同一个位置。 */}
                      <span className="novel-cover-foot">
                        {srcTag === null ? (
                          <span data-novel-origin="local" className="novel-local-tag">
                            {t('shelf.local')}
                          </span>
                        ) : (
                          <span
                            data-novel-origin="online"
                            className={`novel-src-tag ${sourceTintClass(b.sourceId)}${srcTag.deleted ? ' gone' : ''}`}
                            title={srcTag.text}
                          >
                            <span className="novel-src-dot" />
                            {srcTag.text}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="novel-card-head">
                      <span data-novel-shelf-title className="novel-card-title">
                        {b.title}
                      </span>
                    </span>
                    <span data-novel-shelf-meta className="novel-card-meta">
                      {meta.text}
                    </span>
                    {meta.pct === null ? null : <ProgressBar pct={meta.pct} label={b.title} />}
                  </button>
                  {/* 多选态：勾选标记占顶左（「正在听」徽标让位，见封面盒那一处）；单本 ✕ 退场
                          （同一职责不留第二个入口）。「本地」不在这里——它是出处身份，归封面底左槽位。 */}
                  {!selectMode ? null : (
                    <span className="novel-check" data-novel-pick={picked} aria-hidden="true">
                      {picked ? <Icon name="check" size={14} /> : null}
                    </span>
                  )}
                  {!selectMode ? (
                    <button
                      className="novel-card-x"
                      title={t('shelf.deleteBook')}
                      aria-label={t('shelf.deleteBookAria', { title: b.title })}
                      onClick={() => {
                        if (pendingDel !== null) return
                        setDelError(null)
                        setPendingDel({ books: [b], batch: false })
                      }}
                    >
                      <span className="novel-card-x-chip" aria-hidden="true">
                        <Icon name="remove" size={14} />
                      </span>
                    </button>
                  ) : null}
                </div>
              )
            })}
            {/* 网格末位常驻引导卡 = 导入本地书籍（搜索入口由行2搜索框承担）。
                    多选态里它也退场：正在挑要删的书时，末位摆一张「导入」卡是纯粹误触面。 */}
            {selectMode ? null : importCard}
          </div>
        )}
      </div>
    </div>
  )
}
