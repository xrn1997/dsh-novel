import { bodies, LOCAL_SOURCE_ID, paramOps } from '@dsh-novel/shared/wire.js'
import type { LocalImportResponse, ShelfBook, ShelfEntry, ShelfMetaPatch } from '@dsh-novel/shared/wire.js'
import { hasProgress } from '@dsh-novel/shared/reading-position.js'
import { plural, zhTranslate } from '../copy/index.js'
import type { CopyKey, Translate } from '../copy/index.js'
import type { RowActionDeps } from '../app/deps.js'

/**
 * 书架域的唯一模型文件：加架写口、删除确认文案、筛选与卡片派生。
 *
 * 三块以前是三个文件（`shelf-action` / `shelf-delete` / `shelf-view-model`），加起来不到 170 行、
 * 改一处要跨三个文件找引用；合并后同一业务域只有这一份读入口。仍是纯逻辑 + 一次写口，零 DOM。
 *
 * 加架动作的唯一实现：搜索页、书籍详情浮层、阅读器三处都必须走这一份
 * 「PUT `paramOps.shelfPut` + `bodies.shelfAdd`」；三份抄本一旦漂移，同一个架位就会
 * 长出两种 patch 语义。路径与 body 仍归 wire 单点，这里只把「成功/失败两种结局」收成一个
 * **不抛**的返回值：行内动作要的不是 rejection，而是「这一发到底落没落架」。
 *
 * `url` 就是架位身份（bookKey）：入参把它与书目元数据一起收，调用方不必在视图里另拼键；
 * 元数据字段集不在这份类型里重复列——`SHELF_META` 仍是唯一主人，这里的交集只声明「必须有
 * sourceId / title / 地址」这三格。失败带原始错误而不是文案：视图各有各的回执通道与措辞，
 * 把翻译提前到这里就等于给错误文案开第二个家。
 */

/** 一条命中落进书架的输入：架位身份（`url`）+ 书目元数据（字段集归 `SHELF_META`） */
export type ShelfSeatInput = ShelfMetaPatch & { sourceId: string; title: string; url: string }

/** 一发加架的结局：`ok:true` 给落下的架位；失败原样带回错误，绝不抛 */
export type ShelfAddOutcome = { ok: true; bookKey: string } | { ok: false; error: unknown }

export async function addShelfSeat(
  input: ShelfSeatInput,
  deps: Pick<RowActionDeps, 'apiSend'>,
): Promise<ShelfAddOutcome> {
  const { url, sourceId, ...meta } = input
  try {
    await deps.apiSend(paramOps.shelfPut.at(url), bodies.shelfAdd(sourceId, meta as ShelfMetaPatch & { title: string }))
    return { ok: true, bookKey: url }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * 删除确认文案（书架卡片 ✕ 流程与多选「删除所选」流程）。
 * 本地书删除的服务端真相：shelf DELETE 对 local: 前缀连带删 dataDir/local/ 下**这份导入的全部落盘物**
 * （TXT 是原文 + 元数据；EPUB 是原文 + 派生的文档/资源整棵目录）——导入时落盘的拷贝，插件不持有
 * 用户原始文件的路径，原始文件永远不动。文案必须把这个区分说清：不点名「副本 + 原始文件不受影响」，
 * 用户会误以为删除动了自己硬盘上的原件（或反过来以为副本还在）。
 */

/** 删除确认文案：confirm=确认行（含书名）；warn=本地书的副本连删说明（在线书为 null）。
 *  文案刻意不说「txt」：本地书现在有 TXT 与 EPUB 两种，落盘形态不同，用户要认的是
 *  「数据目录里的那份副本」这件事本身（服务端删的是整个 uuid 副本，两种格式一致）。 */
export function deleteBookCopy(
  title: string,
  isLocal: boolean,
  t: Translate = zhTranslate,
): { confirm: string; warn: string | null } {
  return {
    confirm: t('shelf.delete.title', { title }),
    warn: isLocal ? t('shelf.delete.local') : null,
  }
}

/** 批量删除确认文案：confirm 点名本数；warn 只在本批含本地书时出现——
 *  单本那份文案点名的是**这一本**，本批要如实报「其中 N 本为本地书」，否则用户以为只是在删在线书，
 *  而服务端连副本一起删（与单本同一条 invariant）。 */
export function deleteBooksCopy(
  books: ReadonlyArray<Pick<ShelfBook, 'title' | 'sourceId'>>,
  t: Translate = zhTranslate,
): { confirm: string; warn: string | null } {
  const locals = books.filter((b) => b.sourceId === LOCAL_SOURCE_ID).length
  return {
    confirm: plural(t, books.length, 'shelf.delete.batchTitle.one', 'shelf.delete.batchTitle.other', {
      n: books.length,
    }),
    warn:
      locals === 0
        ? null
        : plural(t, locals, 'shelf.delete.batchLocal.one', 'shelf.delete.batchLocal.other', { n: locals }),
  }
}

/** 书架视图派生（纯函数、不持 React 状态）：筛选与卡片元信息的唯一口径。pct 是书架卡片百分比的
 * **唯一算式**，与 `jobPct` / `searchPct` 三分家——分母语义不同（已读章数 / 任务条目 / 参搜源数），
 * 折叠成一个必有一面谎报。reading 判据单点 `hasProgress`；local 是正交维度；未读书 pct 归 null。 */
export type ShelfFilterKey = 'all' | 'reading' | 'unread' | 'local'

export const SHELF_FILTERS: Array<{ key: ShelfFilterKey; labelKey: CopyKey }> = [
  { key: 'all', labelKey: 'shelf.filter.all' },
  { key: 'reading', labelKey: 'shelf.filter.reading' },
  { key: 'unread', labelKey: 'shelf.filter.unread' },
  { key: 'local', labelKey: 'shelf.filter.local' },
]

/** 筛选：泛型保住入参的具体条目类型——「筛选后的书还要拿去渲染来源 chip」是常态用法。 */
export function filterShelfBooks<T extends ShelfBook>(books: readonly T[], key: ShelfFilterKey): T[] {
  if (key === 'all') return [...books]
  if (key === 'local') return books.filter((b) => b.sourceId === LOCAL_SOURCE_ID)
  return books.filter((b) => (key === 'reading' ? hasProgress(b.progress) : !hasProgress(b.progress)))
}

/** 卡片元信息：text = 卡片下的灰色一行；pct = 进度条百分比（null = 不渲染进度条）；chapterIndex 是 0 基，
 *  展示转 1 基。本地书只说「本地」、**不点名格式**：格式不是书目字段（`SHELF_META` 里没有），
 *  真实格式由服务端导入回执交代，卡片不猜。 */
export function shelfCardMeta(b: ShelfBook, t: Translate = zhTranslate): { text: string; pct: number | null } {
  const total = typeof b.totalChapters === 'number' ? b.totalChapters : 0
  const isLocal = b.sourceId === LOCAL_SOURCE_ID
  if (!hasProgress(b.progress)) {
    const text = isLocal
      ? t('shelf.local')
      : total > 0
        ? plural(t, total, 'shelf.card.unreadTotal.one', 'shelf.card.unreadTotal.other', { n: total })
        : t('shelf.card.unread')
    return { text, pct: null }
  }
  const pct =
    total > 0 ? Math.min(100, Math.round(((b.progress.chapterIndex + b.progress.offsetRatio) / total) * 100)) : null
  if (isLocal) return { text: pct === null ? t('shelf.local') : t('shelf.card.localPct', { pct }), pct }
  if (pct === null) {
    const chapter = b.progress.chapterIndex + 1
    return { text: plural(t, chapter, 'shelf.card.reading.one', 'shelf.card.reading.other', { n: chapter }), pct }
  }
  return {
    text: plural(t, total, 'shelf.card.progress.one', 'shelf.card.progress.other', {
      i: b.progress.chapterIndex + 1,
      total,
      pct,
      n: total,
    }),
    pct,
  }
}

/** 来源 chip 的展示口径：本地书 → null（归同槽位的「本地」）；源名可用 → 直出源名；
 *  服务端 join 不到 → 灰字「来源已删除」并给 `deleted` 供样式降调。 */
export function shelfSourceTag(b: ShelfEntry, t: Translate = zhTranslate): { text: string; deleted: boolean } | null {
  if (b.sourceId === LOCAL_SOURCE_ID) return null
  const name = b.sourceName
  return typeof name === 'string' && name !== ''
    ? { text: name, deleted: false }
    : { text: t('shelf.sourceDeleted'), deleted: true }
}

/** 导入回执的格式标签（**从服务端回执的 `format` 来**，不按书名/后缀猜）：它认的是服务端那次导入的元数据。 */
export function localImportLabel(b: LocalImportResponse, t: Translate = zhTranslate): string {
  const format = b.format === 'epub' ? 'EPUB' : 'TXT'
  return plural(t, b.chapterCount, 'shelf.importFormat.one', 'shelf.importFormat.other', { format, n: b.chapterCount })
}

/** 切走半场的一句补充：有导入说明时点名条数，用户回来点进这本书就能重看。 */
export function localImportNote(b: LocalImportResponse, t: Translate = zhTranslate): string {
  const n = b.warnings.length
  return n === 0 ? '' : plural(t, n, 'shelf.notice.importNote.one', 'shelf.notice.importNote.other', { n })
}
