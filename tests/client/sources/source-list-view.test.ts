import { describe, expect, it } from 'vitest'
import { deriveSourceListView } from '../../../packages/client/src/sources/source-list-view.js'
import type { SourceListUi } from '../../../packages/client/src/sources/source-list.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'

/**
 * 源列表派生 view-model 的纯函数单测。逐条钉语义，尤其「分组选项集
 * 不随状态过滤缩水」这个语义决策——改了它过滤器就不可组合。
 * 口径：状态筛选是下拉，不出 chipCount；坏源/未验证 id 集合归
 * source-inbox.ts，本 view-model 不重复派生。读数落点只有**列表头部状态带**
 * （待办卡可忽略后，读数不能跟着提示一起消失）。
 */

const src = (over: Partial<SourcePublic> & { id: string }): SourcePublic => ({
  name: over.id,
  baseUrl: `https://${over.id}.com`,
  enabled: true,
  aiSearch: false,
  groups: [],
  type: 'text',
  status: 'verified',
  importedAt: 0,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities: DEFAULT_CAPABILITIES,
  ...over,
})

/** 默认现场：无过滤、无选择、浏览态 */
const ui0: SourceListUi = { query: '', statusFilter: 'all', groupFilter: '', selection: [], editMode: false }
const ui = (over: Partial<SourceListUi>): SourceListUi => ({ ...ui0, ...over })

// 五源覆盖三个状态 × 启停两态 × 带/不带登录态 × 带图标/无图标分组 × AI 搜索标记
const ALL: SourcePublic[] = [
  src({ id: 'a', status: 'verified', groups: ['快速 ⚡', '小说'], hasAuth: true, aiSearch: true }),
  src({ id: 'b', status: 'broken', groups: ['快速 ⚡'] }),
  src({ id: 'c', status: 'unverified', groups: ['小说'] }),
  src({ id: 'd', status: 'verified', enabled: false, groups: [] }),
  src({ id: 'e', status: 'broken', enabled: false, groups: ['小说'], hasAuth: true }),
]

describe('deriveSourceListView：分组选项集（语义决策：不随状态过滤缩水）', () => {
  it('默认现场：全库聚合计数，插入序遍历', () => {
    const vm = deriveSourceListView(ALL, ui0, 100)
    expect([...vm.groupCounts.entries()]).toEqual([
      ['快速 ⚡', 2],
      ['小说', 3],
    ])
  })

  it('状态过滤后选项集不缩水——选了「坏源」，非坏源分组仍在下拉里（可组合过滤）', () => {
    const vm = deriveSourceListView(ALL, ui({ statusFilter: 'broken' }), 100)
    expect(vm.filtered.map((s) => s.id)).toEqual(['b', 'e']) // 过滤管线生效
    expect([...vm.groupCounts.entries()]).toEqual([
      ['快速 ⚡', 2],
      ['小说', 3],
    ]) // 选项集纹丝不动
  })

  it('文本过滤同样不影响选项集', () => {
    const vm = deriveSourceListView(ALL, ui({ query: 'a' }), 100)
    expect(vm.filtered.map((s) => s.id)).toEqual(['a'])
    expect(vm.groupCounts.size).toBe(2)
  })

  it('ungroupedCount：groups 为空的源数（「未分组」伪选项计数，同口径不随过滤缩水）', () => {
    expect(deriveSourceListView(ALL, ui0, 100).ungroupedCount).toBe(1) // d
    expect(deriveSourceListView(ALL, ui({ statusFilter: 'broken' }), 100).ungroupedCount).toBe(1)
    expect(deriveSourceListView([src({ id: 'y', groups: ['小说'] })], ui0, 100).ungroupedCount).toBe(0)
  })
})

describe('deriveSourceListView：分组图例', () => {
  it('只列带图标组，形态 `icon = 组名`，\\n 连接（无图标组在格内显示全名，无需图例）', () => {
    const vm = deriveSourceListView(ALL, ui0, 100)
    expect(vm.groupLegend).toBe('⚡ = 快速 ⚡')
  })

  it('全库无图标组 → 空串（视图据此不渲染「?」）', () => {
    const vm = deriveSourceListView([src({ id: 'x', groups: ['小说'] })], ui0, 100)
    expect(vm.groupLegend).toBe('')
  })
})

describe('deriveSourceListView：过滤管线（状态 → 分组 → 文本，交集）', () => {
  it('三维叠加取交集（状态下拉与 chips 同一过滤语义，source-list.ts 单点）', () => {
    const vm = deriveSourceListView(ALL, ui({ statusFilter: 'broken', groupFilter: '小说', query: 'e' }), 100)
    expect(vm.filtered.map((s) => s.id)).toEqual(['e'])
  })

  it('disabled 维是 enabled 布尔而非 status（停用与坏源正交）', () => {
    const vm = deriveSourceListView(ALL, ui({ statusFilter: 'disabled' }), 100)
    expect(vm.filtered.map((s) => s.id)).toEqual(['d', 'e'])
  })

  it('shown = filtered 的前 limit 条（前端分页，加载更多只加 limit）', () => {
    const vm = deriveSourceListView(ALL, ui0, 2)
    expect(vm.shown.map((s) => s.id)).toEqual(['a', 'b'])
    expect(vm.filtered).toHaveLength(5)
  })
})

describe('deriveSourceListView：选中态派生', () => {
  it('selected 是选中集 Set 形态；全选 = 过滤结果非空且全在选中集', () => {
    const vm = deriveSourceListView(ALL, ui({ selection: ['a', 'b', 'c', 'd', 'e'], editMode: true }), 100)
    expect(vm.selected.has('a')).toBe(true)
    expect(vm.allFilteredSelected).toBe(true)
  })

  it('部分选中 → false；过滤结果为空 → 恒 false（全选 0 个没有语义）', () => {
    expect(deriveSourceListView(ALL, ui({ selection: ['a'] }), 100).allFilteredSelected).toBe(false)
    expect(deriveSourceListView(ALL, ui({ query: '不存在' }), 100).allFilteredSelected).toBe(false)
    expect(deriveSourceListView([], ui0, 100).allFilteredSelected).toBe(false)
  })

  it('全选判定以**过滤结果**为作用域：状态下拉缩小过滤面后，选满过滤结果即全选', () => {
    const vm = deriveSourceListView(ALL, ui({ statusFilter: 'broken', selection: ['b', 'e'] }), 100)
    expect(vm.allFilteredSelected).toBe(true)
  })
})

describe('deriveSourceListView：登录态计数（删除确认模态的点名口径）', () => {
  it('authCountOf 只数作用域内带 hasAuth 的源；ids 外的不计', () => {
    const vm = deriveSourceListView(ALL, ui0, 100)
    expect(vm.authCountOf(['a', 'b'])).toBe(1)
    expect(vm.authCountOf(['b', 'c', 'd'])).toBe(0)
    expect(vm.authCountOf(['a', 'e'])).toBe(2)
    expect(vm.authCountOf([])).toBe(0)
  })
})

/** 列表头**状态带**：读数的唯一住址——卡可被忽略，读数不能跟着消失。
 *  启用/停用是 enabled 维、未验证/坏源是 status 维，两个正交维并列显示，不做合计约束。 */
describe('deriveSourceListView：stats（状态带计数）', () => {
  it('七个读数为真：共 5 · 已启用 3 · 已停用 2 · AI 搜索 1 · 未验证 1 · 坏源 2 · 待复核 0', () => {
    expect(deriveSourceListView(ALL, ui0, 100).stats).toEqual({
      total: 5,
      enabled: 3,
      disabled: 2,
      ai: 1,
      unverified: 1,
      broken: 2,
      review: 0,
    })
  })

  it('算**全库**不算过滤结果：状态/分组/文本过滤都不改状态带（它是资产总读数，「当前过滤」另有其位）', () => {
    for (const over of [{ statusFilter: 'broken' as const }, { groupFilter: '小说' }, { query: 'a' }]) {
      expect(deriveSourceListView(ALL, ui(over), 100).stats).toEqual({
        total: 5,
        enabled: 3,
        disabled: 2,
        ai: 1,
        unverified: 1,
        broken: 2,
        review: 0,
      })
    }
  })

  it('停用 ≠ 免验：停用的坏源/未验证照样计入（与待办集合同一口径）；AI 标记也不随启停清空', () => {
    const onlyOff = [
      src({ id: 'z', status: 'broken', enabled: false }),
      src({ id: 'w', status: 'unverified', enabled: false }),
    ]
    expect(deriveSourceListView(onlyOff, ui0, 100).stats).toEqual({
      total: 2,
      enabled: 0,
      disabled: 2,
      ai: 0,
      unverified: 1,
      broken: 1,
      review: 0,
    })
    const offAi = [src({ id: 'x', enabled: false, aiSearch: true })]
    expect(deriveSourceListView(offAi, ui0, 100).stats).toEqual({
      total: 1,
      enabled: 0,
      disabled: 1,
      ai: 1,
      unverified: 0,
      broken: 0,
      review: 0,
    })
  })
})

describe('deriveSourceListView：新状态（待复核 / 验证中）', () => {
  const withNew = [
    ...ALL,
    src({ id: 'f', status: 'review', enabled: false }),
    src({ id: 'g', status: 'probing', enabled: false }),
  ]
  it('七读数：review 计数在全库口径（不看过滤）', () => {
    expect(deriveSourceListView(withNew, ui0, 100).stats).toEqual({
      total: 7,
      enabled: 3,
      disabled: 4,
      ai: 1,
      unverified: 1,
      broken: 2,
      review: 1,
    })
    expect(deriveSourceListView(withNew, ui({ statusFilter: 'broken' }), 100).stats.review).toBe(1)
  })
  it('review 维过滤待复核源；probing 维同理（状态维取 SourceStatus 全集）', () => {
    expect(deriveSourceListView(withNew, ui({ statusFilter: 'review' }), 100).filtered.map((s) => s.id)).toEqual(['f'])
    expect(deriveSourceListView(withNew, ui({ statusFilter: 'probing' }), 100).filtered.map((s) => s.id)).toEqual(['g'])
  })
})
