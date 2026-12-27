import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { describeError } from '../../app/api.js'
import type { RowActionDeps } from '../../app/deps.js'
import { navigate } from '../../app/store.js'
import { coverTintClass, sourceTintClass } from '../../app/util.js'
import { plural, useCopy } from '../../copy/index.js'
import type { ShelfAddOutcome } from '../../shelf/shelf-model.js'
import { coverFallbackChar } from '../../ui/bits.js'
import { Icon } from '../../ui/icons.js'
import type { SearchLanding } from '../search-landing.js'
import { bookRowKey, shortAuthor } from '../search-view-model.js'
import type { BookView, RowRef } from '../search-view-model.js'

interface RowActions {
  deps: RowActionDeps
  landing: SearchLanding
}

/** 用两个并列按钮分别展开和批量加架，收起时不挂载逐源行。由读者展开后选定阅读来源。
 *  首字封面只取作品名，不向各家请求图片。摸鱼模式延续书架、书城的纯文字列表。 */
export function BookRow({ item, plain, deps, landing }: RowActions & { item: BookView; plain: boolean }): ReactNode {
  const t = useCopy()
  const { book, rows, keys, seats } = item
  const author = book.author && shortAuthor(book.author, t)
  const titleId = useId()
  const [open, setOpen] = useState(false)
  // 这一本的架位全集与「全落过了」的读数：钮的三态由后者决定（架位由轮级派生给）。
  const allLanded = seats.size > 0 && [...seats].every((id) => landing.landed.has(id))
  const adding = landing.adding.has(bookRowKey(book))
  /** 只发**有地址**且**这一轮还没落过架**的行：无 url 的不给动作，已落过的不重复写。选行、排队与
   *  在途读数住 `search-landing`，三笔回执账住 `search-view-model.addAllReceipt`；这里只接线与选通道。 */
  const addAll = (): void => {
    void (async () => {
      const receipt = await landing.addAll(bookRowKey(book), rows)
      // 零加成不许走成功通道：没发生的写入不报喜，没加成的交代由下面两条错误回执各说各的。
      if (receipt.newly.length > 0) {
        deps.pushOk(
          plural(t, receipt.newly.length, 'search.book.added.one', 'search.book.added.other', {
            n: receipt.newly.length,
            title: book.title,
          }),
        )
      }
      if (receipt.stillMissing > 0) {
        deps.pushError(
          plural(t, receipt.stillMissing, 'search.book.addFailed.one', 'search.book.addFailed.other', {
            n: receipt.stillMissing,
            total: seats.size,
          }),
        )
      }
      if (receipt.noAddress > 0) {
        deps.pushError(
          plural(t, receipt.noAddress, 'search.book.noAddress.one', 'search.book.noAddress.other', {
            n: receipt.noAddress,
          }),
        )
      }
    })()
  }
  return (
    <li className="novel-book-row" data-novel-book>
      <button className="novel-row-main novel-book-main" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {plain ? null : (
          <span className={`novel-cover-fallback ${coverTintClass(book.title)}`} aria-hidden="true">
            <span className="novel-cover-char">{coverFallbackChar(book.title)}</span>
          </span>
        )}
        <span className="novel-book-info">
          <strong id={titleId} title={book.title}>
            {book.title}
          </strong>
          <span className="novel-book-meta">
            <span className="novel-book-author" title={book.author ?? undefined}>
              {author || t('search.book.unknownAuthor')}
            </span>
            <span className="novel-book-sources">
              {plural(t, book.sourceCount, 'search.book.sources.one', 'search.book.sources.other', {
                n: book.sourceCount,
              })}
            </span>
          </span>
          {/* 一家可能有多条命中。展开数按行计，和作者旁的去重家数分开。 */}
          <span className="novel-book-tail">
            {open
              ? plural(t, rows.length, 'search.book.collapse.one', 'search.book.collapse.other', { n: rows.length })
              : plural(t, rows.length, 'search.book.expand.one', 'search.book.expand.other', { n: rows.length })}
            <Icon name="down" className="novel-book-chev" />
          </span>
        </span>
      </button>
      <button className="novel-btn sm" aria-describedby={titleId} disabled={adding || allLanded} onClick={addAll}>
        <Icon name={allLanded ? 'check' : 'shelf'} size={14} />
        {adding ? t('search.book.adding') : allLanded ? t('search.book.allAdded') : t('search.book.addAll')}
      </button>
      {open ? (
        <div className="novel-list">
          {rows.map((row, i) => (
            <HitRow
              key={keys[i]}
              row={row}
              sameAsHeading={row.hit.title === book.title && row.hit.author === author}
              deps={deps}
              landing={landing}
            />
          ))}
        </div>
      ) : null}
    </li>
  )
}

/** 展开作品后优先比较来源和最新章。页尾「按源看」已有来源组头，直接显示书名。
 *  点来源或书名加架后阅读，旁边的加架按钮只加架。没有地址的命中保留信息，不给动作。 */
export function HitRow({
  row,
  sameAsHeading,
  deps,
  landing,
}: RowActions & { row: RowRef; sameAsHeading?: boolean }): ReactNode {
  const t = useCopy()
  const { sourceId, sourceName, hit } = row
  const sourceLabelId = useId()
  const describedBy = sourceName ? sourceLabelId : undefined
  // 有最新章时省去与行头完全相同的书目。不同写法和行头被缩写的作者名单仍按源展示。
  const showMeta = !sameAsHeading || !sourceName || !hit.lastChapterName
  const content = (
    <>
      <span className="novel-hit-info">
        {sourceName && (
          <span className={`novel-hit-source ${sourceTintClass(sourceId)}`} id={sourceLabelId} title={sourceName}>
            <span className="novel-src-dot" aria-hidden="true" />
            {sourceName}
          </span>
        )}
        {showMeta && (
          <span className="novel-hit-meta">
            <span className="novel-hit-title" title={hit.title}>
              {hit.title}
            </span>
            <span className="novel-hit-sub" title={hit.author ?? undefined}>
              {hit.author}
            </span>
          </span>
        )}
      </span>
      {hit.lastChapterName && (
        <span className="novel-hit-chapter" title={hit.lastChapterName}>
          {t('search.hit.latest', { chapter: hit.lastChapterName })}
        </span>
      )}
    </>
  )
  if (hit.url === null) {
    return (
      <div className="novel-row novel-row-dead">
        <div className="novel-row-main">{content}</div>
        <span className="novel-muted">{t('search.hit.noAddress')}</span>
      </div>
    )
  }
  const landed = landing.isLanded(hit)
  const url = hit.url
  /** 单行加架：落架记账归 `landing`，失败上报留在行上；两种结局都交回调用方。失败不静默。 */
  const add = async (): Promise<ShelfAddOutcome> => {
    const outcome = await landing.add(row)
    if (!outcome.ok) deps.pushError(t('search.shelf.addFailed', { detail: describeError(outcome.error, t) }))
    return outcome
  }
  /** 点行直接阅读：先加架（进度保存依赖书架条目）再进阅读器。导航是两种结局的收尾——
   *  `add` 不抛，它的记账/上报回调可能抛；不接住，导航就被一条回调挡在门外。 */
  const read = (): void => {
    const stillCurrent = landing.beginRead()
    const goRead = (): void => {
      if (!stillCurrent()) return
      navigate({ name: 'reader', sourceId, bookKey: url, title: hit.title })
    }
    void add().then(goRead, goRead)
  }
  return (
    <div className="novel-row">
      <button
        className="novel-row-main"
        onClick={read}
        aria-label={t('search.hit.read', { title: hit.title })}
        aria-describedby={describedBy}
      >
        {content}
        <span className="novel-hit-read">
          <Icon name="book" />
          {t('search.hit.open')}
        </span>
      </button>
      <button
        className="novel-btn sm"
        aria-describedby={describedBy}
        disabled={landed}
        onClick={() => {
          void add().catch(() => undefined)
        }}
      >
        {landed ? t('search.shelf.added') : t('search.shelf.add')}
      </button>
    </div>
  )
}
