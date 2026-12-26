import type { SelectOption } from '@deepseek-ai/dsh-client-commands/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import type { MoyuPopupController } from './host.js'

/**
 * 摸鱼输入卡里宿主命令弹窗的**显示面**：哪些行留下、按什么序、当前高亮哪一行、选中落到哪一行。
 *
 * 为什么本仓自己管（`ADR-0165`）：宿主 `PopupSelectController` 的 `highlight` / `select` 都拿
 * `filterOptions(options, search)[index]` 取行，而那份行序是宿主内部的（多词 AND、词首模糊、
 * 组内按分重排）。本仓渲染自己的行，若把本地行号直接交给宿主，搜索态下高亮与命中会错位。
 * 这里让宿主 `search` 恒留空——此时它的行序就是原始分组序（组按首次出现、组内保序，与本地
 * `groupedBase` 同规则；0.1.7 的选项没有 `group`，原序即分组序）——本地筛选 / 排序后只回传
 * 该行在这一序里的下标（`PopupRow.baseIndex`）。
 * 选项加载、动作执行、风险确认、`submitting` 与错误仍全归宿主。
 */

/** 显示行：`baseIndex` 是这一行在「宿主空搜索行序」里的下标，`select` / `highlight` 只认它。 */
export interface PopupRow {
  readonly option: SelectOption
  readonly baseIndex: number
}

/** 行分数：前缀 < label 子串 < detail 子串 < label 模糊子序列；同分按原始序（稳定）。 */
const RANK_PREFIX = 0
const RANK_LABEL = 1
const RANK_DETAIL = 2
const RANK_FUZZY = 3

function fuzzyLabel(label: string, query: string): boolean {
  let index = 0
  for (const char of label) {
    if (char !== query[index]) continue
    index += 1
    if (index === query.length) return true
  }
  return false
}

function termRank(option: SelectOption, term: string): number | null {
  const label = option.label.toLowerCase()
  if (label.startsWith(term)) return RANK_PREFIX
  if (label.includes(term)) return RANK_LABEL
  if (option.detail?.toLowerCase().includes(term) === true) return RANK_DETAIL
  if (fuzzyLabel(label, term)) return RANK_FUZZY
  return null
}

/** 组序与宿主空搜索一致（`groupOptions` 同规则）：组按首次出现、组内保序；`baseIndex` 是分组后的扁平下标。 */
function groupedBase(options: readonly SelectOption[]): readonly (readonly PopupRow[])[] {
  const groups = new Map<string, SelectOption[]>()
  for (const option of options) {
    const key = option.group?.name ?? ''
    let rows = groups.get(key)
    if (rows === undefined) {
      rows = []
      groups.set(key, rows)
    }
    rows.push(option)
  }
  let baseIndex = 0
  return [...groups.values()].map((rows) => rows.map((option) => ({ option, baseIndex: baseIndex++ })))
}

/** 按当前搜索词给出显示行：组序不变，组内按分数、同分按原始序；空搜索 = 原始序全部。 */
export function popupRows(options: readonly SelectOption[], search: string): readonly PopupRow[] {
  const groups = groupedBase(options)
  const terms = search
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term !== '')
  if (terms.length === 0) return groups.flat()
  const rows: PopupRow[] = []
  for (const group of groups) {
    const ranked: Array<{ row: PopupRow; rank: number }> = []
    for (const row of group) {
      let rank = RANK_PREFIX
      let hit = true
      for (const term of terms) {
        const score = termRank(row.option, term)
        if (score === null) {
          hit = false
          break
        }
        if (score > rank) rank = score
      }
      if (hit) ranked.push({ row, rank })
    }
    ranked.sort((left, right) => left.rank - right.rank || left.row.baseIndex - right.row.baseIndex)
    for (const entry of ranked) rows.push(entry.row)
  }
  return rows
}

export interface PopupNavState {
  /** 本地搜索词；宿主 `PopupState.search` 恒留空（见文件头）。 */
  search: string
  /** 本地高亮行在**显示行**里的位置（不是 `baseIndex`）。 */
  active: number
}

export interface PopupNav {
  readonly state: Store<PopupNavState>
  /** 打开 / 切换命令时回到「无搜索词、第一行」。 */
  reset(): void
  /** 选项就绪后把高亮播种到宿主的 `active`（打开时它通常指向「当前值」那一行）；用户搜索后不再播种。 */
  adoptHostActive(): void
  setSearch(next: string): void
  rows(): readonly PopupRow[]
  /** 当前高亮行的显示行下标（按当前行数夹取）。 */
  activeIndex(): number
  move(delta: number): void
  hover(index: number): void
  /** 选中一格：给 `index` 就选该显示行（点击），不给就选当前高亮行（回车）。 */
  pick(index?: number): Promise<void>
}

const navs = new WeakMap<object, PopupNav>()
const inertState = createStore<PopupNavState>({ search: '', active: 0 })

function snapshotOf(popup: MoyuPopupController | null): PopupState | null {
  return popup === null ? null : popup.state.getSnapshot()
}

function createNav(popup: MoyuPopupController | null): PopupNav {
  const state = popup === null ? inertState : createStore<PopupNavState>({ search: '', active: 0 })
  const rows = (): readonly PopupRow[] => {
    const snapshot = snapshotOf(popup)
    return snapshot === null ? [] : popupRows(snapshot.options, state.get().search)
  }
  const clamped = (list: readonly PopupRow[]): number => {
    const current = state.get().active
    return list.length === 0 ? 0 : Math.min(current, list.length - 1)
  }
  /** 把本地高亮同步给宿主（宿主只按行序记 active；动作仍由 `pick` 按 baseIndex 发起）。 */
  const syncHost = (list: readonly PopupRow[], index: number): void => {
    const row = list[index]
    if (row !== undefined) popup?.highlight(row.baseIndex)
  }
  /** 与宿主 `move` / `highlight` / `setSearch` 同一套 gating：这些态下宿主本来就不动。 */
  const movable = (): PopupState | null => {
    const snapshot = snapshotOf(popup)
    if (snapshot === null || !snapshot.open || snapshot.submitting || snapshot.confirming !== null) return null
    return snapshot.status === 'ready' ? snapshot : null
  }
  return {
    state,
    reset: () => {
      state.set({ search: '', active: 0 })
    },
    adoptHostActive: () => {
      const snapshot = snapshotOf(popup)
      if (snapshot === null || !snapshot.open || snapshot.status !== 'ready') return
      // 用户已经输了搜索词就不再跟宿主当前值：本地行序与宿主搜索态行序不同源。
      if (state.get().search !== '') return
      const list = popupRows(snapshot.options, '')
      state.set({ active: list.length === 0 ? 0 : Math.min(snapshot.active, list.length - 1) })
    },
    setSearch: (next) => {
      const snapshot = snapshotOf(popup)
      if (snapshot === null || !snapshot.open || snapshot.submitting || snapshot.confirming !== null) return
      if (next === state.get().search) return
      state.set({ search: next, active: 0 })
    },
    rows,
    activeIndex: () => clamped(rows()),
    move: (delta) => {
      if (movable() === null) return
      const list = rows()
      if (list.length === 0) return
      const next = (clamped(list) + delta + list.length) % list.length
      state.set({ active: next })
      syncHost(list, next)
    },
    hover: (index) => {
      if (movable() === null) return
      const list = rows()
      if (index < 0 || index >= list.length) return
      state.set({ active: index })
      syncHost(list, index)
    },
    pick: (index) => {
      const list = rows()
      const row = list[index === undefined ? clamped(list) : index]
      if (popup === null || row === undefined) return Promise.resolve()
      return popup.select(row.baseIndex)
    },
  }
}

const inertNav = createNav(null)

/** 同一个弹窗实例共用一份本地导航：输入框键盘（`MoyuStage`）与弹窗菜单各有一处 keydown。 */
export function popupNavOf(popup: MoyuPopupController | null): PopupNav {
  if (popup === null) return inertNav
  const existing = navs.get(popup)
  if (existing !== undefined) return existing
  const created = createNav(popup)
  navs.set(popup, created)
  return created
}
