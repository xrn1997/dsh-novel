import { ROUTES, bodies, paramOps } from '@dsh-novel/shared/wire.js'
import type { ListenState, ShelfBook, ShelfEntry } from '@dsh-novel/shared/wire.js'
import type { RowActionDeps } from '../app/deps.js'
import type { ShelfFilterKey } from './shelf-model.js'
import { createStore } from '../app/store.js'
import { forgetBookLayout } from '../reader/reading-layout.js'

/**
 * 面板期书架投影：书架读取面、落架账与筛选/关键字在**面板存活期**共用一份（`ADR-0046`）。
 * 若三个读者各取一份、各丢一份，切去阅读器再回来，行上又写「＋ 加书架」，而书其实已在架上。
 * 真相仍在服务端：`load` 每次挂载重取；本模块不预读、不缓存正文/目录，面板卸载即丢。
 */
export interface PanelShelfState {
  /** `null` = 还没取过（骨架）；失败时是 `[]` + `error`，不拿空架冒充加载中 */
  books: ShelfEntry[] | null
  error: string | null
  filter: ShelfFilterKey
  keyword: string
  /** 已落架的架位（bookKey 即命中地址）；服务端列表是基线，写成功后再并进来 */
  landed: ReadonlySet<string>
}

const initial = (): PanelShelfState => ({
  books: null,
  error: null,
  filter: 'all',
  keyword: '',
  landed: new Set(),
})

export const panelShelf = createStore<PanelShelfState>(initial())

export interface PanelShelfDeps {
  /** 只读书架列表这一条：具体形状收窄，调用方不必为泛型 T 作证 */
  apiGet: (path: string) => Promise<ShelfEntry[]>
  /** 把读面异常翻成当前语言的展示句；翻译归调用方（copy 不在本模块） */
  describeError: (error: unknown) => string
}

type ShelfPatch = Partial<ShelfBook>
type ShelfSender = RowActionDeps['apiSend']
type ShelfWrite = { bookKey: string; field: 'add' | 'progress' | 'listen' | 'totalChapters' }
type ShelfRemoval = { field: 'remove'; keys: Set<string>; readded: Map<string, number> }
const pendingWrites = new Set<ShelfWrite | ShelfRemoval>()
/** 只在面板卸载时换代。加删导致的读面作废允许重读，旧面板的读者无权重读。 */
let panelEpoch = 0
let inflight: { result: Promise<PanelShelfRead>; writes: Map<string, ShelfPatch>; confirmed: Set<string> } | null = null

/** 一发读取的落点。`ok` = 胜出代际且读面成功；`failed` = 胜出但读面失败；`stale` = 被代际作废。
 *  调用方要区分「读面成功」与「这一发还算数吗」——只读 `panelShelf.get()` 会拿到别人的成功。 */
export type PanelShelfRead = 'ok' | 'failed' | 'stale'

/** 取一次书架（并发调用并到同一发）。新快照替换旧账，只合并读取期间确认的入架，
 *  让其他窗口或工具的删除也能反映在搜索结果中。失败保留上次的落架账。 */
export function loadPanelShelf(deps: PanelShelfDeps): Promise<PanelShelfRead> {
  if (inflight !== null) return inflight.result
  // 只在这次读取期间保留已确认的字段。下一次 GET 重新以服务端为准。
  const writes = new Map<string, ShelfPatch>()
  const confirmed = new Set<string>()
  const result = deps
    .apiGet(ROUTES.shelf.path)
    .then(
      (list): PanelShelfRead => {
        if (inflight?.writes !== writes) return 'stale'
        const landed = new Set(confirmed)
        const books = list.map((book) => {
          landed.add(book.bookKey)
          const patch = writes.get(book.bookKey)
          return patch ? { ...book, ...patch } : book
        })
        panelShelf.set({ books, error: null, landed })
        return 'ok'
      },
      (e: unknown): PanelShelfRead => {
        if (inflight?.writes !== writes) return 'stale'
        // 失败不伪装成空架：books 置空 + error，视图据此显示不可用而不是「书架空空」
        panelShelf.set({ books: [], error: deps.describeError(e) })
        return 'failed'
      },
    )
    .finally(() => {
      // 旧代的 finally 不许清掉新一代的在途句柄
      if (inflight?.writes === writes) inflight = null
    })
  inflight = { result, writes, confirmed }
  return result
}

/** 书架还没取过、上次失败，或指定书不在列表里才取。不传 `bookKey` 时只问「这一面板读过书架吗」。
 *  **在途那一发必须先等**：阅读器要从同一份列表恢复进度，直接答缓存会读到旧位置。 */
export async function ensurePanelShelf(deps: PanelShelfDeps, bookKey?: string): Promise<void> {
  const epoch = panelEpoch
  if (inflight !== null) await inflight.result
  if (epoch !== panelEpoch) return
  const { books, error } = panelShelf.get()
  const covered =
    books !== null && error === null && (bookKey === undefined || books.some((b) => b.bookKey === bookKey))
  if (covered) return
  // 首次发起的 GET 也可能被并发加删作废。只在本面板内重读，不把旧快照当成在架判据。
  while (epoch === panelEpoch) {
    if ((await loadPanelShelf(deps)) !== 'stale') return
  }
}

/** 阅读器视角的在架读数：读面失败照实 reject（问不到 ≠ 不在架）；投影在读面期间被重置同样 reject。
 *  视图不再自己重述这条不变量。 */
export async function readPanelShelf(deps: PanelShelfDeps, bookKey: string): Promise<ShelfEntry[]> {
  const epoch = panelEpoch
  await ensurePanelShelf(deps, bookKey)
  const { books, error } = panelShelf.get()
  // 内部错误文案不上屏（阅读器只把它当「问不到」）；中文可见文案归 client/copy。
  if (epoch !== panelEpoch || books === null) throw new Error('panel shelf projection unavailable')
  if (error !== null) throw new Error(error)
  return books
}

export function setPanelShelfFilter(filter: ShelfFilterKey): void {
  panelShelf.set({ filter })
}

export function setPanelShelfKeyword(keyword: string): void {
  panelShelf.set({ keyword })
}

/** 写口只采纳本次动词确认的字段。整条回执可能早于别的写，而且没有列表独有的 sourceName。 */
export const shelfWrites = {
  remove: removePanelShelfBooks,
  add: (send: ShelfSender, bookKey: string, ...args: Parameters<typeof bodies.shelfAdd>) =>
    put(send, bookKey, 'add', bodies.shelfAdd(...args)),
  progress: (send: ShelfSender, bookKey: string, chapterIndex: number, offsetRatio: number) =>
    put(send, bookKey, 'progress', bodies.shelfProgress(chapterIndex, offsetRatio)),
  listen: (send: ShelfSender, bookKey: string, listen: ListenState) =>
    put(send, bookKey, 'listen', bodies.shelfListen(listen)),
  totalChapters: (send: ShelfSender, bookKey: string, totalChapters: number) =>
    put(send, bookKey, 'totalChapters', bodies.shelfPatch({ totalChapters })),
}

async function put(
  send: ShelfSender,
  bookKey: string,
  field: ShelfWrite['field'],
  body: Record<string, unknown>,
): Promise<void> {
  const write = { bookKey, field }
  pendingWrites.add(write)
  try {
    const book = await send<ShelfBook>(paramOps.shelfPut.at(bookKey), body)
    if (!pendingWrites.has(write)) return
    // 同一字段后发先成时作废更早的回包。失败不作废任何一笔。
    for (const other of pendingWrites) {
      if (other === write) break
      if (other.field === 'remove') {
        // 批量删除里只有后来重加的这本要保留。
        if (field === 'add' && other.keys.has(bookKey)) other.readded.set(bookKey, book.addedAt)
      } else if (other.bookKey === bookKey && other.field === field) pendingWrites.delete(other)
    }
    if (field === 'add') {
      markPanelShelfLanded([bookKey])
      // 重复入架只更新本次提交的元数据，字段筛选已由 bodies.shelfAdd 完成。
      const patch = Object.fromEntries(Object.entries(book).filter(([key]) => Object.hasOwn(body, key)))
      applyPatch(bookKey, patch)
    } else if (book[field] !== undefined) {
      applyPatch(bookKey, { [field]: book[field] })
    }
  } finally {
    pendingWrites.delete(write)
  }
}

function applyPatch(bookKey: string, patch: ShelfPatch): void {
  const writes = inflight?.writes
  writes?.set(bookKey, { ...writes.get(bookKey), ...patch })
  const { books } = panelShelf.get()
  if (books === null) return
  const index = books.findIndex((b) => b.bookKey === bookKey)
  const book = books[index]
  if (book === undefined) return
  const next = [...books]
  next[index] = { ...book, ...patch }
  panelShelf.set({ books: next })
}

/** 落架成功：记进面板期账本（按地址去重），并作废起始更早的在途读面。只有真新增那一发才抬代际。 */
export function markPanelShelfLanded(urls: Iterable<string>): void {
  const current = panelShelf.get().landed
  const next = new Set(current)
  let changed = false
  for (const url of urls) {
    inflight?.confirmed.add(url)
    if (!next.has(url)) {
      next.add(url)
      changed = true
    }
  }
  if (!changed) return
  inflight = null
  panelShelf.set({ landed: next })
}

/** 单删传书键，多选传集合（即使只选一本也走批量）。切标签仍对账，重开面板后不再动新读面。 */
async function removePanelShelfBooks(send: ShelfSender, target: string | ReadonlySet<string>): Promise<void> {
  const keys = new Set(typeof target === 'string' ? [target] : target)
  if (keys.size === 0) return
  const removal: ShelfRemoval = { field: 'remove', keys, readded: new Map() }
  pendingWrites.add(removal)
  try {
    if (typeof target === 'string') await send(paramOps.shelfDelete.at(target))
    else await send(ROUTES.shelfBatchDelete, bodies.keys([...keys]))
    for (const key of keys) if (key.startsWith('local:')) forgetBookLayout(key)
    if (!pendingWrites.has(removal)) return
    // 删除只作废它之前发出的写入。后发的入架可能还在途中。
    for (const write of pendingWrites) {
      if (write === removal) break
      if (write.field !== 'remove' && keys.has(write.bookKey)) pendingWrites.delete(write)
    }
    inflight = null
    const { books, landed } = panelShelf.get()
    // 同地址重加仍在架。只有列表也已读到新架位时才保留整行，旧架位的进度不能继承。
    const nextBooks = books?.filter((b) => !keys.has(b.bookKey) || removal.readded.get(b.bookKey) === b.addedAt) ?? null
    const nextLanded = new Set([...landed].filter((k) => !keys.has(k) || removal.readded.has(k)))
    panelShelf.set({ books: nextBooks, landed: nextLanded })
  } finally {
    pendingWrites.delete(removal)
  }
}

/** 测试与面板卸载重置：回到「还没取过」的初始面；在途响应按代际丢弃。 */
export function resetPanelShelf(): void {
  panelEpoch += 1
  inflight = null
  pendingWrites.clear()
  panelShelf.set(initial())
}
