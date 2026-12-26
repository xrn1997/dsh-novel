import { describe, expect, it } from 'vitest'
import { searchGroupBaseOf } from '@dsh-novel/shared/wire.js'
import type { SearchGroup } from '@dsh-novel/shared/wire.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { SearchRunner } from '@dsh-novel/server/services/reading/search-run.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must } from '../../../support/fixture.js'

function src(id: string, over: Partial<NovelSource> = {}): NovelSource {
  const n = normalizeSource({
    bookSourceName: id,
    bookSourceUrl: `https://${id}.com`,
    searchUrl: 'https://s.com/search?q={{key}}',
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#c@text',
  })
  return { id, status: 'unverified', importedAt: 0, ...must(n.source, 'n 归一化后的 source'), ...over }
}

const groupOf = (s: NovelSource): SearchGroup => searchGroupBaseOf(s)

function runnerOf(
  sources: NovelSource[],
  opts: {
    delays?: Record<string, number>
    searchOne?: (s: NovelSource, keyword: string, signal?: AbortSignal) => Promise<SearchGroup>
    step?: number
  } = {},
): { runner: SearchRunner; calls: string[]; onGroup: SearchGroup[] } {
  const calls: string[] = []
  const onGroup: SearchGroup[] = []
  const runner = new SearchRunner({
    sources: () => sources,
    searchOne:
      opts.searchOne ??
      (async (s, _keyword, signal) => {
        calls.push(s.id)
        const delay = opts.delays?.[s.id] ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        signal?.throwIfAborted()
        return groupOf(s)
      }),
    parallelStep: () => opts.step ?? 2,
  })
  return { runner, calls, onGroup }
}

describe('SearchRunner（聚合搜索编排缝）', () => {
  it('plan / run 只收参与源：启用 ∧ 文本；空 sourceIds 与缺省同义（UI 约定）', async () => {
    const a = src('a')
    const off = src('off', { enabled: false })
    const comic = src('comic', { type: 'image' })
    const { runner, calls } = runnerOf([a, off, comic])
    expect(runner.plan().sourceIds).toEqual(['a'])
    expect((await runner.run('书')).map((g) => g.sourceId)).toEqual(['a'])
    expect((await runner.run('书', { sourceIds: [] })).map((g) => g.sourceId)).toEqual(['a'])
    expect(calls).toEqual(['a', 'a'])
  })

  it('sourceIds 是参与集内的收窄：未知 id 不复活停用源', async () => {
    const a = src('a')
    const b = src('b')
    const off = src('off', { enabled: false })
    const { runner, calls } = runnerOf([a, b, off])
    expect((await runner.run('书', { sourceIds: ['b', 'off', 'nope'] })).map((g) => g.sourceId)).toEqual(['b'])
    expect(calls).toEqual(['b'])
  })

  it('返回值按参搜源序；onGroup 按完成序交付，index 是源序下标', async () => {
    const a = src('a')
    const b = src('b')
    const { runner, onGroup } = runnerOf([a, b], { delays: { a: 20, b: 0 } })
    const groups: SearchGroup[] = []
    const out = await runner.run('书', {
      onGroup: (g) => {
        groups.push(g)
        onGroup.push(g)
      },
    })
    expect(out.map((g) => g.sourceId)).toEqual(['a', 'b'])
    expect(groups.map((g) => g.sourceId)).toEqual(['b', 'a'])
    expect(onGroup.map((g) => g.sourceId)).toEqual(['b', 'a'])
  })

  it('shouldStop：置位后不再开新源，已开始的照常收；返回里没有未开始的空洞', async () => {
    const a = src('a')
    const b = src('b')
    let stop = false
    const { runner, calls } = runnerOf([a, b], {
      step: 1,
      searchOne: async (s) => {
        calls.push(s.id)
        stop = true
        return groupOf(s)
      },
    })
    const out = await runner.run('书', { shouldStop: () => stop })
    expect(calls).toEqual(['a'])
    expect(out.map((g) => g.sourceId)).toEqual(['a'])
  })

  it('signal 已在调用前取消：一条源都不问；在途取消在收尾时抛', async () => {
    const a = src('a')
    const { runner, calls } = runnerOf([a], {
      searchOne: async (s, _k, signal) => {
        calls.push(s.id)
        await Promise.resolve()
        signal?.throwIfAborted()
        return groupOf(s)
      },
    })
    const ctrl = new AbortController()
    ctrl.abort('先取消')
    await expect(runner.run('书', { signal: ctrl.signal })).rejects.toBe('先取消')
    expect(calls).toEqual([])

    const ctrl2 = new AbortController()
    const p = runner.run('书', { signal: ctrl2.signal })
    ctrl2.abort('中途取消')
    await expect(p).rejects.toBe('中途取消')
    expect(calls).toEqual(['a'])
  })

  it('收尾判据不依赖单源自己检查 signal：假单源无视 signal 正常返回，abort 后仍抛', async () => {
    const a = src('a')
    const { runner, calls } = runnerOf([a], {
      searchOne: async (s) => {
        calls.push(s.id)
        await new Promise((resolve) => setTimeout(resolve, 5))
        return groupOf(s)
      },
    })
    const ctrl = new AbortController()
    const p = runner.run('书', { signal: ctrl.signal })
    ctrl.abort('中途取消')
    await expect(p).rejects.toBe('中途取消')
    expect(calls).toEqual(['a'])
  })

  it('searchForAi：只问 AI 标记源；显式空 = 零请求；缺省 = 全部 AI 候选', async () => {
    const ai = src('ai', { aiSearch: true })
    const plain = src('plain')
    const offAi = src('offai', { aiSearch: true, enabled: false })
    const { runner, calls } = runnerOf([ai, plain, offAi])
    const none = await runner.searchForAi('书', { sourceIds: [] })
    expect(none).toEqual({ eligible: 0, groups: [] })
    expect(calls).toEqual([])

    const all = await runner.searchForAi('书')
    expect(all.eligible).toBe(1)
    expect(all.groups.map((g) => g.sourceId)).toEqual(['ai'])
    expect(calls).toEqual(['ai'])
  })

  it('AI 本轮计数与执行使用同一批书源，重复点名不重复请求，下轮按新清单取数', async () => {
    const a = src('a', { aiSearch: true })
    const b = src('b', { aiSearch: true })
    let active = [a, src('plain')]
    const calls: string[] = []
    const runner = new SearchRunner({
      sources: () => {
        const snapshot = active
        active = [b]
        return snapshot
      },
      searchOne: async (s) => {
        calls.push(s.id)
        return groupOf(s)
      },
      parallelStep: () => 2,
    })
    const opts = { sourceIds: ['b', 'plain', 'a', 'missing', 'a'] }
    expect(await runner.searchForAi('书', opts)).toEqual({ eligible: 1, groups: [groupOf(a)] })
    expect(await runner.searchForAi('书', opts)).toEqual({ eligible: 1, groups: [groupOf(b)] })
    expect(calls).toEqual(['a', 'b'])
  })
})
