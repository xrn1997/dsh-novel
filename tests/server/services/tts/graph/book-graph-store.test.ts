import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  BookGraphStore,
  COMMUNITY_UPDATE_CHAPTERS,
  storageKeyOf,
} from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import type { CooccurrenceTurn } from '@dsh-novel/server/services/tts/graph/cooccurrence.js'
import type { EntityConstraint, ResolvedEntity } from '@dsh-novel/server/services/tts/planner/types.js'
import { makeTempDir } from '../../../../temp-dir.js'
import { must } from '../../../../support/fixture.js'

/** 一个独立数据根 + 一张新图谱：用例只关心图的内容，不关心目录名。 */
async function freshGraph(): Promise<{ dir: string; store: BookGraphStore }> {
  const dir = await makeTempDir('novel-graph-')
  return { dir, store: new BookGraphStore(dir) }
}

/**
 * 角色图谱持久化：跨源书身份 → 一条磁盘记录；弱身份按 bookKey 局部哈希、永不跨源焊死；
 * 约束 append-only 且超 500 条压缩、user 约束一条不丢；坏 JSON 隔离为 `.corrupt.<ts>` 后回干净图，
 * 绝不向上炸断听书。
 */

function entityOf(entityId: string, over: Partial<ResolvedEntity> = {}): ResolvedEntity {
  return {
    entityId,
    displayName: entityId.replace(/^global:/, ''),
    aliases: [entityId],
    namespace: entityId.startsWith('ch') ? 'chapter' : 'global',
    mentionCount: 1,
    dialogueCount: 1,
    genderScore: 0,
    ageHint: 'unknown',
    ...over,
  }
}

function constraintOf(id: string, over: Partial<EntityConstraint> = {}): EntityConstraint {
  return {
    id,
    kind: 'alias',
    a: 'global:甲',
    b: 'global:乙',
    source: 'rule',
    weight: 1,
    createdAt: 1,
    ...over,
  }
}

describe('storageKeyOf：强身份跨源共享、弱身份局部建账', () => {
  it('强身份用 identity.key（64 位 hex），与 bookKey 无关', () => {
    const identity = identityOf('斗破苍穹', '天蚕土豆')
    expect(identity.key).toMatch(/^[0-9a-f]{64}$/)
    expect(storageKeyOf(identity, 'https://a.example/book/1')).toBe(identity.key)
    expect(storageKeyOf(identity, 'https://b.example/book/9')).toBe(identity.key)
  })

  it('弱身份（作者佚名）按 bookKey 哈希成 book-<16 hex>，不同来源不焊死', () => {
    const identity = identityOf('无主之书', '佚名')
    expect(identity.key).toBeNull()
    const first = storageKeyOf(identity, 'https://a.example/book/1')
    const second = storageKeyOf(identity, 'https://b.example/book/1')
    expect(first).toMatch(/^book-[0-9a-f]{16}$/)
    expect(second).toMatch(/^book-[0-9a-f]{16}$/)
    expect(first).not.toBe(second)
    expect(storageKeyOf(identity, 'https://a.example/book/1')).toBe(first)
  })
})

describe('findTitleRewriteCandidates：同作者改名只提示、不合并', () => {
  it('书名归一后存在包含关系 → 返回候选；异作者 / 无关书名不返回', async () => {
    const { store } = await freshGraph()
    const base = identityOf('选角之书', '某作者')
    const sequel = identityOf('选角之书 番外', '某作者')
    const otherAuthor = identityOf('选角之书 二', '另一个人')
    const unrelated = identityOf('完全无关', '某作者')
    await store.loadOrCreate(base, 'https://a.example/book/1')
    await store.loadOrCreate(sequel, 'https://a.example/book/2')
    await store.loadOrCreate(otherAuthor, 'https://a.example/book/3')
    await store.loadOrCreate(unrelated, 'https://a.example/book/4')

    const found = await store.findTitleRewriteCandidates(base)
    expect(found.map((candidate) => candidate.title)).toEqual(['选角之书 番外'])
    // 只提示：两本书仍是两条独立身份 / 两张独立图谱
    expect(found[0]?.storageKey).toBe(storageKeyOf(sequel, 'https://a.example/book/2'))
    expect(found[0]?.storageKey).not.toBe(storageKeyOf(base, 'https://a.example/book/1'))
  })

  it('新实例从磁盘扫描（不依赖内存缓存）；弱身份不参与', async () => {
    const dir = await makeTempDir('novel-graph-')
    const writer = new BookGraphStore(dir)
    const base = identityOf('长夜行', '某作者')
    const sequel = identityOf('长夜行 续', '某作者')
    // 空图不落盘：先挂上身份，再写一笔让两位候选都进磁盘（真实听书至少会记一章实体）。
    const baseKey = storageKeyOf(base, 'https://a.example/book/1')
    const sequelKey = storageKeyOf(sequel, 'https://a.example/book/2')
    await writer.loadOrCreate(base, 'https://a.example/book/1')
    await writer.loadOrCreate(sequel, 'https://a.example/book/2')
    await writer.recordChapterEntities(baseKey, [])
    await writer.recordChapterEntities(sequelKey, [])

    const reader = new BookGraphStore(dir)
    expect((await reader.findTitleRewriteCandidates(base)).map((candidate) => candidate.title)).toEqual(['长夜行 续'])

    const weak = identityOf('无主之书', '佚名')
    const weakKey = storageKeyOf(weak, 'https://a.example/book/weak')
    await writer.loadOrCreate(weak, 'https://a.example/book/weak')
    await writer.recordChapterEntities(weakKey, [])
    expect(await writer.findTitleRewriteCandidates(weak)).toEqual([])
  })

  it('坏文件只跳过该条，不影响其它候选返回', async () => {
    const { dir, store } = await freshGraph()
    const base = identityOf('长夜行', '某作者')
    const sequel = identityOf('长夜行 续', '某作者')
    await store.loadOrCreate(base, 'https://a.example/book/1')
    await store.loadOrCreate(sequel, 'https://a.example/book/2')
    await store.recordChapterEntities(storageKeyOf(base, 'https://a.example/book/1'), [])
    await store.recordChapterEntities(storageKeyOf(sequel, 'https://a.example/book/2'), [])
    await fs.writeFile(path.join(dir, 'tts-graph', `${'0'.repeat(64)}.json`), '{broken', 'utf8')

    expect((await store.findTitleRewriteCandidates(base)).map((candidate) => candidate.title)).toEqual(['长夜行 续'])
  })
})

describe('BookGraphStore · 读写与合并', () => {
  it('loadOrCreate 给干净首图，并原子落到 tts-graph/<identityKey>.json', async () => {
    const { dir, store } = await freshGraph()
    const identity = identityOf('长夜行', '某作者')
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record).toMatchObject({
      schemaVersion: 1,
      storageKey: identity.key,
      graphRevision: 0,
      entities: {},
      constraints: [],
    })
    expect(record.identity).toEqual(identity)

    await store.recordChapterEntities(record.storageKey, [
      entityOf('global:苏晴', { mentionCount: 4, dialogueCount: 3, genderScore: 1 }),
    ])
    const file = path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`)
    const disk = JSON.parse(await fs.readFile(file, 'utf8')) as {
      schemaVersion: number
      entities: Record<string, { mentionCount: number; dialogueCount: number; roleTier: string }>
    }
    expect(disk.schemaVersion).toBe(1)
    const stored = disk.entities['global:苏晴']
    expect(stored).toMatchObject({ mentionCount: 4, dialogueCount: 3 })
    // 只有 1 个角色：它拿 MAIN 槽（主角保护的第一层）
    expect(stored?.roleTier).toBe('main')
  })

  it('同书两章累积 mentionCount / dialogueCount，别名并集，roleTier 按全局历史排位', async () => {
    const { dir, store } = await freshGraph()
    const identity = identityOf('长夜行', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')

    await store.recordChapterEntities(key, [
      entityOf('global:苏晴', { aliases: ['苏晴', '苏姑娘'], mentionCount: 3, dialogueCount: 2, genderScore: 1 }),
      entityOf('global:林远', { mentionCount: 5, dialogueCount: 1, genderScore: -1 }),
      entityOf('ch1:黑衣人', { mentionCount: 2, dialogueCount: 2 }),
    ])
    const merged = await store.recordChapterEntities(key, [
      entityOf('global:苏晴', { aliases: ['苏晴', '晴儿'], mentionCount: 4, dialogueCount: 3, genderScore: 1 }),
    ])
    expect(merged.entities['global:苏晴']).toMatchObject({
      mentionCount: 7,
      dialogueCount: 5,
      genderScore: 1,
      roleTier: 'main',
    })
    expect([...(merged.entities['global:苏晴']?.aliases ?? [])].sort()).toEqual([...['苏晴', '苏姑娘', '晴儿']].sort())
    // 全局历史里 mentionCount 最高的前 3 名进 MAIN；章内临时角色落 EXTRA
    expect(merged.entities['global:林远']?.roleTier).toBe('main')
    expect(merged.entities['ch1:黑衣人']?.roleTier).toBe('extra')

    const reloaded = await new BookGraphStore(dir).loadOrCreate(identity, 'https://a.example/book/1')
    expect(reloaded.entities['global:苏晴']?.mentionCount).toBe(7)
  })

  it('无新性别线索（genderScore=0）的后续章节不稀释已有非零性别先验', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('不稀释之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')

    await store.recordChapterEntities(
      key,
      [entityOf('global:苏晴', { mentionCount: 2, dialogueCount: 1, genderScore: 1 })],
      [],
      [],
      {
        index: 1,
        textHash: 'ch1',
      },
    )
    const after = await store.recordChapterEntities(
      key,
      [entityOf('global:苏晴', { mentionCount: 10, dialogueCount: 5, genderScore: 0 })],
      [],
      [],
      {
        index: 2,
        textHash: 'ch2',
      },
    )
    expect(after.entities['global:苏晴']?.genderScore).toBe(1)
  })

  it('男女线索正好抵消也按证据条数稀释旧方向，不折叠成「本章没有线索」', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('抵消之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')

    await store.recordChapterEntities(
      key,
      [
        entityOf('global:苏晴', {
          mentionCount: 1,
          dialogueCount: 1,
          genderScore: 1,
          ruleGenderScore: 1,
          ruleGenderMentions: 1,
        }),
      ],
      [],
      [],
      { index: 1, textHash: 'ch1' },
    )
    const after = await store.recordChapterEntities(
      key,
      [
        entityOf('global:苏晴', {
          mentionCount: 10,
          dialogueCount: 5,
          genderScore: 0,
          ruleGenderScore: 0,
          ruleGenderMentions: 10,
        }),
      ],
      [],
      [],
      { index: 2, textHash: 'ch2' },
    )
    expect(after.entities['global:苏晴']?.genderScore).toBeCloseTo(1 / 11, 6)
    expect(after.entities['global:苏晴']?.genderMentions).toBe(11)
  })

  it('投影期的性别覆盖不写进累积分：落库只认 ruleGenderScore', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('覆盖不落库之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')

    await store.recordChapterEntities(
      key,
      [
        entityOf('global:苏晴', {
          mentionCount: 2,
          dialogueCount: 1,
          genderScore: 100,
          ruleGenderScore: 0,
        }),
      ],
      [],
      [],
      { index: 1, textHash: 'ch1' },
    )
    const after = await store.recordChapterEntities(
      key,
      [
        entityOf('global:苏晴', {
          mentionCount: 3,
          dialogueCount: 1,
          genderScore: -100,
          ruleGenderScore: -1,
        }),
      ],
      [],
      [],
      { index: 2, textHash: 'ch2' },
    )
    // 覆盖（±100）只是投影读数，不能变成图谱累积分；删掉约束后这里仍是纯规则线索。
    expect(after.entities['global:苏晴']?.genderScore).toBe(-1)
  })

  it('串行写队列：并发 record 不会丢更新', async () => {
    const { dir, store } = await freshGraph()
    const identity = identityOf('并发之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    await Promise.all([
      store.recordChapterEntities(key, [entityOf('global:甲', { mentionCount: 2 })]),
      store.recordChapterEntities(key, [entityOf('global:乙', { mentionCount: 3 })]),
      store.recordChapterEntities(key, [entityOf('global:丙', { mentionCount: 4 })]),
    ])
    const reloaded = await new BookGraphStore(dir).loadOrCreate(identity, 'https://a.example/book/1')
    expect(Object.keys(reloaded.entities).sort()).toEqual(['global:丙', 'global:乙', 'global:甲'])
    expect(reloaded.entities['global:甲']?.mentionCount).toBe(2)
  })

  it('updateCastingPrefs / appendConstraint / removeConstraint 都递增 graphRevision 并落盘', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('偏好之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const base = await store.loadOrCreate(identity, 'https://a.example/book/1')

    const pref = await store.updateCastingPrefs(key, { narratorVoiceId: '白桦', preferredMode: 'multi' })
    expect(pref.narratorVoiceId).toBe('白桦')
    expect(pref.preferredMode).toBe('multi')
    expect(pref.graphRevision).toBe(base.graphRevision + 1)

    const added = store.appendConstraint(key, constraintOf('c1', { source: 'user', weight: Number.POSITIVE_INFINITY }))
    await added
    const withConstraint = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(withConstraint.graphRevision).toBe(pref.graphRevision + 1)
    expect(withConstraint.constraints).toHaveLength(1)
    // JSON 里 Infinity 会被写成 null；读口按 source='user' 恢复，不把权重静默折成 0
    expect(withConstraint.constraints[0]?.weight).toBe(Number.POSITIVE_INFINITY)

    const removed = await store.removeConstraint(key, 'c1')
    expect(removed.constraints).toEqual([])
    expect(removed.graphRevision).toBe(withConstraint.graphRevision + 1)
    // 删不存在的约束不动 revision
    const same = await store.removeConstraint(key, 'missing')
    expect(same.graphRevision).toBe(removed.graphRevision)
  })

  it('appendDirectorConstraints：只写 director/10、不动 graphRevision、user 同 id 原样保留', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('导演之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const user = await store.appendConstraint(
      key,
      constraintOf('same', {
        kind: 'speaker-override',
        a: 'global:林三',
        value: 'global:林三',
        source: 'user',
        weight: Number.POSITIVE_INFINITY,
      }),
    )
    const revision = user.graphRevision

    const withDirector = await store.appendDirectorConstraints(key, [
      // 调用方就算递了 user 权重，这一格也只落 director/10
      constraintOf('d1', {
        kind: 'alias',
        a: 'global:林三',
        b: 'global:三哥',
        source: 'user',
        weight: Number.POSITIVE_INFINITY,
      }),
      constraintOf('same', {
        kind: 'speaker-override',
        a: 'global:苏晴',
        value: 'global:苏晴',
        source: 'director',
        weight: 10,
      }),
    ])
    expect(withDirector.graphRevision, '导演补丁是用户可撤销的顾问层，不换计划键').toBe(revision)
    const director = must(
      withDirector.constraints.find((c) => c.id === 'd1'),
      '导演别名',
    )
    expect(director).toMatchObject({ source: 'director', weight: 10 })
    const kept = must(
      withDirector.constraints.find((c) => c.id === 'same'),
      '用户约束',
    )
    expect(kept).toMatchObject({ source: 'user', weight: Number.POSITIVE_INFINITY, a: 'global:林三' })

    // 同 id 再来只会更新导演那一条；用户那条永不覆盖
    const again = await store.appendDirectorConstraints(key, [
      constraintOf('d1', {
        kind: 'alias',
        a: 'global:林三',
        b: 'global:三哥',
        source: 'director',
        weight: 10,
        createdAt: 2,
      }),
    ])
    expect(again.constraints.filter((c) => c.id === 'd1')).toHaveLength(1)
    expect(again.constraints.find((c) => c.id === 'd1')?.createdAt).toBe(2)
  })

  it('applyDirectorBatch：实体与约束同批原子写入且 graphRevision 只 +1；写盘失败不污染内存缓存', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('批写之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const initial = await store.loadOrCreate(identity, 'https://a.example/book/1')

    const updated = await store.applyDirectorBatch(
      key,
      {
        entities: [entityOf('global:药老')],
        constraints: [constraintOf('d1', { kind: 'exclude-entity', a: 'global:广场', source: 'director', weight: 10 })],
      },
      { bumpRevision: true },
    )
    expect(updated.graphRevision).toBe(initial.graphRevision + 1)
    expect(updated.entities['global:药老']).toBeDefined()
    expect(updated.constraints.some((c) => c.id === 'd1')).toBe(true)

    const spy = vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(new Error('disk full'))
    try {
      await expect(
        store.applyDirectorBatch(
          key,
          {
            entities: [entityOf('global:幽灵')],
            constraints: [
              constraintOf('d2', { kind: 'exclude-entity', a: 'global:茶馆', source: 'director', weight: 10 }),
            ],
          },
          { bumpRevision: true },
        ),
      ).rejects.toThrow('disk full')
    } finally {
      spy.mockRestore()
    }
    const afterFail = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(afterFail.graphRevision).toBe(updated.graphRevision)
    expect(afterFail.entities['global:幽灵']).toBeUndefined()
    expect(afterFail.constraints.some((c) => c.id === 'd2')).toBe(false)
  })

  it('deleteGraph 删文件并清内存缓存：再读回干净图', async () => {
    const { dir, store } = await freshGraph()
    const identity = identityOf('待删之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    await store.recordChapterEntities(key, [entityOf('global:甲')])
    await store.deleteGraph(key)
    await expect(fs.access(path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`))).rejects.toThrow()
    const fresh = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(fresh.entities).toEqual({})
  })
})

describe('BookGraphStore · 约束压缩（>500 条且 user 一条不丢）', () => {
  it('600 条 rule + 3 条 user → 保留全部 user 与最新 rule，总数不超 500', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('约束之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    await store.loadOrCreate(identity, 'https://a.example/book/1')
    const rules = Array.from({ length: 600 }, (_, index) => constraintOf(`r${index}`, { createdAt: index, weight: 1 }))
    const users = Array.from({ length: 3 }, (_, index) =>
      constraintOf(`u${index}`, { source: 'user', weight: Number.POSITIVE_INFINITY, createdAt: 10_000 + index }),
    )
    const record = await store.recordChapterEntities(key, [], [...rules, ...users])
    expect(record.constraints.length).toBe(500)
    const ids = new Set(record.constraints.map((c) => c.id))
    for (const user of users) expect(ids.has(user.id), `user 约束必须保留：${user.id}`).toBe(true)
    // 最老的 rule 被压掉，最新的 rule 还在
    expect(ids.has('r0')).toBe(false)
    expect(ids.has('r599')).toBe(true)
  })

  it('user 约束超过 500 条时全数保留（压缩只裁低优先级）', async () => {
    const { store } = await freshGraph()
    const identity = identityOf('纠错之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    await store.loadOrCreate(identity, 'https://a.example/book/1')
    const users = Array.from({ length: 505 }, (_, index) =>
      constraintOf(`u${index}`, { source: 'user', weight: Number.POSITIVE_INFINITY, createdAt: index }),
    )
    const record = await store.recordChapterEntities(key, [], users)
    expect(record.constraints).toHaveLength(505)
  })
})

describe('BookGraphStore · 坏文件自愈', () => {
  it('JSON 坏掉：重命名 .corrupt.<ts> 并回干净图，绝不抛出', async () => {
    const dir = await makeTempDir('novel-graph-')
    const identity = identityOf('坏文件之书', '某作者')
    const file = path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{"schemaVersion":1,"entities":', 'utf8')

    const store = new BookGraphStore(dir)
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record).toMatchObject({ schemaVersion: 1, graphRevision: 0, entities: {}, constraints: [] })
    await expect(fs.access(file)).rejects.toThrow()
    const files = await fs.readdir(path.dirname(file))
    expect(files.some((name) => /\.corrupt\.\d+$/.test(name))).toBe(true)
  })

  it('schemaVersion 认不出：同样隔离（不把未来格式当现状读）', async () => {
    const dir = await makeTempDir('novel-graph-')
    const identity = identityOf('未来之书', '某作者')
    const file = path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 99, entities: { x: {} } }), 'utf8')
    const store = new BookGraphStore(dir)
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities).toEqual({})
    const files = await fs.readdir(path.dirname(file))
    expect(files.some((name) => /\.corrupt\.\d+$/.test(name))).toBe(true)
  })

  it('IO 读失败不把空图落盘覆盖真数据：读口兜底空图，写口如实抛', async () => {
    const dir = await makeTempDir('novel-graph-')
    const identity = identityOf('读取失败之书', '某作者')
    const file = path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`)
    // 目录占住文件路径：readFile 报 EISDIR/EPERM（不是 ENOENT），模拟磁盘读失败而不是「没有这张图」
    await fs.mkdir(file, { recursive: true })
    const store = new BookGraphStore(dir)
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities).toEqual({})
    expect(record.graphRevision).toBe(0)
    // 空图没有被缓存成「真图」，更没有被写回覆盖磁盘
    expect((await fs.stat(file)).isDirectory()).toBe(true)
    await expect(store.recordChapterEntities(must(identity.key, 'key'), [entityOf('global:甲')])).rejects.toBeTruthy()
  })
})

describe('BookGraphStore · 身份换轨迁移（改书名 / 作者）', () => {
  it('约束、音色锁与偏好随身份搬到新键；旧文件在无其它引用时删除', async () => {
    const dir = await makeTempDir('novel-graph-migrate-')
    const store = new BookGraphStore(dir)
    const oldIdentity = identityOf('旧名之书', '某作者')
    const newIdentity = identityOf('新名之书', '某作者')
    const oldKey = storageKeyOf(oldIdentity, 'https://a/1')
    const newKey = storageKeyOf(newIdentity, 'https://a/1')
    await store.recordChapterEntities(oldKey, [entityOf('global:苏晴')])
    await store.setEntityVoiceLock(oldKey, 'global:苏晴', 'http:e', 'v1')
    await store.updateCastingPrefs(oldKey, { narratorVoiceId: 'v9' })
    await store.appendConstraint(oldKey, constraintOf('c1', { source: 'user' }))

    await store.migrateIdentity({
      fromStorageKey: oldKey,
      toStorageKey: newKey,
      targetIdentity: newIdentity,
      shouldDropSource: () => true,
    })

    const migrated = await new BookGraphStore(dir).loadOrCreate(newIdentity, 'https://a/1')
    expect(migrated.identity.title).toBe('新名之书')
    expect(migrated.narratorVoiceId).toBe('v9')
    expect(migrated.constraints.map((c) => c.id)).toContain('c1')
    expect(migrated.entities['global:苏晴']?.lockedVoicesByEngine).toEqual({ 'http:e': 'v1' })
    await expect(fs.access(store.fileOf(newKey))).resolves.toBeUndefined()
    await expect(fs.access(store.fileOf(oldKey))).rejects.toThrow()
  })

  it('目标键已有图谱：约束按 id 并集、目标锁优先；旧文件保留（可能仍被共享）', async () => {
    const dir = await makeTempDir('novel-graph-migrate-')
    const store = new BookGraphStore(dir)
    const oldIdentity = identityOf('改名之书', '某作者')
    const newIdentity = identityOf('正名之书', '某作者')
    const oldKey = storageKeyOf(oldIdentity, 'https://a/1')
    const newKey = storageKeyOf(newIdentity, 'https://a/2')
    await store.recordChapterEntities(oldKey, [entityOf('global:苏晴')])
    await store.recordChapterEntities(newKey, [entityOf('global:苏晴')])
    await store.setEntityVoiceLock(oldKey, 'global:苏晴', 'e', 'old-voice')
    await store.setEntityVoiceLock(newKey, 'global:苏晴', 'e', 'new-voice')
    await store.appendConstraint(oldKey, constraintOf('c-old', { source: 'user' }))
    await store.appendConstraint(newKey, constraintOf('c-new', { source: 'user' }))

    await store.migrateIdentity({
      fromStorageKey: oldKey,
      toStorageKey: newKey,
      targetIdentity: newIdentity,
      shouldDropSource: () => false,
    })

    const target = await store.loadOrCreate(newIdentity, 'https://a/2')
    expect(target.constraints.map((c) => c.id).sort()).toEqual(['c-new', 'c-old'])
    expect(target.entities['global:苏晴']?.lockedVoicesByEngine).toEqual({ e: 'new-voice' })
    await expect(fs.access(store.fileOf(oldKey))).resolves.toBeUndefined()
  })

  it('目标写盘失败：不把半合并状态留在缓存，旧文件保留', async () => {
    const dir = await makeTempDir('novel-graph-migrate-fail-')
    const store = new BookGraphStore(dir)
    const oldIdentity = identityOf('迁移失败旧名', '某作者')
    const newIdentity = identityOf('迁移失败正名', '某作者')
    const oldKey = storageKeyOf(oldIdentity, 'https://a/1')
    const newKey = storageKeyOf(newIdentity, 'https://a/1')
    await store.recordChapterEntities(oldKey, [entityOf('global:苏晴')])
    await store.appendConstraint(oldKey, constraintOf('c-old', { source: 'user' }))

    const persistSpy = vi
      .spyOn(BookGraphStore.prototype as unknown as { persist: () => Promise<void> }, 'persist')
      .mockRejectedValueOnce(new Error('disk full'))
    try {
      await expect(
        store.migrateIdentity({
          fromStorageKey: oldKey,
          toStorageKey: newKey,
          targetIdentity: newIdentity,
          shouldDropSource: () => true,
        }),
      ).rejects.toThrow('disk full')

      const target = await store.loadOrCreate(newIdentity, 'https://a/1')
      expect(target.entities['global:苏晴']).toBeUndefined()
      expect(target.constraints).toEqual([])
      await expect(fs.access(store.fileOf(oldKey))).resolves.toBeUndefined()
    } finally {
      persistSpy.mockRestore()
    }
  })
})

describe('BookGraphStore · 共现图、PageRank 定档与后台社团划分', () => {
  function dialogue(paragraphIndex: number, speakerEntityId: string): CooccurrenceTurn {
    return { paragraphIndex, speakerEntityId, kind: 'dialogue' }
  }

  it('recordChapterEntities 累积共现边：同段与跨段相邻各记一次，旁白不参与', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('共现之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    await store.recordChapterEntities(
      key,
      [entityOf('global:a'), entityOf('global:b')],
      [],
      [
        dialogue(0, 'global:a'),
        dialogue(0, 'global:b'),
        dialogue(1, 'global:a'),
        { paragraphIndex: 1, speakerEntityId: '__narrator__', kind: 'narration' },
      ],
    )
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.cooccurrence).toEqual([{ a: 'global:a', b: 'global:b', weight: 2 }])
  })

  it('单章话多的新反派挤不掉全书提及高的主角：PageRank 与 mentionCount 共同定 MAIN', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('定档之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const turns: CooccurrenceTurn[] = []
    for (let paragraph = 0; paragraph < 12; paragraph += 1) {
      turns.push(dialogue(paragraph, 'global:反派'))
      turns.push(dialogue(paragraph, paragraph % 2 === 0 ? 'global:配角甲' : 'global:配角乙'))
    }
    turns.push(dialogue(13, 'global:主角'))
    turns.push(dialogue(13, 'global:配角甲'))
    await store.recordChapterEntities(
      key,
      [
        entityOf('global:主角', { mentionCount: 1000, dialogueCount: 1, genderScore: -1 }),
        entityOf('global:反派', { mentionCount: 3, dialogueCount: 20, genderScore: -1 }),
        entityOf('global:配角甲', { mentionCount: 20, dialogueCount: 5 }),
        entityOf('global:配角乙', { mentionCount: 15, dialogueCount: 5 }),
      ],
      [],
      turns,
    )
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities['global:主角']?.roleTier, '主角保护：中心度低也不出 MAIN').toBe('main')
    expect(record.entities['global:反派']?.roleTier, '高活跃反派可进 MAIN').toBe('main')
    expect(Object.values(record.entities).filter((entity) => entity.roleTier === 'main')).toHaveLength(3)
  })

  it('累计不足 5 章不划分社团；第 5 章只在返回后排后台任务，flush 后才落 communityId', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('社团之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const turns = [
      dialogue(0, 'global:a'),
      dialogue(0, 'global:b'),
      dialogue(1, 'global:a'),
      dialogue(1, 'global:b'),
      dialogue(2, 'global:a'),
      dialogue(2, 'global:b'),
      dialogue(3, 'global:c'),
      dialogue(3, 'global:d'),
      dialogue(4, 'global:c'),
      dialogue(4, 'global:d'),
      dialogue(5, 'global:c'),
      dialogue(5, 'global:d'),
      dialogue(6, 'global:a'),
      dialogue(6, 'global:c'),
    ]
    const entities = [entityOf('global:a'), entityOf('global:b'), entityOf('global:c'), entityOf('global:d')]
    for (let chapter = 0; chapter < 4; chapter += 1) {
      await store.recordChapterEntities(key, entities, [], turns)
      const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
      expect(record.entities['global:a']?.communityId, `第 ${chapter + 1} 章不该划分`).toBeUndefined()
      expect(record.pendingCommunityChapters).toBe(chapter + 1)
    }
    await store.recordChapterEntities(key, entities, [], turns)
    const hot = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(hot.entities['global:a']?.communityId, '热路径返回时聚类还没跑').toBeUndefined()
    await store.flushCommunityJobs()
    const clustered = await store.loadOrCreate(identity, 'https://a.example/book/1')
    const communityOf = (id: string): number | undefined => clustered.entities[id]?.communityId
    expect(communityOf('global:a')).toBeTypeOf('number')
    expect(communityOf('global:a')).toBe(communityOf('global:b'))
    expect(communityOf('global:c')).toBe(communityOf('global:d'))
    expect(communityOf('global:a')).not.toBe(communityOf('global:c'))
    expect(clustered.pendingCommunityChapters).toBe(0)

    const reloaded = await new BookGraphStore(dir).loadOrCreate(identity, 'https://a.example/book/1')
    expect(reloaded.entities['global:a']?.communityId).toBe(communityOf('global:a'))
  })

  it('社团回写失败：缓存保留待重算章数与旧社团，下一次累计再重试', async () => {
    const dir = await makeTempDir('novel-graph-community-fail-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('社团回写失败之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const entities = [entityOf('global:a'), entityOf('global:b'), entityOf('global:c'), entityOf('global:d')]
    const turns = [
      dialogue(0, 'global:a'),
      dialogue(0, 'global:b'),
      dialogue(1, 'global:a'),
      dialogue(1, 'global:b'),
      dialogue(2, 'global:c'),
      dialogue(2, 'global:d'),
      dialogue(3, 'global:c'),
      dialogue(3, 'global:d'),
    ]
    for (let chapter = 0; chapter < COMMUNITY_UPDATE_CHAPTERS; chapter += 1) {
      await store.recordChapterEntities(key, entities, [], turns)
    }
    const persistSpy = vi
      .spyOn(BookGraphStore.prototype as unknown as { persist: () => Promise<void> }, 'persist')
      .mockRejectedValueOnce(new Error('disk full'))
    try {
      await store.flushCommunityJobs()
      const failed = await store.loadOrCreate(identity, 'https://a.example/book/1')
      expect(failed.pendingCommunityChapters).toBe(COMMUNITY_UPDATE_CHAPTERS)
      expect(failed.entities['global:a']?.communityId).toBeUndefined()

      await store.recordChapterEntities(key, entities, [], turns)
      await store.flushCommunityJobs()
      const retried = await store.loadOrCreate(identity, 'https://a.example/book/1')
      expect(retried.pendingCommunityChapters).toBe(0)
      expect(retried.entities['global:a']?.communityId).toBeTypeOf('number')
    } finally {
      persistSpy.mockRestore()
    }
  })

  it('dispose 后已排程的社团任务不再回写：旧实例不覆盖同数据根的新实例', async () => {
    const dir = await makeTempDir('novel-graph-dispose-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('卸载之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const turns = [dialogue(0, 'global:a'), dialogue(0, 'global:b')]
    const entities = [entityOf('global:a'), entityOf('global:b')]
    for (let chapter = 0; chapter < COMMUNITY_UPDATE_CHAPTERS; chapter += 1) {
      await store.recordChapterEntities(key, entities, [], turns)
    }
    // 最后一次返回时后台任务已排程；卸载闸落下后再 flush，只允许它空转
    store.dispose()
    await store.flushCommunityJobs()
    const onDisk = JSON.parse(await fs.readFile(store.fileOf(key), 'utf8')) as {
      pendingCommunityChapters?: number
      entities: Record<string, { communityId?: number }>
    }
    expect(onDisk.pendingCommunityChapters).toBe(COMMUNITY_UPDATE_CHAPTERS)
    expect(Object.values(onDisk.entities).every((entity) => entity.communityId === undefined)).toBe(true)
  })

  it('章内临时角色不进 MAIN、也没有社区号', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('临时之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    for (let chapter = 0; chapter < 5; chapter += 1) {
      await store.recordChapterEntities(
        key,
        [entityOf('global:甲'), entityOf('global:乙'), entityOf('ch1:黑衣人')],
        [],
        [dialogue(0, 'global:甲'), dialogue(0, 'global:乙'), dialogue(1, 'ch1:黑衣人')],
      )
    }
    await store.flushCommunityJobs()
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities['ch1:黑衣人']?.roleTier).toBe('extra')
    expect(record.entities['ch1:黑衣人']?.communityId).toBeUndefined()
  })

  it('同一章重复记录不翻倍：提及 / 共现按章去重，pending 只算一次', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('去重之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const chapter = { index: 0, textHash: 'hash-0' }
    const entities = [entityOf('global:a'), entityOf('global:b', { mentionCount: 2 })]
    const turns = [dialogue(0, 'global:a'), dialogue(0, 'global:b')]
    await store.recordChapterEntities(key, entities, [], turns, chapter)
    await store.recordChapterEntities(key, entities, [], turns, chapter)
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities['global:b']?.mentionCount).toBe(2)
    expect(record.cooccurrence).toEqual([{ a: 'global:a', b: 'global:b', weight: 1 }])
    expect(record.pendingCommunityChapters).toBe(1)
  })

  it('同一章换了正文哈希 → 当作新记录继续累计', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('改稿之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const entities = [entityOf('global:a'), entityOf('global:b')]
    const turns = [dialogue(0, 'global:a'), dialogue(0, 'global:b')]
    await store.recordChapterEntities(key, entities, [], turns, { index: 0, textHash: 'v1' })
    await store.recordChapterEntities(key, entities, [], turns, { index: 0, textHash: 'v2' })
    const record = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(record.entities['global:a']?.mentionCount).toBe(2)
    expect(record.cooccurrence?.[0]?.weight).toBe(2)
    expect(record.pendingCommunityChapters).toBe(2)
  })

  it('5 次重复同一章不触发社团；5 个不同章才触发', async () => {
    const dir = await makeTempDir('novel-graph-s5-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('按章计数之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')
    const entities = [entityOf('global:a'), entityOf('global:b'), entityOf('global:c'), entityOf('global:d')]
    const turns = [
      dialogue(0, 'global:a'),
      dialogue(0, 'global:b'),
      dialogue(1, 'global:a'),
      dialogue(1, 'global:b'),
      dialogue(2, 'global:c'),
      dialogue(2, 'global:d'),
      dialogue(3, 'global:c'),
      dialogue(3, 'global:d'),
      dialogue(4, 'global:a'),
      dialogue(4, 'global:c'),
    ]
    for (let repeat = 0; repeat < 5; repeat += 1) {
      await store.recordChapterEntities(key, entities, [], turns, { index: 0, textHash: 'h0' })
    }
    await store.flushCommunityJobs()
    const repeated = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(repeated.entities['global:a']?.communityId, '同一章重复 5 次不算 5 章').toBeUndefined()
    expect(repeated.pendingCommunityChapters).toBe(1)

    for (let chapter = 1; chapter < 5; chapter += 1) {
      await store.recordChapterEntities(key, entities, [], turns, { index: chapter, textHash: `h${chapter}` })
    }
    await store.flushCommunityJobs()
    const clustered = await store.loadOrCreate(identity, 'https://a.example/book/1')
    expect(clustered.entities['global:a']?.communityId).toBeTypeOf('number')
    expect(clustered.pendingCommunityChapters).toBe(0)
  })

  it('原型污染键名被拒绝；deleteGraph 与排队的社团刷新竞态不会复活文件', async () => {
    const dir = await makeTempDir('novel-graph-sec-')
    const store = new BookGraphStore(dir)
    const identity = identityOf('安全之书', '某作者')
    const key = storageKeyOf(identity, 'https://a.example/book/1')

    await store.recordChapterEntities(key, [entityOf('global:a')])
    const afterEntityLock = await store.setEntityVoiceLock(key, '__proto__', 'e1', 'v1')
    expect(Object.hasOwn(afterEntityLock.entities, '__proto__')).toBe(false)
    expect(Object.hasOwn(Object.prototype, 'e1')).toBe(false)
    const afterEngineLock = await store.setEntityVoiceLock(key, 'global:a', 'constructor', 'v1')
    expect(Object.hasOwn(afterEngineLock.entities['global:a']?.lockedVoicesByEngine ?? {}, 'constructor')).toBe(false)

    const entities = [entityOf('global:a'), entityOf('global:b'), entityOf('global:c'), entityOf('global:d')]
    const turns = [
      dialogue(0, 'global:a'),
      dialogue(0, 'global:b'),
      dialogue(1, 'global:c'),
      dialogue(1, 'global:d'),
      dialogue(2, 'global:a'),
      dialogue(2, 'global:c'),
    ]
    for (let chapter = 0; chapter < 5; chapter += 1) {
      await store.recordChapterEntities(key, entities, [], turns, { index: chapter, textHash: `d${chapter}` })
    }
    await store.deleteGraph(key)
    await store.flushCommunityJobs()

    const file = path.join(dir, 'tts-graph', `${key}.json`)
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('旧旁白与角色锁仅由第一个匹配的目录认领，跨模型修改和清除互不影响', async () => {
  const { dir, store } = await freshGraph()
  const identity = identityOf('旧音色', '旧作者')
  const book = 'legacy'
  const key = storageKeyOf(identity, book)
  const id = 'global:小明'
  await store.loadOrCreate(identity, book)
  await store.recordChapterEntities(key, [entityOf(id)])
  await store.updateCastingPrefs(key, { narratorVoiceId: 'n' })
  await store.setEntityVoiceLock(key, id, 'service', 'v')
  const miss = await store.loadCasting(identity, book, 'service', 'B', [{ id: 'other' }])
  expect(miss.narratorVoiceId).toBe('n')
  const voices = [{ id: 'n' }, { id: 'v' }]
  const first = await store.loadCasting(identity, book, 'service', 'A', voices)
  expect(first.entities[id]?.lockedVoicesByEngine).toEqual({ A: 'v' })
  expect(first.narratorVoicesByEngine).toEqual({ A: 'n' })
  const again = await new BookGraphStore(dir).loadCasting(identity, book, 'service', 'B', voices)
  expect(again.graphRevision).toBe(first.graphRevision)
  expect(again.entities[id]?.lockedVoicesByEngine).toEqual({ A: 'v' })
  await store.updateCastingPrefs(key, { voiceScope: 'B', narratorVoiceId: 'n2' })
  await store.setEntityVoiceLock(key, id, 'B', 'v2')
  await store.updateCastingPrefs(key, { voiceScope: 'A', narratorVoiceId: '' })
  await store.setEntityVoiceLock(key, id, 'A', null)
  const last = await new BookGraphStore(dir).loadCasting(identity, book, 'service', 'A', voices)
  expect(last.narratorVoicesByEngine).toEqual({ B: 'n2' })
  expect(last.entities[id]?.lockedVoicesByEngine).toEqual({ B: 'v2' })
})

it('分引擎旁白表过滤后一条不剩：不建空键，免得读成「有分引擎记录但本目录没选」', async () => {
  const dir = await makeTempDir('novel-graph-')
  const identity = identityOf('空表之书', '某作者')
  const file = path.join(dir, 'tts-graph', `${must(identity.key, 'identity key')}.json`)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(
    file,
    JSON.stringify({ schemaVersion: 1, entities: {}, constraints: [], narratorVoicesByEngine: { A: '' } }),
    'utf8',
  )
  const record = await new BookGraphStore(dir).loadOrCreate(identity, 'https://a.example/book/1')
  expect(record.narratorVoicesByEngine).toBeUndefined()
})

it('loadCasting 迁移写盘失败时不污染内存缓存也不抛出（下次读仍看到未迁移记录）', async () => {
  const { store } = await freshGraph()
  const identity = identityOf('迁移只读安全', '某作者')
  const book = 'https://a.example/book/migrate-fail'
  const key = storageKeyOf(identity, book)
  await store.loadOrCreate(identity, book)
  await store.updateCastingPrefs(key, { narratorVoiceId: 'n' })
  const persistSpy = vi
    .spyOn(store as unknown as { persist: () => Promise<void> }, 'persist')
    .mockRejectedValueOnce(new Error('disk full'))

  const migratedView = await store.loadCasting(identity, book, 'service', 'A', [{ id: 'n' }])
  expect(persistSpy).toHaveBeenCalledTimes(1)
  expect(migratedView.narratorVoicesByEngine).toEqual({ A: 'n' })

  const cached = await store.loadCasting(identity, book, 'service', 'A', [])
  expect(cached.narratorVoiceId).toBe('n')
  expect(cached.narratorVoicesByEngine).toBeUndefined()
  expect(cached.graphRevision).toBe(1)
})
