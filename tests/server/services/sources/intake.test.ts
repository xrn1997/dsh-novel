import { describe, expect, it, vi } from 'vitest'
import { SourceIntake, dedupKey } from '@dsh-novel/server/services/sources/intake.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { makeTempDir } from '../../../temp-dir.js'
import { pick } from '../../../support/fixture.js'

/**
 * 源入库：normalize → 批内去重 → 按址去重 → add/replace 的唯一实现。
 * 后台导入任务与同步 importOne（工具面）都必须走这里——少了去重，同一 baseUrl 可重复入库。
 * 一个 SourceIntake 实例 = 一批；批内留首条与库内语义分列，不混用。
 */
const raw = (n: string, url: string): Record<string, unknown> => ({
  bookSourceName: n,
  bookSourceUrl: url,
  ruleContent: '@css:#c@text',
})

async function mkReg(): Promise<SourceRegistry> {
  const dir = await makeTempDir('novel-intake-')
  return SourceRegistry.load(dir)
}

describe('SourceIntake 入库语义', () => {
  it('新址 → added 且落库一条', async () => {
    const registry = await mkReg()
    const intake = new SourceIntake(registry)
    const d = await intake.intake(raw('A', 'https://a.com'))
    expect(d.kind).toBe('added')
    expect(registry.list()).toHaveLength(1)
  })

  it('批内重复（同一 intake 实例）→ 留首条，后续 skipped reason=batch', async () => {
    const registry = await mkReg()
    const intake = new SourceIntake(registry)
    await intake.intake(raw('A1', 'https://a.com'))
    const d2 = await intake.intake(raw('A2', 'https://a.com'))
    expect(d2).toMatchObject({ kind: 'skipped', reason: 'batch', name: 'A2' })
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).name).toBe('A1')
  })

  it('已有 verified 同址 → skipped reason=verified，保留已有（入库规则：已有可用者优先）', async () => {
    const registry = await mkReg()
    const first = await registry.edit((tx) => tx.add(normalizeSource(raw('旧', 'https://a.com'))))
    await registry.edit((tx) => tx.setStatus(first.id, 'verified', undefined, 1))
    const intake = new SourceIntake(registry)
    const d = await intake.intake(raw('新', 'https://a.com'))
    expect(d).toMatchObject({ kind: 'skipped', reason: 'verified', name: '新' })
    expect((d as { existing?: { id: string } }).existing?.id).toBe(first.id)
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).name).toBe('旧')
  })

  it('先创建的批次也看到排在它前面的新增和验证，保留最新可用者', async () => {
    const registry = await mkReg()
    const intake = new SourceIntake(registry)
    const seed = registry.edit((tx) => {
      const src = tx.add(normalizeSource(raw('刚验证', 'https://a.com')))
      tx.setStatus(src.id, 'verified')
      return src.id
    })
    const d = await intake.intake(raw('候选', 'https://a.com/'))
    expect(d).toMatchObject({ kind: 'skipped', reason: 'verified', existing: { id: await seed } })
    expect(registry.list()).toMatchObject([{ name: '刚验证', status: 'verified' }])
  })

  it('同一批并行提交同址也留首条，失败的归一化不占键', async () => {
    const registry = await mkReg()
    const intake = new SourceIntake(registry)
    const url = 'https://a.com'
    const decisions = await Promise.all(
      [{ bookSourceUrl: url }, raw('首条', url), raw('重复', url + '/')].map((x) => intake.intake(x)),
    )
    expect(decisions).toMatchObject([
      { kind: 'failed' },
      { kind: 'added' },
      { kind: 'skipped', reason: 'batch', existing: { name: '首条' } },
    ])
    expect(registry.list()).toMatchObject([{ name: '首条' }])
  })

  it('地址索引跟随改址、删行与配方撤销，不遗留幽灵记录', async () => {
    const registry = await mkReg()
    const a = 'https://a.com',
      b = 'https://b.com'
    const first = await registry.edit((tx) => tx.add(normalizeSource(raw('甲', a))))
    const intake = new SourceIntake(registry)
    await registry.edit((tx) => tx.replace(first.id, normalizeSource(raw('乙', b))))
    await expect(
      registry.edit((tx) => {
        tx.remove(first.id)
        tx.add(normalizeSource(raw('回滚', a)))
        throw new Error('撤销')
      }),
    ).rejects.toThrow('撤销')
    expect(await intake.intake(raw('新甲', a))).toMatchObject({ kind: 'added' })
    expect(await intake.intake(raw('新乙', b))).toMatchObject({ kind: 'replaced', source: { id: first.id } })
    const next = new SourceIntake(registry)
    await registry.edit((tx) => tx.remove(first.id))
    expect(await next.intake(raw('再导入', b))).toMatchObject({ kind: 'added' })
    expect(registry.list().map((s) => s.name)).toEqual(['新甲', '再导入'])
  })

  it('前一笔编辑撤销时，同批已排队的下一条同址仍可入库', async () => {
    const registry = await mkReg()
    const edit = registry.edit.bind(registry)
    vi.spyOn(registry, 'edit').mockImplementationOnce((recipe, opts) =>
      edit((tx) => {
        recipe(tx)
        throw new Error('本条撤销')
      }, opts),
    )
    const intake = new SourceIntake(registry)
    const [first, second] = await Promise.allSettled([
      intake.intake(raw('失败', 'https://a.com')),
      intake.intake(raw('下一条', 'https://a.com/')),
    ])
    expect(first.status).toBe('rejected')
    expect(second).toMatchObject({ status: 'fulfilled', value: { kind: 'added' } })
    expect(registry.list()).toMatchObject([{ name: '下一条' }])
  })

  it('已有 broken/unverified 同址 → replaced（复用旧 id，内容更新）', async () => {
    const registry = await mkReg()
    const first = await registry.edit((tx) => tx.add(normalizeSource(raw('旧', 'https://a.com'))))
    const intake = new SourceIntake(registry)
    const d = await intake.intake(raw('新', 'https://a.com'))
    expect(d.kind).toBe('replaced')
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0)).toMatchObject({ id: first.id, name: '新' })
  })

  it('同址脏数据多条 → replace 时清同键其余条目（历史收敛到一条）', async () => {
    const registry = await mkReg()
    const first = await registry.edit((tx) => tx.add(normalizeSource(raw('旧1', 'https://a.com'))))
    await registry.edit((tx) => tx.add(normalizeSource(raw('旧2', 'https://a.com/'))))
    expect(registry.list()).toHaveLength(2)
    const intake = new SourceIntake(registry)
    const d = await intake.intake(raw('新', 'https://a.com'))
    expect(d).toMatchObject({ kind: 'replaced', clearedRest: 1 })
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).id).toBe(first.id)
  })

  it('dedupKey 口径：尾斜杠与首尾空白视为同址，大小写不魔改', () => {
    expect(dedupKey(' https://a.com/ ')).toBe('https://a.com')
    expect(dedupKey('https://A.com/B/')).toBe('https://A.com/B')
  })

  it('normalize 失败 → failed，名称兜底（bookSourceName 空串 → (未命名)）', async () => {
    const registry = await mkReg()
    const intake = new SourceIntake(registry)
    const d = await intake.intake({ bookSourceName: '' })
    expect(d).toMatchObject({ kind: 'failed', name: '(未命名)' })
    expect((d as { missing: unknown[] }).missing.length).toBeGreaterThan(0)
    expect(registry.list()).toHaveLength(0)
  })
})
