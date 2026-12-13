import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { bodies, LOCAL_SOURCE_ID, paramOps, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { plural, useCopy } from '../../copy/index.js'
import { prodShelfDeps } from '../../app/deps.js'
import type { ShelfDeps } from '../../app/deps.js'
import {
  loadPanelShelf,
  panelShelf,
  removePanelShelfBooks,
  setPanelShelfFilter,
  setPanelShelfKeyword,
} from '../panel-shelf.js'
import { navigate, useStore, useStoreValue } from '../../app/store.js'
import { ttsPlayer } from '../../tts/player.js'
import type { LocalImportResponse, ShelfEntry } from '@dsh-novel/shared/wire.js'
import { coverFallbackChar, EmptyState, ProgressBar, SearchIcon, WarningList } from '../../ui/bits.js'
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

/** 书架 tab 内容（与书城/书源管理并列）：行1 内容标题 + 灰字计数；行2 搜索框单独一行且整簇居中；
 * 行3 筛选簇（有书才渲染）；网格末位常驻「导入本地书籍」引导卡（空书架以 .novel-grid.solo 兜底）。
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
  // 书架读取面、筛选/关键字与落架账都住面板期投影（`panel-shelf`）：切 tab 再回来不被卸载洗掉。
  const { books, error: loadError, keyword, filter } = useStore(panelShelf)
  /** 「正在听」只投影播放层的一格原语：整店订阅会让每段推进（段号、当前句）都把整张网格重渲染。 */
  const playingBookKey = useStoreValue(ttsPlayer, (s) => (s.playing ? s.bookKey : null))
  const [imgFailed, setImgFailed] = useState<Record<string, boolean>>({})
  // 本地书导入（TXT / EPUB 按内容分流，服务端说了算）：隐藏 file input + 上传后直进阅读器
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
  const cancelDel = (): void => {
    setPendingDel(null)
    setDelError(null)
    setDelBusy(false)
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
    void (
      batch
        ? deps.apiSend(ROUTES.shelfBatchDelete, bodies.keys([...targetKeys]))
        : deps.apiSend(paramOps.shelfDelete.at(only.bookKey))
    ).then(
      () => {
        removePanelShelfBooks(targetKeys)
        setSelected((prev) => prev.filter((k) => !targetKeys.has(k)))
        if (batch) setSelectMode(false) // 批量成功即收工（这一批现场已消费完）
        cancelDel()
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
      // 读面成功才清封面失败表：一次瞬时失败不许在面板存活期内永久降级；`failed` / `stale` 不清——判据取这一发落点。
      if (outcome === 'ok') setImgFailed({})
    })
  }
  useEffect(() => {
    loadShelf()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const search = (): void => {
    if (keyword.trim() !== '') navigate({ name: 'search', keyword: keyword.trim() })
  }
  /** 当前筛选下的可见条目（网格、全选、计数共用同一份派生） */
  const shown = books === null ? [] : filterShelfBooks(books, filter)
  /** 「全选」= 当前筛选可见的书（筛选在多选态定格，故这条口径有唯一答案） */
  const selectAllVisible = (): void => setSelected(shown.map((b) => b.bookKey))
  /** 「删除所选」→ 开模态：**点击时刻快照**选中项（模态在场期间书架怎么变都不改这批目标） */
  const openBatchConfirm = (): void => {
    const targets = (books ?? []).filter((b) => selected.includes(b.bookKey))
    if (targets.length === 0) return
    setDelError(null)
    setPendingDel({ books: targets, batch: true })
  }
  const importCard = (
    <button
      className="novel-card novel-card-ghost"
      aria-label={t('shelf.import')}
      onClick={() => fileRef.current?.click()}
    >
      <span className="novel-ghost-cover">＋</span>
      <span className="novel-card-title">{t('shelf.import')}</span>
      <span className="novel-card-meta">{t('shelf.importHint')}</span>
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
    <div data-novel-view="shelf" className="novel-view">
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
                <SearchIcon />
                <input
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
            <div data-novel-selbar className="novel-selbar">
              <strong>
                {plural(t, selected.length, 'shelf.selected.one', 'shelf.selected.other', { n: selected.length })}
              </strong>
              <button className="novel-btn sm" onClick={selectAllVisible}>
                {t('shelf.selectAll')}
              </button>
              <button className="novel-btn sm" onClick={() => setSelected([])}>
                {t('shelf.clearSelection')}
              </button>
              <button className="novel-btn sm danger" disabled={selected.length === 0} onClick={openBatchConfirm}>
                {t('shelf.deleteSelected')}
              </button>
              <span className="novel-grow" />
              <button className="novel-btn sm" onClick={exitSelect}>
                {t('shelf.exitSelect')}
              </button>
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
              <button className="novel-btn sm" onClick={() => setSelectMode(true)}>
                {t('shelf.select')}
              </button>
              <span className="novel-shelf-sort">{t('shelf.sortNote')}</span>
            </div>
          )}
          {/* 隐藏 file input（布局零参与）：触发方只有引导卡。accept 收 TXT 与 EPUB——分流按**内容**。 */}
          <input
            ref={fileRef}
            type="file"
            accept=".txt,.epub"
            className="novel-file-hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f === undefined) return
              setImportError(null)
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
                  // 导入失败的具体原因由服务端给（固定版式 / 加密条目 / 读不成 EPUB / 超限），原样透出；
                  // 换成「导入失败」一句泛话，用户与我们都无从下手。非 ZIP 字节照 TXT 解码链导入。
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
        {importError === null ? null : <div className="novel-err novel-note-sm">{importError}</div>}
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
        {/* 删除确认模态：遮罩 + 居中对话框 + 危险色确认钮；Esc/点遮罩取消，失败留在框内重试。 */}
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
              const picked = selected.includes(b.bookKey)
              return (
                <div key={b.bookKey} className={`novel-cell${selectMode ? ' sel' : ''}${picked ? ' on' : ''}`}>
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
                    <span className="novel-cover-box">
                      {/* 封面只有**这一条** img 分支（在线书与本地书共用）：本地 EPUB 的封面就是
                              服务端落盘的封面资源 URL（SHELF_META 的 coverUrl），能显示就显示；
                              本地书没有封面（或图挂了）才落「本地」占位——不发明第二条封面路。 */}
                      {b.coverUrl !== undefined && !failed ? (
                        <img
                          className="novel-cover"
                          src={b.coverUrl}
                          alt=""
                          loading="lazy"
                          onError={() => setImgFailed((m) => ({ ...m, [b.bookKey]: true }))}
                        />
                      ) : isLocal ? (
                        <span className="novel-cover-fallback sm">{t('shelf.local')}</span>
                      ) : (
                        <span className={`novel-cover-fallback ${coverTintClass(b.title)}`}>
                          {coverFallbackChar(b.title)}
                        </span>
                      )}
                      {/* 封面顶左 = 「正在听」徽标（出流角标，不吃任何一行文字的宽度；待在书名行
                              里会把长书名挤成省略号——读数与判据见
                              tests/browser/shelf-nowplaying-layout.test.tsx）。多选态顶左归勾选标记，
                              徽标让位（与「勾选占左上」的既有角落政策同一条判据；在听哪一本仍由迷你条说）。 */}
                      {nowPlaying && !selectMode ? (
                        <span className="novel-card-now">{t('tts.shelf.nowPlaying')}</span>
                      ) : null}
                      {/* 封面底左 = 出处身份，**同一个槽位只住一条**：在线书是来源 chip（色点按
                              sourceId 派生四档 + 源名，超长省略、title 给全名），本地书是「本地」——
                              shelfSourceTag 对本地书返回 null（判据与 isLocal 同一条），两者互斥，
                              这一层永远只装一条，不会互相挤。多选态不动这一角。 */}
                      <span className="novel-cover-foot">
                        {srcTag === null ? (
                          <span className="novel-local-tag">{t('shelf.local')}</span>
                        ) : (
                          <span className={`novel-src-tag${srcTag.deleted ? ' gone' : ''}`} title={srcTag.text}>
                            <span className={`novel-src-dot ${sourceTintClass(b.sourceId)}`} />
                            {srcTag.text}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="novel-card-head">
                      <span className="novel-card-title">{b.title}</span>
                    </span>
                    <span className="novel-card-meta">{meta.text}</span>
                    {meta.pct === null ? null : <ProgressBar pct={meta.pct} />}
                  </button>
                  {/* 多选态：勾选标记占顶左（「正在听」徽标让位，见封面盒那一处）；单本 ✕ 退场
                          （同一职责不留第二个入口）。「本地」不在这里——它是出处身份，归封面底左槽位。 */}
                  {!selectMode ? null : (
                    <span className="novel-check" aria-hidden="true">
                      {picked ? '✓' : ''}
                    </span>
                  )}
                  {!selectMode ? (
                    <button
                      className="novel-btn sm novel-card-x"
                      title={t('shelf.deleteBook')}
                      aria-label={t('shelf.deleteBookAria', { title: b.title })}
                      onClick={() => {
                        setDelError(null)
                        setPendingDel({ books: [b], batch: false })
                      }}
                    >
                      ✕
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
