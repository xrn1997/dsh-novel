import { describe, expect, it } from 'vitest'
import {
  computePageRank,
  detectCommunitiesLouvain,
  isChapterScopedEntityId,
  selectMainCast,
  updateCooccurrence,
} from '@dsh-novel/server/services/tts/graph/cooccurrence.js'
import type {
  CooccurrenceEdge,
  CooccurrenceTurn,
  MainCastCandidate,
} from '@dsh-novel/server/services/tts/graph/cooccurrence.js'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/server/services/tts/planner/types.js'

/**
 * 离线共现图谱（纯函数面）：
 * ① 同段或相邻对白轮次的非旁白说话人累加无向边权（同段同对不重复计）；
 * ② PageRank 归一化中心度落在 [0,1]，孤立点之间等权；
 * ③ MAIN 定档 = mentionCount 与中心度共同保护——单章话多的新反派挤不掉全书主角；
 * ④ Louvain 社团划分把两团弱桥接的图切成两派，且结果确定。
 */

function pairWeightOf(edges: readonly CooccurrenceEdge[], a: string, b: string): number {
  return edges.find((edge) => (edge.a === a && edge.b === b) || (edge.a === b && edge.b === a))?.weight ?? 0
}

function turn(paragraphIndex: number, speakerEntityId: string): CooccurrenceTurn {
  return {
    paragraphIndex,
    speakerEntityId,
    kind: speakerEntityId === NARRATOR_ENTITY_ID ? 'narration' : 'dialogue',
  }
}

describe('updateCooccurrence · 同段与相邻对白轮次', () => {
  it('同段不同说话人建边；同段重复说话不建自环，旁白不参与', () => {
    const edges = updateCooccurrence(
      [],
      [turn(0, NARRATOR_ENTITY_ID), turn(0, 'global:a'), turn(0, 'global:b'), turn(0, 'global:b')],
    )
    expect(edges).toHaveLength(1)
    expect(pairWeightOf(edges, 'global:a', 'global:b')).toBe(1)
    expect(edges.some((edge) => edge.a === NARRATOR_ENTITY_ID || edge.b === NARRATOR_ENTITY_ID)).toBe(false)
    expect(edges.some((edge) => edge.a === edge.b)).toBe(false)
  })

  it('跨段相邻对白轮次也建边；同段相邻那一对只计一次（规则取并集不叠加）', () => {
    const edges = updateCooccurrence(
      [],
      [turn(0, 'global:a'), turn(0, 'global:b'), turn(1, NARRATOR_ENTITY_ID), turn(1, 'global:a')],
    )
    // 同段 (a,b) 一次 + 跨段相邻 (b,a) 一次
    expect(pairWeightOf(edges, 'global:a', 'global:b')).toBe(2)
  })

  it('在既有边上累加，不重排已有权重；输出顺序确定', () => {
    const seeded: CooccurrenceEdge[] = [{ a: 'global:a', b: 'global:c', weight: 3 }]
    const first = updateCooccurrence(seeded, [turn(0, 'global:a'), turn(0, 'global:b')])
    expect(pairWeightOf(first, 'global:a', 'global:c')).toBe(3)
    expect(pairWeightOf(first, 'global:a', 'global:b')).toBe(1)
    const second = updateCooccurrence(first, [turn(0, 'global:a'), turn(0, 'global:b')])
    expect(pairWeightOf(second, 'global:a', 'global:b')).toBe(2)
    expect(updateCooccurrence(seeded, [turn(0, 'global:a'), turn(0, 'global:b')])).toEqual(first)
  })

  it('空输入原样返回（不写空边）', () => {
    expect(updateCooccurrence([], [])).toEqual([])
    expect(updateCooccurrence([], [turn(5, NARRATOR_ENTITY_ID)])).toEqual([])
  })
})

describe('computePageRank · 归一化中心度', () => {
  it('星形图中心最高、叶子等权；所有分数落在 [0,1] 且最高分为 1', () => {
    const rank = computePageRank(
      ['a', 'b', 'c', 'd'],
      [
        { a: 'a', b: 'b', weight: 1 },
        { a: 'a', b: 'c', weight: 1 },
        { a: 'a', b: 'd', weight: 1 },
      ],
    )
    expect(rank.get('a')).toBe(1)
    expect(rank.get('b')).toBeCloseTo(rank.get('c') ?? -1, 12)
    expect(rank.get('c')).toBeCloseTo(rank.get('d') ?? -1, 12)
    for (const value of rank.values()) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(1)
    }
    expect(rank.get('b')).toBeLessThan(1)
  })

  it('无边的点等权（全 1）；边权真参与计算（把两端权重对调，结论跟着对调）', () => {
    const isolated = computePageRank(['a', 'b', 'c'], [])
    expect([...isolated.values()]).toEqual([1, 1, 1])

    // 同一个星形、只对调两条边的权重：重边那端的中心度必须更高。
    // 对称图上断言「两端相等」对任何实现都成立，判别不了任何东西。
    const heavyLeft = computePageRank(
      ['hub', 'left', 'right'],
      [
        { a: 'hub', b: 'left', weight: 10 },
        { a: 'hub', b: 'right', weight: 1 },
      ],
    )
    expect(heavyLeft.get('left') ?? 0).toBeGreaterThan(heavyLeft.get('right') ?? 0)

    const heavyRight = computePageRank(
      ['hub', 'left', 'right'],
      [
        { a: 'hub', b: 'left', weight: 1 },
        { a: 'hub', b: 'right', weight: 10 },
      ],
    )
    expect(heavyRight.get('right') ?? 0).toBeGreaterThan(heavyRight.get('left') ?? 0)
  })

  it('不在节点表里的边端点被忽略（不凭空造角色）', () => {
    const rank = computePageRank(['a'], [{ a: 'a', b: 'ghost', weight: 5 }])
    expect([...rank.keys()]).toEqual(['a'])
    expect(rank.get('a')).toBe(1)
  })
})

describe('selectMainCast · mentionCount 与中心度共同保护主角', () => {
  function candidate(entityId: string, mentionCount: number, over: Partial<MainCastCandidate> = {}): MainCastCandidate {
    return { entityId, mentionCount, dialogueCount: 1, ...over }
  }

  it('单章话多、中心度高的新反派挤不掉全书提及高的主角', () => {
    const entities = [
      candidate('global:主角', 1000, { dialogueCount: 2 }),
      candidate('global:反派', 6, { dialogueCount: 40 }),
      candidate('global:配角甲', 40),
      candidate('global:配角乙', 35),
      candidate('ch3:黑衣人', 99),
    ]
    const centrality = new Map([
      ['global:主角', 0.1],
      ['global:反派', 1],
      ['global:配角甲', 0.05],
      ['global:配角乙', 0.05],
      ['ch3:黑衣人', 1],
    ])
    const main = selectMainCast(entities, centrality)
    expect(main).toHaveLength(3)
    expect(main).toContain('global:主角')
    expect(main).not.toContain('ch3:黑衣人')
    // 反派仍可凭中心度进 MAIN（保护主角不等于封杀高活跃角色）
    expect(main).toContain('global:反派')
  })

  it('并列时按 mentionCount、再按 entityId 定序；章内临时角色永不进 MAIN', () => {
    const entities = [candidate('global:b', 10), candidate('global:a', 10), candidate('ch2:临时', 999)]
    const centrality = new Map<string, number>()
    expect(selectMainCast(entities, centrality, 2)).toEqual(['global:a', 'global:b'])
    expect(isChapterScopedEntityId('ch2:临时')).toBe(true)
    expect(isChapterScopedEntityId('global:a')).toBe(false)
  })

  it('limit 不超过非章内角色数；空图返回空', () => {
    const entities = [candidate('global:a', 1), candidate('ch0:x', 5)]
    expect(selectMainCast(entities, new Map(), 3)).toEqual(['global:a'])
    expect(selectMainCast([], new Map())).toEqual([])
  })
})

describe('detectCommunitiesLouvain · 模块度社团', () => {
  it('两团三角形 + 一条弱桥 → 恰两派，团内同派、团间不同派', () => {
    const nodes = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3']
    const edges: CooccurrenceEdge[] = [
      { a: 'a1', b: 'a2', weight: 3 },
      { a: 'a2', b: 'a3', weight: 3 },
      { a: 'a1', b: 'a3', weight: 3 },
      { a: 'b1', b: 'b2', weight: 3 },
      { a: 'b2', b: 'b3', weight: 3 },
      { a: 'b1', b: 'b3', weight: 3 },
      { a: 'a1', b: 'b1', weight: 1 },
    ]
    const communities = detectCommunitiesLouvain(nodes, edges)
    const a = [communities.get('a1'), communities.get('a2'), communities.get('a3')]
    const b = [communities.get('b1'), communities.get('b2'), communities.get('b3')]
    expect(new Set(a).size).toBe(1)
    expect(new Set(b).size).toBe(1)
    expect(a[0]).not.toBe(b[0])
    expect(new Set(communities.values()).size).toBe(2)
  })

  it('无边的图每点自成一派；节点顺序不影响划分，结果是连续 id', () => {
    const first = detectCommunitiesLouvain(['b', 'a', 'c'], [])
    const second = detectCommunitiesLouvain(['c', 'b', 'a'], [])
    expect([...first.keys()].sort()).toEqual(['a', 'b', 'c'])
    expect(new Set(first.values()).size).toBe(3)
    for (const [node, id] of first) expect(second.get(node), node).toBe(id)
    expect([...first.values()].sort((x, y) => x - y)).toEqual([0, 1, 2])
  })

  it('同一张图重复调用结果完全一致（社团 id 不随遍历抖动）', () => {
    const nodes = ['x', 'y', 'z', 'w']
    const edges: CooccurrenceEdge[] = [
      { a: 'x', b: 'y', weight: 4 },
      { a: 'z', b: 'w', weight: 4 },
      { a: 'y', b: 'z', weight: 1 },
    ]
    expect([...detectCommunitiesLouvain(nodes, edges)]).toEqual([
      ...detectCommunitiesLouvain([...nodes].reverse(), [...edges].reverse()),
    ])
  })
})
