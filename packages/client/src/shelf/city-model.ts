import { useCallback, useRef } from 'react'
import type { ExploreBook, ExploreSources } from '@dsh-novel/shared/wire.js'
import { cityStore, useStore } from '../app/store.js'
import { plural, zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'

/**
 * 书城域的唯一模型文件：进入判据、选中态写口、分类页纯派生。
 *
 * 三块以前是三个文件（`city-entry` / `city-selection` / `city-view-model`），同一轮「进哪个源、
 * 逛哪个分类、页面说什么」要跨三个文件读；合并后仍保持纯判据 + 一次写口 + 纯派生的分层。
 *
 * 进入判据是**纯函数**：从「可选源 / 记住的源与分类 / 恢复读是否已定 / 自动那条路是否走过 /
 * 服务端此刻那一轮」算出唯一动作。视图只负责把判据落成 state 与提交。「进入即加载」的先后关系
 * 必须由一张纯判据表回答；分散在视图 ref 与 effect 三处，先后只能靠竞态用例钉。`submitted`
 * **不在入参里**（它是 `useExploreJob` 内部的让位闸，两件事）。
 */

/** 上次逛的源与分类（`cityStore` 的形状）；`null` = 还没选过，由回落算式落第一项 */
export interface RememberedSelection {
  sourceId: string | null
  kind: string | null
}

/** 落位的源+分类对：唯一写口是 `useCitySelection().select`（只写 `cityStore`；本挂载投影是它的读面） */
export interface CitySelection {
  sourceId: string
  kind: string
}

/**
 * 源/分类回落算式：记住的源还在清单里就用它，否则第一项；记住的分类被这个源声明就用它，否则这个源的
 * 第一个分类。**被选中的源声明零分类时返回 null**——不跳过它去借别的源的分类（那是造事实）。
 * 产出的是「该落到哪一对」，与读 store 的 `rememberedCitySelection` 不是一回事。
 */
export function resolveCitySelection(
  sources: ExploreSources['sources'] | null,
  remembered: RememberedSelection,
): CitySelection | null {
  if (sources === null) return null
  const [first] = sources
  if (first === undefined) return null // 清单为空：没有可落的源，回落也无对象可指
  const source = sources.find((s) => s.id === remembered.sourceId) ?? first
  const [firstKind] = source.kinds
  if (firstKind === undefined) return null // 零分类：口径见本函数头注（不借别的源的分类）
  const kind = remembered.kind !== null && source.kinds.includes(remembered.kind) ? remembered.kind : firstKind
  return { sourceId: source.id, kind }
}

/** 判据的输入：视图现场的两枚闸（`restored` / `asked`）与两枚事实。`asked` 由**任一入口**置位，
 *  管的是「自动那条路最多动作一次」。`round` 只要身份那两格——呈现判据与本模块无关。 */
export interface CityEntryInput {
  sources: ExploreSources['sources'] | null
  remembered: RememberedSelection
  restored: boolean
  asked: boolean
  round: { sourceId: string; kind: string } | null
}

/** 判据的输出：`wait` / `none` 都不动现场；`select` 落选中的源+分类，动作只决定要不要提交 */
export type CityEntryDecision =
  | { type: 'wait' }
  | { type: 'none' }
  | { type: 'select'; sourceId: string; kind: string; action: 'submit' | 'follow' }

/**
 * 自动那条路的一步决策：① 源清单未到 → `wait`（此刻说「没有」是编的）；② 没有可落的源+分类 → `none`；
 * ③ 恢复读未定 → `none`（抢跑会杀掉服务端正持有的那一轮，书单空闪一帧）；④ `asked` → `none`。
 * 其余给出选中的源+分类：服务端那一轮正是这一对 → `follow`（回来看它跑完，重提会杀掉它），否则 `submit`。
 */
export function decideCityEntry(input: CityEntryInput): CityEntryDecision {
  if (input.sources === null) return { type: 'wait' }
  const selection = resolveCitySelection(input.sources, input.remembered)
  if (selection === null || !input.restored || input.asked) return { type: 'none' }
  const follows =
    input.round !== null && input.round.sourceId === selection.sourceId && input.round.kind === selection.kind
  return { type: 'select', ...selection, action: follows ? 'follow' : 'submit' }
}

/** 选中态的唯一写口：`select` 只写 `cityStore`（跨卸载现场）；本挂载的 `selection` 就是它的投影，
 *  不再另持一份 React state——否则外部写 store 不会驱动渲染，两份副本还会靠视图 effect 互相回填。
 *  `null` = 记住的源与分类不俱在（还没选过，或只落了一半）。
 *  `isAsked` 是本挂载的 one-shot（自动进入那条路最多动作一次），卸载即重置，与 `explore-job` 内部的
 *  `submitted`（提交回包已到）不是同一条语义。
 *  one-shot 用 ref 而不是 state：StrictMode 的同实例二次 effect 必须在 state 落地前就看见它。 */
export function useCitySelection(): {
  selection: CitySelection | null
  select: (next: CitySelection, opts?: { asked?: true }) => void
  isAsked: () => boolean
} {
  const remembered = useStore(cityStore)
  const selection =
    remembered.sourceId !== null && remembered.kind !== null
      ? { sourceId: remembered.sourceId, kind: remembered.kind }
      : null
  const asked = useRef(false)
  const select = useCallback((next: CitySelection, opts?: { asked?: true }): void => {
    cityStore.set(next)
    if (opts?.asked === true) asked.current = true
  }, [])
  const isAsked = useCallback((): boolean => asked.current, [])
  return { selection, select, isAsked }
}

/** 只读跨卸载现场：进入判据需要它，写口仍只有 `select`。 */
export function rememberedCitySelection(): RememberedSelection {
  return cityStore.get()
}

/** 卡片元信息：`作者 · 分类 · 字数`，**缺的整段不出现**（写「暂无」就是拿假信息占位）。 */
export function cityMeta(book: Pick<ExploreBook, 'author' | 'kind' | 'wordCount'>): string {
  return [book.author ?? '', book.kind ?? '', book.wordCount ?? ''].filter((s) => s !== '').join(' · ')
}

/** 源行右端那句类数：读数是**这个源自己声明的分类入口数**，不是热度、不是跨源计数。源行只写名字，
 *  **分组不进这一行**（`ADR-0028` 已裁分组撑不起一级浏览轴）；当前源的分组由右区头行说一次。 */
export function kindCountLabel(kindCount: number, t: Translate = zhTranslate): string {
  return plural(t, kindCount, 'city.kinds.one', 'city.kinds.other', { n: kindCount })
}

/** 跨源那一次搜索的关键词，**唯一主人**：有作者就带上（重名书大量存在）；作者缺席只给书名，不凑。 */
export function sheetKeyword(book: Pick<ExploreBook, 'name' | 'author'>): string {
  return book.author === null || book.author === '' ? book.name : `${book.name} ${book.author}`
}

/** 尾行读数：单源只有「翻到第几页、手上几本」两件事可说；这个数就是快照给的 `books.length`，不是本地加的。 */
export function pageReadout(page: number, count: number, t: Translate = zhTranslate): string {
  return page <= 1
    ? plural(t, count, 'city.page.first.one', 'city.page.first.other', { n: count })
    : plural(t, count, 'city.page.more.one', 'city.page.more.other', { n: count, page })
}

/** 空态分支的唯一判据：**可选源数**为 0 = 库里没有源提供分类浏览（与「这一类零结果」是两件事）。
 *  入参是「声明了分类入口的源数」——两态语义一致（没货 vs 没路）。 */
export function cityEmptyState(sourceCount: number): 'no-sources' | 'has-sources' {
  return sourceCount === 0 ? 'no-sources' : 'has-sources'
}

/** 轮次判据只读的字段（`ExploreRound` 的结构子集）。**刻意写成子集**：身份读数在本层没有对象，
 *  收全类型等于把没人读的东西算进契约面；留下这几个，单测递一个最小对象就能钉住整条判据。 */
export interface RoundShape {
  books: readonly ExploreBook[]
  running: boolean
  cancelled: boolean
  page: number
  hasMore: boolean
}

/**
 * 书单区的空态：**按轮次的形状说话，不按「数组空不空」说话**。零本有四种来路，只有一种能说成
 * 「这一类没有货」：① 还在跑；② 被停止（停止不是完成）；③ 这一页没回来；④ 干净跑完无错误。
 * 返回 null = 不占位（三种未定态既不铺网格也不说话——沉默比假结论诚实）。
 * 单源下没有「一轮里 0 个源」那一档。
 */
export function bookListEmpty(
  round: RoundShape,
  error: string | null,
  t: Translate = zhTranslate,
): { title: string; hint: string } | null {
  if (round.running || round.cancelled || round.books.length > 0 || error !== null) return null
  return { title: t('city.empty.title'), hint: t('city.empty.hint') }
}

/** 轮次读数（只说这一轮跑到哪儿了）。三条先后各说各的：① 被停止优先——「已停止」不许长得像到了底；
 *  ② 还在跑而一页未回——说「正在启动」；③ 其余归本数读数。**它不再收 `error`**：抓失败那句由界面横幅
 *  说（唯一落点 `CityView`），尾行重复就是同一事实两个家。 */
export function roundReadout(round: RoundShape, t: Translate = zhTranslate): string {
  if (round.cancelled) return t('city.stopped')
  if (round.running && round.books.length === 0) return t('city.starting')
  return pageReadout(round.page, round.books.length, t)
}
