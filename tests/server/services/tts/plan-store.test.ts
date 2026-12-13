import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPlanKey, PlanStore } from '@dsh-novel/server/services/tts/plan-store.js'
import type { TtsChapterPlan } from '@dsh-novel/shared/wire.js'
import { makeTempDir } from '../../../temp-dir.js'

/**
 * 章计划内存缓存：键是九元组的确定性哈希，值是整章计划；容量有界（LRU），
 * 按书失效给用户纠错 / 改配置留出口。
 */

function planOf(patch: Partial<TtsChapterPlan> = {}): TtsChapterPlan {
  return {
    planKey: 'k0',
    planVersion: 1,
    bookKey: 'book-1',
    identityKey: 'identity-1',
    chapterIndex: 3,
    effectiveTier: 'T1',
    mode: 'multi',
    profileFingerprint: 'fp',
    fragments: [],
    castSummary: [],
    generatedAt: 1,
    ...patch,
  }
}

describe('buildPlanKey', () => {
  const input = {
    identityOrBookKey: 'identity-1',
    chapterIndex: 3,
    chapterTextHash: 'hash-a',
    profileFingerprint: 'fp-a',
    graphRevision: 0,
    mode: 'multi' as const,
  }

  it('确定性 24 位 hex：同输入同键', () => {
    const key = buildPlanKey(input)
    expect(key).toMatch(/^[0-9a-f]{24}$/)
    expect(buildPlanKey(input)).toBe(key)
  })

  it('engineId / narratorVoice / voicePoolHash 参与键构成，切换引擎或旁白音色不复用旧计划', () => {
    expect(
      buildPlanKey({
        ...input,
        engineId: 'e1',
        narratorVoice: 'v1',
        voicePoolHash: 'p1',
      }),
    ).not.toBe(
      buildPlanKey({
        ...input,
        engineId: 'e2',
        narratorVoice: 'v1',
        voicePoolHash: 'p1',
      }),
    )
    expect(
      buildPlanKey({
        ...input,
        engineId: 'e1',
        narratorVoice: 'v1',
        voicePoolHash: 'p1',
      }),
    ).not.toBe(
      buildPlanKey({
        ...input,
        engineId: 'e1',
        narratorVoice: 'v2',
        voicePoolHash: 'p1',
      }),
    )
  })

  it('九元组任一位变化即换键（少带一位会让旧计划冒充新计划）', () => {
    const key = buildPlanKey(input)
    const variants = [
      { ...input, identityOrBookKey: 'identity-2' },
      { ...input, chapterIndex: 4 },
      { ...input, chapterTextHash: 'hash-b' },
      { ...input, profileFingerprint: 'fp-b' },
      { ...input, graphRevision: 1 },
      { ...input, mode: 'expressive' as const },
      { ...input, voicePoolHash: 'pool-b' },
    ]
    for (const variant of variants) expect(buildPlanKey(variant)).not.toBe(key)
  })
})

describe('PlanStore：有界 LRU + 按书失效', () => {
  it('get 把命中项移到最新：容量满时淘汰最久未用', () => {
    const store = new PlanStore(2)
    store.set(planOf({ planKey: 'a' }))
    store.set(planOf({ planKey: 'b' }))
    expect(store.get('a')?.planKey).toBe('a')
    store.set(planOf({ planKey: 'c' }))
    expect(store.get('b'), '最久未用的 b 被淘汰').toBeNull()
    expect(store.get('a')?.planKey).toBe('a')
    expect(store.get('c')?.planKey).toBe('c')
    expect(store.size).toBe(2)
  })

  it('patch 只改在场项；缺席返回 null（不凭空造计划）', () => {
    const store = new PlanStore()
    store.set(planOf({ planKey: 'a', generatedAt: 1 }))
    const patched = store.patch('a', (plan) => ({ ...plan, generatedAt: 2 }))
    expect(patched?.generatedAt).toBe(2)
    expect(store.get('a')?.generatedAt).toBe(2)
    expect(store.patch('missing', (plan) => plan)).toBeNull()
  })

  it('invalidateBook 按 identityKey 或 bookKey 删：同书全部章计划作废，别的书不动', () => {
    const store = new PlanStore()
    store.set(planOf({ planKey: 'a', identityKey: 'id-1', bookKey: 'b1', chapterIndex: 0 }))
    store.set(planOf({ planKey: 'b', identityKey: 'id-1', bookKey: 'b1', chapterIndex: 1 }))
    store.set(planOf({ planKey: 'c', identityKey: 'id-2', bookKey: 'b2' }))
    expect(store.invalidateBook('id-1')).toBe(2)
    expect(store.get('a')).toBeNull()
    expect(store.get('b')).toBeNull()
    expect(store.get('c')?.planKey).toBe('c')

    store.set(planOf({ planKey: 'd', identityKey: null, bookKey: 'b3' }))
    expect(store.invalidateBook('b3')).toBe(1)
    expect(store.size).toBe(1)
  })

  it('invalidateBook 带 keepPlanKey：刚生成的章保留，其余同书计划失效（章实录入图后的陈旧防线）', () => {
    const store = new PlanStore()
    const storageKey = 'sk-1'
    store.set(planOf({ planKey: 'keep', identityKey: 'id-1', bookKey: 'b1', storageKey, chapterIndex: 0 }))
    store.set(planOf({ planKey: 'old', identityKey: 'id-1', bookKey: 'b1', storageKey, chapterIndex: 1 }))
    store.set(planOf({ planKey: 'other', identityKey: 'id-2', bookKey: 'b2' }))
    expect(store.invalidateBook(storageKey, 'keep')).toBe(1)
    expect(store.get('keep')?.planKey).toBe('keep')
    expect(store.get('old')).toBeNull()
    expect(store.get('other')?.planKey).toBe('other')
  })
})

describe('PlanStore：可选磁盘缓存（tts-plans/<storageKey>/）', () => {
  it('set 落盘到 tts-plans/<storageKey>/<planKey>.json；deleteBookPlans 同时清内存与目录', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'a', identityKey: 'id-1', bookKey: 'b1' }))
    store.set(planOf({ planKey: 'b', identityKey: 'id-2', bookKey: 'b2' }))
    await store.flush()
    const kept = path.join(dir, 'tts-plans', 'id-1', 'a.json')
    await expect(fs.access(kept)).resolves.toBeUndefined()

    expect(await store.deleteBookPlans('id-1')).toBe(1)
    expect(store.get('a')).toBeNull()
    expect(store.get('b')?.planKey).toBe('b')
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1'))).rejects.toThrow()
    // 别的书目录不动
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-2', 'b.json'))).resolves.toBeUndefined()
  })

  it('invalidateBook 带 keepPlanKey 时保留项文件留在盘上：真实调用序「先 set 再失效」不再清空目录', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'keep', identityKey: 'id-1', bookKey: 'b1', storageKey: 'id-1' }))
    store.set(planOf({ planKey: 'old', identityKey: 'id-1', bookKey: 'b1', storageKey: 'id-1' }))
    await store.flush()
    expect(store.invalidateBook('id-1', 'keep')).toBe(1)
    await store.flush()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 'keep.json'))).resolves.toBeUndefined()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 'old.json'))).rejects.toThrow()
    // 跨进程重开仍能从盘上读回保留的那一份
    const reopened = new PlanStore(64, { dir })
    expect(await reopened.load('keep', 'id-1')).toMatchObject({ planKey: 'keep' })
  })

  it('dispose 后排队中的磁盘写不落地：卸载后的旧实例不覆盖同数据根的新实例', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'late', identityKey: 'id-1', bookKey: 'b1' }))
    store.dispose()
    await store.flush()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 'late.json'))).rejects.toThrow()
  })

  it('从磁盘读回的计划不携带 directorPending：进程内的在途旗标不跨进程', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'p-director', identityKey: 'id-1', bookKey: 'b1', directorPending: true }))
    await store.flush()
    const fresh = new PlanStore(64, { dir })
    const loaded = await fresh.load('p-director', 'id-1')
    expect(loaded).not.toBeNull()
    expect(loaded?.directorPending).toBeUndefined()
  })

  it('弱身份计划带 storageKey 时按它落盘（与图谱同根）：删书钩子只拿一个键就能清两棵树', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(
      planOf({ planKey: 'w', identityKey: null, bookKey: 'https://a/book/1', storageKey: 'book-0123456789abcdef' }),
    )
    await store.flush()
    await expect(fs.access(path.join(dir, 'tts-plans', 'book-0123456789abcdef', 'w.json'))).resolves.toBeUndefined()
    expect(await store.deleteBookPlans('book-0123456789abcdef')).toBe(1)
  })

  it('miss 时从磁盘读回同一份计划（跨进程缓存真的可命中）', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'a', identityKey: 'id-1', bookKey: 'b1' }))
    await store.flush()

    const reopened = new PlanStore(64, { dir })
    expect(await reopened.load('a', 'id-1')).toMatchObject({ planKey: 'a', chapterIndex: 3 })
  })

  it('内存 LRU 淘汰同步删掉磁盘文件：磁盘不无界增长', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(1, { dir })
    store.set(planOf({ planKey: 'a', identityKey: 'id-1' }))
    store.set(planOf({ planKey: 'b', identityKey: 'id-1' }))
    await store.flush()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 'a.json'))).rejects.toThrow()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 'b.json'))).resolves.toBeUndefined()
  })

  it('T0 计划是正文抄本、不落盘（由引擎即时重算）', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 't0', identityKey: 'id-1', effectiveTier: 'T0', mode: 'single' }))
    await store.flush()
    await expect(fs.access(path.join(dir, 'tts-plans', 'id-1', 't0.json'))).rejects.toThrow()
  })

  it('磁盘坏形状按 miss 且删掉：不把脏值透传到播放层', async () => {
    const dir = await makeTempDir('novel-plans-')
    const store = new PlanStore(64, { dir })
    const file = path.join(dir, 'tts-plans', 'id-1', 'bad.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    // effectiveTier 不在枚举里、fragments 元素也缺播放层要读的字段：整份按未命中处理。
    await fs.writeFile(
      file,
      JSON.stringify({
        planKey: 'bad',
        planVersion: 1,
        chapterIndex: 0,
        bookKey: 'b1',
        effectiveTier: 'T9',
        mode: 'single',
        fragments: [{ id: 'x' }],
        castSummary: [],
      }),
    )
    expect(await store.load('bad', 'id-1')).toBeNull()
    await store.flush()
    await expect(fs.access(file)).rejects.toThrow()
  })

  it('load 会等在途 deleteBookPlans 完成，不在删目录窗口读回旧计划', async () => {
    const dir = await makeTempDir('novel-plan-race-')
    const store = new PlanStore(64, { dir })
    store.set(planOf({ planKey: 'race-k', identityKey: 'id-race', bookKey: 'b-race' }))
    await store.flush()

    const deleting = store.deleteBookPlans('id-race')
    const loaded = await store.load('race-k', 'id-race')
    await deleting
    expect(loaded).toBeNull()
  })
})
