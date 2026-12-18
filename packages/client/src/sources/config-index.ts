import { skipKey } from '../app/util.js'
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { GROUPS, type ConfigGroup, type NavSectionKey } from './config-groups.js'
import type { FieldState } from './config-draft.js'
import { FIELDS, FIELD_NAMES, type FieldName } from './config-fields.js'
import type { CopyKey, Translate } from '../copy/index.js'
import { createStore, useStore } from '../app/store.js'

/** 导航项的值：就是页标题的文案键（分区表 `GROUPS` 是唯一来源，导航不另起一套 id）。 */
export type ConfigSection = CopyKey

/** 导航上的一页：分区页，或它下面的子页（章节导演 / 引擎管理）。 */
export interface ConfigPage {
  key: NavSectionKey
  names: readonly FieldName[]
  /** 有父项的是子页：导航上缩进显示。 */
  parent?: NavSectionKey
  /** 对象数据管理区：没有字段，切到这一页才挂载（引擎清单是网络读面）。 */
  manager?: boolean
}

export interface ConfigNavItem {
  key: NavSectionKey
  label: string
  parent?: NavSectionKey
  manager?: boolean
  /** 这一页的字段总数（平时导航右侧显示的数；管理区页没有字段，不显示）。 */
  count: number
  /** 搜索期间这一页的命中数：搜索是跨页的，导航此时报命中而不是字段数。 */
  hits: number
  /** 未保存的草稿数（导航上的圆点）：找改动不用再开一个筛选面。 */
  changed: number
}

interface IndexState {
  query: string
  section: ConfigSection
  onlyChanged: boolean
  /** 已请求跳转、但那一行还没渲染出来的字段：渲染落地后由 effect 滚动并聚焦。 */
  pendingJump: FieldName | null
}

export interface ConfigIndexBinding {
  /** React 19 的 `useRef<T | null>(null)` 交回 `RefObject<T | null>`：按实情声明，
   *  再交给 DOM `ref`（它接受可空 ref）由视图侧直接消费。 */
  cardRef: RefObject<HTMLDivElement | null>
  filterRef: RefObject<HTMLInputElement | null>
  query: string
  q: string
  /** 搜索词非空 = 右侧跨页列命中项，导航只报命中数。 */
  searching: boolean
  section: ConfigSection
  onlyChanged: boolean
  navItems: readonly ConfigNavItem[]
  /** 当前页（找不到时回落第一页；分区表非空，所以只剩「传进来的种子键已失效」这一种）。 */
  page: ConfigPage | undefined
  visibleOf: (name: FieldName) => boolean
  anyVisible: boolean
  search: (value: string) => void
  clearSearch: () => void
  selectSection: (key: ConfigSection) => void
  toggleOnlyChanged: () => void
  onFilterKey: (event: ReactKeyboardEvent<HTMLInputElement>) => void
  jumpTo: (name: FieldName) => void
}

/** 分区 → 导航页：分区的标量字段自成一页（父页），每个子块与对象数据管理区各是一页（子页）。 */
function pagesOf(group: ConfigGroup): ConfigPage[] {
  const subNames = new Set((group.subgroups ?? []).flatMap((sub) => sub.names))
  const pages: ConfigPage[] = [
    {
      key: group.titleKey,
      names: group.names.filter((name) => !subNames.has(name)),
    },
  ]
  for (const sub of group.subgroups ?? []) {
    pages.push({ key: sub.titleKey, names: sub.names, parent: group.titleKey })
  }
  if (group.manager !== undefined) {
    pages.push({ key: group.manager, names: [], parent: group.titleKey, manager: true })
  }
  return pages
}

/** 导航页表：分区表派生一次，视图与索引现场都读这一份（不再各算一遍父子关系）。 */
export const CONFIG_PAGES: readonly ConfigPage[] = GROUPS.flatMap(pagesOf)

/** 字段 → 所属页：跳到某一格要落在哪一页，由这一张表说了算。 */
const PAGE_OF = new Map<FieldName, CopyKey>()
for (const page of CONFIG_PAGES) for (const name of page.names) PAGE_OF.set(name, page.key)

/** 导航的缺省落点：分区表的第一项（表是非空元组，没有「空表」这一档要兜）。 */
const DEFAULT_SECTION: ConfigSection = GROUPS[0].titleKey

export interface ConfigIndexOptions {
  t: Translate
  fields: Record<FieldName, FieldState>
  /** 静态渲染 / 几何门的导航种子：生产不传，落在第一个分区。 */
  initialSection?: ConfigSection
}

/**
 * 配置索引现场：导航停在哪一页、搜索词、仅看已改，以及跳转的落地。
 *
 * 导航是这一页的主轴（一次只看一屏），搜索是跨页的临时视图：搜索词非空时右侧列全部命中项，
 * 导航项改报命中数；点导航或回车跳转即回到某一页的完整内容。
 *
 * 键盘（⌘K / ⌘S / Esc）也归这里：焦点在卡内才接 ⌘K，否则等于替宿主改写同名命令的语义；
 * ⌘S 一律拦浏览器默认、是否真写由草稿机判；配置页不是阅读浮层，不接宿主键盘层。
 */
export function useConfigIndex(options: ConfigIndexOptions): ConfigIndexBinding {
  const { t, fields } = options
  const [store] = useState(() =>
    createStore<IndexState>({
      query: '',
      section: options.initialSection ?? DEFAULT_SECTION,
      onlyChanged: false,
      pendingJump: null,
    }),
  )
  const state = useStore(store)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const filterRef = useRef<HTMLInputElement | null>(null)

  const q = state.query.trim().toLowerCase()
  const searching = q !== ''
  // 匹配面三处：显示名、说明，以及字段键本身（`ttsDefaultRate` 这类）——占位符承诺「名称」，
  // 而使用者手里最容易拿到的恰恰是键名（配置表 / 日志 / 文档里写的都是它）。
  const matchOf = (name: FieldName): boolean =>
    q === '' ||
    name.toLowerCase().includes(q) ||
    t(FIELDS[name].labelKey).toLowerCase().includes(q) ||
    t(FIELDS[name].meaningKey).toLowerCase().includes(q)
  const visibleOf = (name: FieldName): boolean => {
    if (!matchOf(name)) return false
    if (state.onlyChanged && !fields[name].dirty) return false
    return searching || PAGE_OF.get(name) === state.section
  }
  const anyVisible = FIELD_NAMES.some(visibleOf)
  const navItems: ConfigNavItem[] = CONFIG_PAGES.map((page) => ({
    key: page.key,
    label: t(page.key),
    ...(page.parent === undefined ? {} : { parent: page.parent }),
    ...(page.manager === true ? { manager: true } : {}),
    count: page.names.length,
    hits: page.names.filter(visibleOf).length,
    changed: page.names.filter((name) => fields[name].dirty).length,
  }))
  const page = CONFIG_PAGES.find((candidate) => candidate.key === state.section) ?? CONFIG_PAGES[0]

  const search = (value: string): void => {
    store.set({ query: value, pendingJump: null })
  }
  const clearSearch = (): void => {
    store.set({ query: '' })
  }
  const selectSection = (key: ConfigSection): void => {
    store.set({ section: key, query: '', pendingJump: null })
  }
  const toggleOnlyChanged = (): void => {
    store.set({ onlyChanged: !store.get().onlyChanged })
  }

  /** 跳到某一格：先切到它所属的那一页，渲染落地后再由 effect 滚动并聚焦。 */
  const jumpTo = (name: FieldName): void => {
    const target = PAGE_OF.get(name)
    store.set({
      ...(target === undefined ? {} : { section: target }),
      query: '',
      pendingJump: name,
    })
  }

  const onFilterKey = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (skipKey(event.nativeEvent)) return
    if (event.key === 'Enter') {
      const first = FIELD_NAMES.find(visibleOf)
      if (first === undefined) return
      event.preventDefault()
      jumpTo(first)
      return
    }
    if (event.key === 'Escape' && store.get().query !== '') {
      event.preventDefault()
      clearSearch()
    }
  }

  // 跳转落地：目标行渲染出来之后才滚动并聚焦（切页要等下一帧的 DOM）。
  useEffect(() => {
    const name = state.pendingJump
    if (name === null) return
    const target = document.getElementById(`novel-config-${name}`)
    if (target === null) return
    target.scrollIntoView({ block: 'center' })
    target.focus({ preventScroll: true })
    store.set({ pendingJump: null })
  }, [state.pendingJump, store])

  return {
    cardRef,
    filterRef,
    query: state.query,
    q,
    searching,
    section: state.section,
    onlyChanged: state.onlyChanged,
    navItems,
    page,
    visibleOf,
    anyVisible,
    search,
    clearSearch,
    selectSection,
    toggleOnlyChanged,
    onFilterKey,
    jumpTo,
  }
}
