import { NARRATOR_ENTITY_ID } from '../planner/types.js'

/**
 * 离线共现图谱：**纯函数层**。这里只做三件事——把一章的对白轮次并成无向边权、
 * 算加权 PageRank 中心度、用 Louvain 划社团；不碰磁盘、不读时钟、不 import 服务门面。
 *
 * 三条边界：
 * ① 旁白不是角色：`__narrator__` 不参与任何边；
 * ② 共现取**并集**：同段内的一对与相邻对白轮次的一对只各记一次，同一对不因两条规则叠加成两次；
 * ③ MAIN 定档是两把锁：`mentionCount`（全书累积）与 PageRank（本章同台结构）各占一半权重。
 *    只用 PageRank 会让「在一章里大量说话的新反派」把全书主角挤出 MAIN；只用提及数又看不见
 *    只在书末才登场却与主角团紧密同台的核心角色。两把锁共同保护 MAIN 前三槽。
 */

/** 一条无向共现边：`a` / `b` 按 code unit 排序，`weight` 是累计同台次数。 */
export interface CooccurrenceEdge {
  a: string
  b: string
  weight: number
}

/** 一章里的一次说话轮次：`kind` 缺席按对白轮次处理（只排除显式旁白）。 */
export interface CooccurrenceTurn {
  paragraphIndex: number
  speakerEntityId: string
  kind?: 'narration' | 'dialogue' | 'inner-monologue'
}

/** MAIN 候选：只读全局实体历史；章内临时角色（`ch<章号>:…`）由判据本身排除。 */
export interface MainCastCandidate {
  entityId: string
  mentionCount: number
  dialogueCount: number
}

/** 章内临时实体的命名空间判据（与实体解析器的 `ch<章号>:` 前缀同源）。 */
export function isChapterScopedEntityId(entityId: string): boolean {
  return /^ch\d+:/u.test(entityId)
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 无向边的主键：端点排序后拼成串；`\u0000` 不出现在实体名里，不会与真实 id 混淆。 */
function keyOf(a: string, b: string): string {
  return compareIds(a, b) <= 0 ? `${a}\u0000${b}` : `${b}\u0000${a}`
}

function speakerOf(turn: CooccurrenceTurn): string | null {
  if (turn.speakerEntityId === NARRATOR_ENTITY_ID) return null
  if (turn.kind === 'narration') return null
  return turn.speakerEntityId
}

/**
 * 把一章的说话轮次并进既有边表：同段不同说话人 + 相邻对白轮次（跨段）各记一次。
 * 返回**新数组**（不改入参），边按端点排序、权重为正；调用方据此落盘。
 */
export function updateCooccurrence(
  edges: readonly CooccurrenceEdge[],
  chapterFragments: readonly CooccurrenceTurn[],
): CooccurrenceEdge[] {
  const weights = new Map<string, { a: string; b: string; weight: number }>()
  for (const edge of edges) {
    if (!Number.isFinite(edge.weight) || edge.weight <= 0 || edge.a === edge.b) continue
    weights.set(keyOf(edge.a, edge.b), { a: edge.a, b: edge.b, weight: edge.weight })
  }
  const bump = (a: string, b: string): void => {
    if (a === b) return
    const key = keyOf(a, b)
    const previous = weights.get(key)
    if (previous !== undefined) {
      weights.set(key, { ...previous, weight: previous.weight + 1 })
      return
    }
    weights.set(key, compareIds(a, b) <= 0 ? { a, b, weight: 1 } : { a: b, b: a, weight: 1 })
  }

  // ① 同段：段内不同说话人两两成对（Set 去重，同一对不因重复说话叠加）。
  const byParagraph = new Map<number, Set<string>>()
  for (const turn of chapterFragments) {
    const speaker = speakerOf(turn)
    if (speaker === null) continue
    const speakers = byParagraph.get(turn.paragraphIndex) ?? new Set<string>()
    speakers.add(speaker)
    byParagraph.set(turn.paragraphIndex, speakers)
  }
  for (const speakers of byParagraph.values()) {
    const ordered = [...speakers].sort(compareIds)
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const a = ordered[i]
        const b = ordered[j]
        if (a !== undefined && b !== undefined) bump(a, b)
      }
    }
  }

  // ② 相邻对白轮次：过滤旁白后的相邻两条；同段那一对已由 ① 记过，这里只补跨段。
  const turns = chapterFragments
    .filter((turn) => speakerOf(turn) !== null)
    .map((turn) => ({ paragraphIndex: turn.paragraphIndex, speaker: speakerOf(turn) }))
  for (let i = 1; i < turns.length; i += 1) {
    const previous = turns[i - 1]
    const current = turns[i]
    if (previous === undefined || current === undefined) continue
    if (previous.speaker === null || current.speaker === null) continue
    if (previous.speaker === current.speaker) continue
    if (previous.paragraphIndex === current.paragraphIndex) continue
    bump(previous.speaker, current.speaker)
  }

  return [...weights.values()].sort((x, y) => compareIds(x.a, y.a) || compareIds(x.b, y.b))
}

/** 邻接图：`adjacency` 两个方向都存；`degree` 是加权度；`totalWeight` 是每条边只计一次的权重和。 */
interface WeightedGraph {
  ids: string[]
  adjacency: Map<string, Map<string, number>>
  degree: Map<string, number>
  totalWeight: number
}

function buildGraph(nodes: readonly string[], edges: readonly CooccurrenceEdge[]): WeightedGraph {
  const ids = [...new Set(nodes)].sort(compareIds)
  const known = new Set(ids)
  const adjacency = new Map<string, Map<string, number>>()
  const degree = new Map<string, number>()
  for (const id of ids) {
    adjacency.set(id, new Map())
    degree.set(id, 0)
  }
  let totalWeight = 0
  for (const edge of edges) {
    if (edge.a === edge.b || !known.has(edge.a) || !known.has(edge.b)) continue
    if (!Number.isFinite(edge.weight) || edge.weight <= 0) continue
    const forward = adjacency.get(edge.a)
    const backward = adjacency.get(edge.b)
    const previous = forward?.get(edge.b) ?? 0
    forward?.set(edge.b, previous + edge.weight)
    backward?.set(edge.a, previous + edge.weight)
    degree.set(edge.a, (degree.get(edge.a) ?? 0) + edge.weight)
    degree.set(edge.b, (degree.get(edge.b) ?? 0) + edge.weight)
    totalWeight += edge.weight
  }
  return { ids, adjacency, degree, totalWeight }
}

/**
 * 加权无向图的 PageRank（幂迭代），输出按最大中心度归一化到 `[0, 1]`。
 * 阻尼与迭代次数可调；悬空点（无边）的分数均匀分给所有点，保证概率质量守恒。
 */
export function computePageRank(
  nodes: readonly string[],
  edges: readonly CooccurrenceEdge[],
  damping = 0.85,
  iters = 25,
): Map<string, number> {
  const graph = buildGraph(nodes, edges)
  const n = graph.ids.length
  if (n === 0) return new Map()
  const d = Math.min(1, Math.max(0, Number.isFinite(damping) ? damping : 0.85))
  const rounds = Math.max(1, Math.trunc(Number.isFinite(iters) ? iters : 25))
  let rank = new Map(graph.ids.map((id) => [id, 1 / n]))
  for (let round = 0; round < rounds; round += 1) {
    let dangling = 0
    for (const id of graph.ids) {
      if ((graph.degree.get(id) ?? 0) === 0) dangling += rank.get(id) ?? 0
    }
    const base = (1 - d) / n + (d * dangling) / n
    const next = new Map<string, number>()
    for (const id of graph.ids) {
      let incoming = 0
      for (const [source, weight] of graph.adjacency.get(id) ?? []) {
        const sourceDegree = graph.degree.get(source) ?? 0
        if (sourceDegree === 0) continue
        incoming += ((rank.get(source) ?? 0) * weight) / sourceDegree
      }
      next.set(id, base + d * incoming)
    }
    rank = next
  }
  let max = 0
  for (const value of rank.values()) max = Math.max(max, value)
  if (max <= 0) return new Map(graph.ids.map((id) => [id, 0]))
  return new Map(graph.ids.map((id) => [id, (rank.get(id) ?? 0) / max]))
}

/** 中心度与提及数的权重：各占一半；两者都在 [0,1] 内归一化。 */
const MENTION_WEIGHT = 0.5

/**
 * 定 MAIN 核心角色集：`0.5 × 归一化提及 + 0.5 × 归一化中心度`，取前 `limit`。
 * 章内临时角色（`ch<章号>:…`）一律不参选；并列按提及数、再按 id 稳定排序。
 */
export function selectMainCast(
  entities: readonly MainCastCandidate[],
  centrality: ReadonlyMap<string, number>,
  limit = 3,
): string[] {
  const rows = entities.filter((entity) => !isChapterScopedEntityId(entity.entityId))
  if (rows.length === 0) return []
  const maxMention = Math.max(1, ...rows.map((entity) => Math.max(0, entity.mentionCount)))
  let maxCentrality = 0
  for (const entity of rows) maxCentrality = Math.max(maxCentrality, centrality.get(entity.entityId) ?? 0)
  const mentions = new Map(rows.map((entity) => [entity.entityId, Math.max(0, entity.mentionCount)]))
  const scoreOf = (entity: MainCastCandidate): number => {
    const mention = (mentions.get(entity.entityId) ?? 0) / maxMention
    const center = maxCentrality <= 0 ? 0 : (centrality.get(entity.entityId) ?? 0) / maxCentrality
    return mention * MENTION_WEIGHT + center * (1 - MENTION_WEIGHT)
  }
  const ordered = [...rows].sort(
    (a, b) =>
      scoreOf(b) - scoreOf(a) ||
      (mentions.get(b.entityId) ?? 0) - (mentions.get(a.entityId) ?? 0) ||
      compareIds(a.entityId, b.entityId),
  )
  const capped = Math.max(0, Math.min(Math.trunc(limit), ordered.length))
  return ordered.slice(0, capped).map((entity) => entity.entityId)
}

/** 模块度增益的浮点噪声阈值：低于它不搬社区，避免来回横跳。 */
const LOUVAIN_EPSILON = 1e-12

/**
 * Louvain 局部移动：每个点试着搬进邻居社区，取模块度增益最大者；一整轮无人移动即停。
 * 返回 `当前节点 id → 社区 id`（社区 id 是社区内某个节点的 id，调用方不解释它）。
 */
function moveLocally(graph: WeightedGraph): Map<string, string> {
  const community = new Map(graph.ids.map((id) => [id, id]))
  const totals = new Map(graph.ids.map((id) => [id, graph.degree.get(id) ?? 0]))
  const squared = 2 * graph.totalWeight
  if (squared <= 0) return community
  for (let pass = 0; pass < 100; pass += 1) {
    let moved = false
    for (const id of graph.ids) {
      const degree = graph.degree.get(id) ?? 0
      const current = community.get(id) ?? id
      totals.set(current, (totals.get(current) ?? 0) - degree)
      const weightTo = new Map<string, number>()
      for (const [neighbor, weight] of graph.adjacency.get(id) ?? []) {
        const target = community.get(neighbor) ?? neighbor
        weightTo.set(target, (weightTo.get(target) ?? 0) + weight)
      }
      const gainOf = (target: string): number =>
        (weightTo.get(target) ?? 0) / squared - (degree * (totals.get(target) ?? 0)) / (squared * squared)
      let best = current
      let bestGain = gainOf(current)
      const candidates = [...weightTo.keys()].sort(compareIds)
      for (const candidate of candidates) {
        if (candidate === current) continue
        const gain = gainOf(candidate)
        if (gain > bestGain + LOUVAIN_EPSILON) {
          best = candidate
          bestGain = gain
        }
      }
      totals.set(best, (totals.get(best) ?? 0) + degree)
      if (best !== current) {
        community.set(id, best)
        moved = true
      }
    }
    if (!moved) break
  }
  return community
}

/**
 * 一层聚合：把每个社区缩成一个超级节点，超级节点的度是成员度之和；跨社区边权相加，
 * 社区内边只留在度里（不再作为自环参与移动增益）。新 id 按社区最小成员排序生成，
 * 保证同一张图每次得到同一套聚合顺序。
 */
function aggregate(
  graph: WeightedGraph,
  community: ReadonlyMap<string, string>,
): { graph: WeightedGraph; renamed: Map<string, string> } {
  const groups = new Map<string, string[]>()
  for (const id of graph.ids) {
    const target = community.get(id) ?? id
    const members = groups.get(target) ?? []
    members.push(id)
    groups.set(target, members)
  }
  const ordered = [...groups.entries()]
    .map(([key, members]) => ({ key, members: [...members].sort(compareIds) }))
    .sort((a, b) => compareIds(a.members[0] ?? '', b.members[0] ?? ''))
  const renamed = new Map<string, string>()
  const newIds = ordered.map((group, index) => {
    const id = `#${index}`
    renamed.set(group.key, id)
    return id
  })
  const adjacency = new Map<string, Map<string, number>>(newIds.map((id) => [id, new Map()]))
  const degree = new Map<string, number>(newIds.map((id) => [id, 0]))
  for (const id of graph.ids) {
    const newId = renamed.get(community.get(id) ?? id) ?? ''
    degree.set(newId, (degree.get(newId) ?? 0) + (graph.degree.get(id) ?? 0))
  }
  for (const [from, neighbors] of graph.adjacency) {
    for (const [to, weight] of neighbors) {
      if (compareIds(from, to) >= 0) continue
      const a = renamed.get(community.get(from) ?? from) ?? ''
      const b = renamed.get(community.get(to) ?? to) ?? ''
      if (a === b) continue
      adjacency.get(a)?.set(b, (adjacency.get(a)?.get(b) ?? 0) + weight)
      adjacency.get(b)?.set(a, (adjacency.get(b)?.get(a) ?? 0) + weight)
    }
  }
  // 聚合图的边只留跨社区那几条，但模块度里的 m 是原图总边权：社区内边已计进度里，
  // 这里沿用原 m（聚合前后 `Σdegree / 2` 恒等于它），否则每层都会把 m 缩水一次。
  return {
    graph: { ids: newIds, adjacency, degree, totalWeight: graph.totalWeight },
    renamed,
  }
}

/**
 * Louvain 社团划分（多层级：局部移动 → 聚合 → 再移动，直到不再变化）。
 * 返回 `节点 → 连续社区 id`（从 0 起，按社区最小成员的字典序编号）：同一张图重复调用、
 * 打乱节点与边顺序，结果都相同。
 */
export function detectCommunitiesLouvain(
  nodes: readonly string[],
  edges: readonly CooccurrenceEdge[],
): Map<string, number> {
  const origin = buildGraph(nodes, edges)
  if (origin.ids.length === 0) return new Map()
  let current = origin
  let membership = new Map(origin.ids.map((id) => [id, id]))
  for (let level = 0; level < 20; level += 1) {
    const community = moveLocally(current)
    const next = new Map<string, string>()
    let changed = false
    for (const original of origin.ids) {
      const at = membership.get(original) ?? original
      const target = community.get(at) ?? at
      next.set(original, target)
      if (target !== at) changed = true
    }
    membership = next
    if (!changed || current.ids.length <= 1) break
    const aggregated = aggregate(current, community)
    membership = new Map(
      [...membership].map(([original, target]) => [original, aggregated.renamed.get(target) ?? target]),
    )
    current = aggregated.graph
  }
  const groups = new Map<string, string[]>()
  for (const original of origin.ids) {
    const target = membership.get(original) ?? original
    const members = groups.get(target) ?? []
    members.push(original)
    groups.set(target, members)
  }
  const ordered = [...groups.values()].sort((a, b) => compareIds(a[0] ?? '', b[0] ?? ''))
  const idOf = new Map<string, number>()
  ordered.forEach((members, index) => {
    for (const member of members) idOf.set(member, index)
  })
  return new Map(origin.ids.map((id) => [id, idOf.get(id) ?? 0]))
}
