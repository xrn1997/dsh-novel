// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  bookListEmpty,
  cityEmptyState,
  cityMeta,
  decideCityEntry,
  kindCountLabel,
  pageReadout,
  rememberedCitySelection,
  resolveCitySelection,
  roundReadout,
  sheetKeyword,
  useCitySelection,
} from '../../../packages/client/src/shelf/city-model.js'
import type { CityEntryInput, RoundShape } from '../../../packages/client/src/shelf/city-model.js'
import { cityStore } from '../../../packages/client/src/app/store.js'
import type { ExploreBook, ExploreSources } from '@dsh-novel/shared/wire.js'

/** 书城域模型的钉子：进入判据 / 选中态写口 / 分类页纯派生。
 *  源码合并成一个 `city-model.ts` 之后，测试也按同一模块只此一份（原 derived / entry / selection
 *  三个镜像文件）；纯判据 + 一次写口 + 纯派生的分层仍在。客户端逻辑层测试口径：纯函数为主，
 *  只有选中态写口要挂一次 hook（jsdom）。 */

const book = (over: Partial<ExploreBook> = {}): ExploreBook => ({
  name: '剑起长安',
  author: '青衫客',
  bookUrl: 'https://a/1',
  coverUrl: null,
  kind: null,
  lastChapter: null,
  intro: null,
  wordCount: null,
  ...over,
})

describe('cityMeta（卡片元信息：缺字段就不显示）', () => {
  it('齐全时按 作者 · 分类 · 字数 拼', () => {
    expect(cityMeta(book({ kind: '玄幻', wordCount: '92.4 万字' }))).toBe('青衫客 · 玄幻 · 92.4 万字')
  })
  it('作者为空 → 只给后面的；一个都没有 → 空串（调用方整行不渲染）', () => {
    expect(cityMeta(book({ author: null, kind: '玄幻' }))).toBe('玄幻')
    expect(cityMeta(book({ author: null }))).toBe('')
  })
  it('缺中间段不留空位（不出现「 · 」双分隔符）', () => {
    expect(cityMeta(book({ wordCount: '92.4 万字' }))).toBe('青衫客 · 92.4 万字')
  })
})

describe('按源的派生层', () => {
  it('源行右端只报「这个源自己声明了几类」：分组不进浏览面的源行', () => {
    expect(kindCountLabel(2)).toBe('2 类')
    expect(kindCountLabel(0)).toBe('0 类')
  })
  it('跨源关键词：有作者就带上（重名书大量存在），没有就只给书名——不猜、不补', () => {
    expect(sheetKeyword({ name: '半城风月', author: '沈念' })).toBe('半城风月 沈念')
    expect(sheetKeyword({ name: '半城风月', author: null })).toBe('半城风月')
  })
  it('尾行读数只说页与本数', () => {
    expect(pageReadout(1, 12)).toBe('第 1 页 · 这一页 12 本')
    expect(pageReadout(3, 47)).toBe('第 3 页 · 累计 47 本')
  })
})

describe('cityEmptyState（空态分支的唯一判据：轴是可选源数）', () => {
  it('没有源提供分类入口 → 「no-sources」；有可选源但这一类零结果 → 「has-sources」（两态不折叠）', () => {
    expect(cityEmptyState(0)).toBe('no-sources')
    expect(cityEmptyState(3)).toBe('has-sources')
  })
})

/** 轮次判据的输入桩：只喂 `bookListEmpty`/`roundReadout` 读的那几个字段（RoundShape 结构子集）。 */
const rnd = (over: Partial<RoundShape> = {}): RoundShape => ({
  books: [],
  running: false,
  cancelled: false,
  page: 1,
  hasMore: false,
  ...over,
})

describe('bookListEmpty（空态按轮次的形状说话，不按书单数组空不空说话）', () => {
  it('跑完且没错误才配得上「这一类还没有书」', () => {
    expect(bookListEmpty(rnd(), null)).toEqual({
      title: '这一类还没有书',
      hint: '这个源在这一类没给出书——空结果不是失败，换个分类或换个源看看。',
    })
  })
  it('在途 / 停止 / 报错都沉默：三种未定态都不占位（有错误时由错误横幅说话，不叠一句空态）', () => {
    expect(bookListEmpty(rnd({ running: true }), null)).toBeNull()
    expect(bookListEmpty(rnd({ cancelled: true }), null)).toBeNull()
    expect(bookListEmpty(rnd(), '超时')).toBeNull()
  })
  it('有书就铺网格，不占位', () => {
    expect(bookListEmpty(rnd({ books: [book()] }), null)).toBeNull()
  })
})

describe('roundReadout（被停止 / 还在跑 / 本数读数，三条各说各的；抓失败归横幅）', () => {
  it('停止优先于进度：不许说得像一个走到了底的轮次', () => {
    expect(roundReadout(rnd({ cancelled: true, page: 2 }))).toBe('已停止')
  })
  it('还在跑而一页未回：说「正在启动」，此刻没有本数可报', () => {
    expect(roundReadout(rnd({ running: true }))).toBe('正在启动分类抓取…')
  })
  it('跑完有书：归本数读数（页码取快照给的，不由本地加）', () => {
    expect(roundReadout(rnd({ books: [book()] as never[], page: 2 }))).toBe('第 2 页 · 累计 1 本')
  })
  it('本层不收 error：错误那句话归失败横幅说，尾行重复一遍就是同一事实两个家', () => {
    expect(roundReadout(rnd({ page: 2 }))).toBe('第 2 页 · 累计 0 本')
  })
})

/** 书城进入判据的钉子：一张动作表说完「源清单 / 记住的源与分类 / 恢复读是否已定 / 自动那条路是否
 *  已经走过 / 服务端此刻那一轮」到唯一动作的映射。纯函数、零 DOM——判据只回答该不该动，
 *  竞态的接线面归 `city-view.test.tsx` 守。
 *
 *  手点路径刻意不在判据里：`CityView` 的 `pick` 不等恢复读、恒提交（切源/切类必须马上有反应）。
 *  这条语义的钉子住在 `city-view.test.tsx` 的「手点当前这一类也照旧提交」——判据只回答自动那条路
 *  该不该动，把「手点恒 submit」折进来会让判据多一枚没人传的入参。 */

type Source = ExploreSources['sources'][number]

const source = (over: Partial<Source> & Pick<Source, 'id'>): Source => ({
  name: over.id,
  groups: [],
  status: 'unverified',
  kinds: [],
  ...over,
})

/** 可选源清单的现物形状：s1 声明两类、s2 只声明一类 */
const list: ExploreSources['sources'] = [
  source({ id: 's1', name: '半夏小说', groups: ['通常书源'], kinds: ['现代情感', '穿越重生'] }),
  source({ id: 's2', name: '多看阅读', groups: ['快速书源'], status: 'verified', kinds: ['玄幻'] }),
]

const noneRemembered = { sourceId: null, kind: null }

describe('resolveCitySelection（记住的源/分类回落）', () => {
  it('源清单未到或为空：没有可落的选择', () => {
    expect(resolveCitySelection(null, { sourceId: 's1', kind: '现代情感' })).toBeNull()
    expect(resolveCitySelection([], { sourceId: 's1', kind: '现代情感' })).toBeNull()
  })

  it('没记住过：落第一项源的第一个分类', () => {
    expect(resolveCitySelection(list, noneRemembered)).toEqual({ sourceId: 's1', kind: '现代情感' })
  })

  it('记住的源与分类都还在场：原样沿用', () => {
    expect(resolveCitySelection(list, { sourceId: 's2', kind: '玄幻' })).toEqual({ sourceId: 's2', kind: '玄幻' })
    expect(resolveCitySelection(list, { sourceId: 's1', kind: '穿越重生' })).toEqual({
      sourceId: 's1',
      kind: '穿越重生',
    })
  })

  it('记住的源失效：回落第一项；记住的分类若第一项也声明了就沿用，否则落它的第一个分类', () => {
    // 记住的分类不在回落源（s1）的声明里 → 落 s1 的第一个分类
    expect(resolveCitySelection(list, { sourceId: 'gone', kind: '玄幻' })).toEqual({ sourceId: 's1', kind: '现代情感' })
    // 回落后仍按「这个源声明的分类」判一次：记住的分类恰好也在第一项的声明里就沿用
    expect(resolveCitySelection(list, { sourceId: 'gone', kind: '穿越重生' })).toEqual({
      sourceId: 's1',
      kind: '穿越重生',
    })
    const echoing = [source({ id: 's0', kinds: ['玄幻', '都市'] }), ...list]
    expect(resolveCitySelection(echoing, { sourceId: 'gone', kind: '玄幻' })).toEqual({ sourceId: 's0', kind: '玄幻' })
  })

  it('记住的分类不在该源声明里：落这个源的第一个分类（不跨源借分类）', () => {
    expect(resolveCitySelection(list, { sourceId: 's2', kind: '现代情感' })).toEqual({ sourceId: 's2', kind: '玄幻' })
  })

  it('被选中的源声明零分类：返回 null——没有可逛的分类，不拿别的源的分类冒充它', () => {
    const noKinds = [source({ id: 's1', kinds: [] }), source({ id: 's2', kinds: ['玄幻'] })]
    expect(resolveCitySelection(noKinds, noneRemembered)).toBeNull()
    // 记住的源失效、回落到第一项——第一项零分类同样是 null，不跳过它去借 s2 的分类
    expect(resolveCitySelection(noKinds, { sourceId: 'gone', kind: '玄幻' })).toBeNull()
  })
})

/** 判据输入的缺省桩：源清单到手、恢复读已定、自动那条路还没走过、服务端手里没有轮次 */
const entry = (over: Partial<CityEntryInput> = {}): CityEntryInput => ({
  sources: list,
  remembered: noneRemembered,
  restored: true,
  asked: false,
  round: null,
  ...over,
})

const submit = (sourceId: string, kind: string) => ({ type: 'select', sourceId, kind, action: 'submit' })

describe('decideCityEntry（自动那条路的一步决策）', () => {
  it('源清单未到 → wait：此刻说「没有」是编的，别的闸都拦不住这条', () => {
    expect(decideCityEntry(entry({ sources: null }))).toEqual({ type: 'wait' })
    expect(decideCityEntry(entry({ sources: null, restored: false, asked: true }))).toEqual({ type: 'wait' })
  })

  it('空清单 → none：库里没有源提供分类浏览，不提交任何一轮', () => {
    expect(decideCityEntry(entry({ sources: [] }))).toEqual({ type: 'none' })
  })

  it('被选中的源声明零分类 → none：没有可逛的分类', () => {
    expect(decideCityEntry(entry({ sources: [source({ id: 's1' })] }))).toEqual({ type: 'none' })
  })

  it('挂载恢复读未定 → none：那时 round 恒为 null 是「还没问过」，抢跑会杀掉服务端那一轮', () => {
    expect(decideCityEntry(entry({ restored: false }))).toEqual({ type: 'none' })
  })

  it('已经由任一入口起过一轮（asked）→ none：手点不会追加自动提交，当前轮匹配与否都不动', () => {
    expect(decideCityEntry(entry({ asked: true }))).toEqual({ type: 'none' })
    expect(decideCityEntry(entry({ asked: true, round: { sourceId: 's1', kind: '现代情感' } }))).toEqual({
      type: 'none',
    })
  })

  it('服务端此刻没有轮次 → submit（选中的源+类就是这一轮要起的东西）', () => {
    expect(decideCityEntry(entry())).toEqual(submit('s1', '现代情感'))
  })

  it('当前轮是另一个源或另一个类 → submit：不是这一对就等于没有', () => {
    expect(decideCityEntry(entry({ round: { sourceId: 's2', kind: '玄幻' } }))).toEqual(submit('s1', '现代情感'))
    expect(decideCityEntry(entry({ round: { sourceId: 's1', kind: '穿越重生' } }))).toEqual(submit('s1', '现代情感'))
  })

  it('当前轮正是选中的源+类 → follow：回来看它跑完，重提会杀掉它', () => {
    expect(decideCityEntry(entry({ round: { sourceId: 's1', kind: '现代情感' } }))).toEqual({
      type: 'select',
      sourceId: 's1',
      kind: '现代情感',
      action: 'follow',
    })
  })

  it('回落后再比对当前轮：定格在回落后那一对上，不按失效的源去提交', () => {
    expect(
      decideCityEntry(
        entry({
          remembered: { sourceId: 'gone', kind: '玄幻' },
          round: { sourceId: 's1', kind: '现代情感' },
        }),
      ),
    ).toEqual({ type: 'select', sourceId: 's1', kind: '现代情感', action: 'follow' })
  })
})

/** 选中态写口：唯一实现只写 `cityStore`，本挂载投影是它的读面。共享 store 的每个用例前清现场。 */
beforeEach(() => {
  cityStore.set({ sourceId: null, kind: null })
})

describe('useCitySelection（书城选中态：唯一写口只写 store，本挂载读投影）', () => {
  it('select 只写 cityStore；本挂载投影与 store 同值，asked 仍由 select 置位', () => {
    const h = renderHook(() => useCitySelection())
    act(() => h.result.current.select({ sourceId: 's1', kind: '玄幻' }, { asked: true }))
    expect(cityStore.get()).toEqual({ sourceId: 's1', kind: '玄幻' })
    expect(h.result.current.selection).toEqual({ sourceId: 's1', kind: '玄幻' })
    expect(h.result.current.isAsked()).toBe(true)
  })

  it('外部写 store 也驱动 hook：投影就是 store 投影，没有第二份 React state', () => {
    const h = renderHook(() => useCitySelection())
    act(() => cityStore.set({ sourceId: 's9', kind: '玄幻' }))
    expect(h.result.current.selection).toEqual({ sourceId: 's9', kind: '玄幻' })
    // 半格不投影：记住的源与分类俱在才算「落位」（进入判据读的就是这一个形状）
    act(() => cityStore.set({ sourceId: null }))
    expect(h.result.current.selection).toBeNull()
  })

  it('重挂载即投影记住的选中；asked 随挂载重置，cityStore 不重置', () => {
    const first = renderHook(() => useCitySelection())
    act(() => first.result.current.select({ sourceId: 's1', kind: '玄幻' }, { asked: true }))
    expect(first.result.current.isAsked()).toBe(true)
    first.unmount()
    expect(rememberedCitySelection()).toEqual({ sourceId: 's1', kind: '玄幻' })

    const second = renderHook(() => useCitySelection())
    expect(second.result.current.selection).toEqual({ sourceId: 's1', kind: '玄幻' })
    expect(second.result.current.isAsked()).toBe(false)
  })

  it('不带 asked 的落位只改选中态，不消耗自动路径的 one-shot', () => {
    const h = renderHook(() => useCitySelection())
    act(() => h.result.current.select({ sourceId: 's2', kind: '都市' }))
    expect(h.result.current.isAsked()).toBe(false)
    expect(h.result.current.selection).toEqual({ sourceId: 's2', kind: '都市' })
  })
})
