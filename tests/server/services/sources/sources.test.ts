import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path, { join } from 'node:path'
import { PERSIST_EVERY, SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { CorruptJsonError, quarantinePathOf } from '@dsh-novel/server/services/cache/storage.js'
import { makeTempDir } from '../../../temp-dir.js'
import { must, pick } from '../../../support/fixture.js'

const raw = {
  bookSourceName: 'A',
  bookSourceUrl: 'https://a.com',
  ruleContent: '@css:#c@text',
  header: '{"Cookie":"secret=1"}',
}
async function tmp(): Promise<string> {
  return makeTempDir('novel-src-')
}

/** 每个用例一份独立数据根 + 已加载的注册表：绝大多数用例只改内容、不关心目录名。 */
async function fresh(): Promise<{ dir: string; reg: SourceRegistry }> {
  const dir = await tmp()
  return { dir, reg: await SourceRegistry.load(dir) }
}

/** 把累计写计数推到阈值前一格（add 本身已占一次 schedule），下一次 edit 即触发阈值写。 */
async function primeThreshold(reg: SourceRegistry, id: string): Promise<void> {
  for (let i = 0; i < PERSIST_EVERY - 2; i++) await reg.edit((tx) => tx.setStatus(id, 'verified'))
}

/** 让「写向**本用例那个文件**」的 rename 失败，路径外的调用原样放行。
 *  不用 `mockRejectedValueOnce`：`node:fs` 是进程级单例，单发 mock 会被别处一笔挂起的防抖写先吃掉
 *  （同文件别的用例会留下 100ms 尾沿计时器），失败就落到了别人的写头上、本用例反而看见「写成功」。 */
function failRenameTo(file: string) {
  const real = fs.rename
  return vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to) === file) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return real(from, to)
  })
}

/** 这个 spy 里「真的写向本用例文件」的那几次调用（跨用例的野写不计入）。 */
function writesTo(spy: ReturnType<typeof failRenameTo>, file: string): number {
  return spy.mock.calls.filter(([, to]) => String(to) === file).length
}
afterEach(() => {
  vi.restoreAllMocks()
})

describe('SourceRegistry', () => {
  it('edit(add) → flush → 重新 load 往返一致（raw 原样）', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(src.id).toBeTruthy()
    expect(src.status).toBe('unverified')
    await reg.flush()
    const reg2 = await SourceRegistry.load(dir)
    expect(reg2.list()).toHaveLength(1)
    expect(must(reg2.get(src.id), 'reg2 里查到的那一条').raw).toEqual(raw)
    expect(must(reg2.get(src.id), 'reg2 里查到的那一条').rules.searchUrl).toBeNull()
  })
  it('aiSearch：导入缺省 false；replace 保留用户选择；setAiSearch 单改', async () => {
    const { reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(src.aiSearch).toBe(false) // 新源不默认加入 AI 搜索
    expect(await reg.edit((tx) => tx.setAiSearch(src.id, true))).toBe(true)
    expect(must(reg.get(src.id), 'reg 里查到的那一条').aiSearch).toBe(true)
    // 同址重导入走 replace：规则换了，用户对 AI 搜索的选择不跟着重置
    await reg.edit((tx) => tx.replace(src.id, normalizeSource({ ...raw, bookSourceName: 'A2' })))
    expect(must(reg.get(src.id), 'replace 后的那一条').aiSearch).toBe(true)
    expect(await reg.edit((tx) => tx.setAiSearch('nope', true))).toBe(false)
  })
  it('aiSearch：存量缺键在 load 时收敛为 false 并落盘', async () => {
    const dir = await tmp()
    const stored = {
      ...must(normalizeSource(raw).source, '归一化结果里的 source'),
      id: 's-ai',
      status: 'unverified' as const,
      importedAt: 0,
    }
    delete (stored as { aiSearch?: boolean }).aiSearch
    await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify([stored]), 'utf8')
    const reg = await SourceRegistry.load(dir)
    expect(must(reg.get('s-ai'), 'reg 里查到的那一条').aiSearch).toBe(false)
    expect(JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'))).toMatchObject([{ aiSearch: false }])
  })
  it('load 的存量收敛写回磁盘：首次 load 后文件已是新形状，二次 load 无改动', async () => {
    const dir = await tmp()
    const sourceRaw = {
      bookSourceName: 'A',
      bookSourceUrl: 'https://a.com',
      ruleContent: 'x',
      ruleBookInfo: { init: '@css:#ctx' },
    }
    const stored = {
      ...must(normalizeSource(sourceRaw).source, '归一化结果里的 source'),
      id: 's1',
      status: 'unverified' as const,
      importedAt: 0,
    }
    delete (stored.rules as unknown as Record<string, unknown>).ruleDetailInit
    const file = path.join(dir, 'sources.json')
    await fs.writeFile(file, JSON.stringify([stored]), 'utf8')
    await SourceRegistry.load(dir)
    const onDisk = JSON.parse(await fs.readFile(file, 'utf8')) as Array<{ rules: Record<string, unknown> }>
    expect(pick(onDisk, 0).rules.ruleDetailInit).toContain('#ctx')
    const bytes = await fs.readFile(file, 'utf8')
    const writes = vi.spyOn(fs, 'rename')
    await SourceRegistry.load(dir)
    // 只认打到本文件的那次 rename：全局 spy 会把别的临时目录迟到的防抖写也数进来（跨用例时序）。
    expect(writes, '二次 load 已是新形状，不该再写').not.toHaveBeenCalledWith(expect.any(String), file)
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
  })

  it('单行形状不合法：合法行继续加载，坏行隔离到 .invalid.json', async () => {
    const dir = await tmp()
    const stored = {
      ...must(normalizeSource(raw).source, '归一化结果里的 source'),
      id: 's1',
      status: 'unverified' as const,
      importedAt: 0,
    }
    const bad = { ...stored, id: 's2', status: 'ok' }
    const file = path.join(dir, 'sources.json')
    await fs.writeFile(file, JSON.stringify([stored, bad]), 'utf8')
    const reg = await SourceRegistry.load(dir)
    expect(reg.list().map((s) => s.id)).toEqual(['s1'])
    expect(JSON.parse(await fs.readFile(quarantinePathOf(file), 'utf8'))).toEqual([bad])
    // 收敛后的主文件只留合法行：坏行不会在下次 edit 时被悄悄覆盖
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject([{ id: 's1' }])
  })

  it('书源 id 重复：保留首条，后续重复行隔离', async () => {
    const dir = await tmp()
    const stored = {
      ...must(normalizeSource(raw).source, '归一化结果里的 source'),
      id: 's1',
      status: 'unverified' as const,
      importedAt: 0,
    }
    const dup = { ...stored, name: 'A2' }
    const file = path.join(dir, 'sources.json')
    await fs.writeFile(file, JSON.stringify([stored, dup]), 'utf8')
    const reg = await SourceRegistry.load(dir)
    expect(reg.list().map((s) => s.name)).toEqual(['A'])
    expect(JSON.parse(await fs.readFile(quarantinePathOf(file), 'utf8'))).toEqual([dup])
  })

  it('全部行都读不出：整份拒收并留 .bak，不折叠成空表', async () => {
    const dir = await tmp()
    const stored = {
      ...must(normalizeSource(raw).source, '归一化结果里的 source'),
      id: 's1',
      status: 'unverified' as const,
      importedAt: 0,
    }
    const file = path.join(dir, 'sources.json')
    const bytes = JSON.stringify([{ ...stored, status: 'ok' }])
    await fs.writeFile(file, bytes, 'utf8')
    await expect(SourceRegistry.load(dir)).rejects.toBeInstanceOf(CorruptJsonError)
    expect(await fs.readFile(`${file}.bak`, 'utf8')).toBe(bytes)
    expect(JSON.parse(await fs.readFile(quarantinePathOf(file), 'utf8'))).toHaveLength(1)
  })

  it('顶层不是数组：结构损坏整份拒收并留 .bak', async () => {
    const dir = await tmp()
    const file = path.join(dir, 'sources.json')
    await fs.writeFile(file, '{"id":"s1"}', 'utf8')
    await expect(SourceRegistry.load(dir)).rejects.toBeInstanceOf(CorruptJsonError)
    expect(await fs.readFile(`${file}.bak`, 'utf8')).toBe('{"id":"s1"}')
  })

  it('recipe 抛错不触发阈值写，也不消耗已有计数', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await primeThreshold(reg, src.id)
    // 先把防抖尾巴收干净：计数跨 flush 累计，阈值仍停在第 N 发；下一发才是本用例要的那次阈值写
    await reg.flush()
    const file = path.join(dir, 'sources.json')
    const rename = failRenameTo(file)
    await expect(
      reg.edit(() => {
        throw new Error('recipe')
      }),
    ).rejects.toThrow('recipe')
    expect(writesTo(rename, file)).toBe(0)
    await reg.flush()
    await expect(reg.edit((tx) => tx.setEnabled(src.id, false))).rejects.toMatchObject({ code: 'EACCES' })
    expect(writesTo(rename, file)).toBe(1)
  })

  it('edit 的阈值写失败由调用方接住；只有显式移交才留给收尾 flush', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await primeThreshold(reg, src.id)
    // 同上一例：先落地挂起的防抖写；拒绝只拦「写向本文件」的那几次，野写不参与
    await reg.flush()
    failRenameTo(path.join(dir, 'sources.json'))
    let failure: unknown
    try {
      await reg.edit((tx) => tx.setStatus(src.id, 'broken'))
    } catch (e) {
      failure = e
    }
    expect(failure).toMatchObject({ code: 'EACCES' })
    await expect(reg.flush()).resolves.toBeUndefined() // 调用方已接住，未移交 → 不重复报
    reg.retainWriteFailure(failure)
    await expect(reg.flush()).rejects.toMatchObject({ code: 'EACCES' })
  })

  it('flush 把落盘失败抛给调用方（与 writer 同一合同）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    failRenameTo(path.join(dir, 'sources.json'))
    await expect(reg.flush()).rejects.toMatchObject({ code: 'EACCES' })
  })
  it('edit(setStatus) 持久化 detail', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit((tx) => tx.setStatus(src.id, 'broken', '[search#段0] 没取到'))
    await reg.flush()
    expect((await SourceRegistry.load(dir)).get(src.id)).toMatchObject({
      status: 'broken',
      statusDetail: '[search#段0] 没取到',
    })
  })
  it('flush 返回后不留挂起的待写：flush 在途期间发生的 edit 也算在内', async () => {
    // 同族约束见 `tests/services/cache/storage.test.ts` 那条 flush 钉子：flush 不能只等「调用那一刻」的写链尾，
    // 否则落在那次写 I/O 期间的 edit 会换成一枚新的
    // 防抖计时器挂着——进程/测试收尾把数据根删掉之后它才烧，rename 被系统拒绝、成为未处理拒绝
    // （用例全绿而退出码非 0）。计时器用 fake 钟**数**出来：不靠 sleep，
    // 也不给「放宽断言」留余地。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { reg } = await fresh()
      const first = await reg.edit((tx) => tx.add(normalizeSource(raw))) // 挂上一枚防抖计时器（尚未落地）
      const p = reg.flush() // 第一次真写开始
      await reg.edit((tx) => tx.setStatus(first.id, 'verified')) // 落在那次写的在途窗口里
      await p
      expect(vi.getTimerCount(), 'flush 已返回，但还挂着一笔待写的计时器（收尾时它会自己烧）').toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
  it('setStatus 转 verified（无 detail）时清空旧 statusDetail，不残留失败原因', async () => {
    const { reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit((tx) => tx.setStatus(src.id, 'broken', '上次失败原因'))
    expect(must(reg.get(src.id), 'reg 里查到的那一条').statusDetail).toBe('上次失败原因')
    await reg.edit((tx) => tx.setStatus(src.id, 'verified'))
    expect(must(reg.get(src.id), 'reg 里查到的那一条').statusDetail).toBeUndefined()
  })
  it('toPublic 不含 raw/rules/auth，只给状态位', async () => {
    const { reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    const pub = reg.toPublic({
      ...src,
      auth: { cookies: { secret: '1' }, expired: true },
      probeReview: { attempts: 1, nextAt: 0 },
    })
    expect(pub).not.toHaveProperty('raw')
    expect(pub).not.toHaveProperty('auth')
    expect(pub).not.toHaveProperty('rules')
    // 复核排期是 sources.json 的持久字段，wire 不投影：key 级钉死，客户端只消费五态与 detail。
    expect(pub).not.toHaveProperty('probeReview')
    expect(pub).toMatchObject({
      hasHeader: true,
      hasAuth: true,
      authExpired: true,
      hasLoginUrl: false,
      aiSearch: false,
    })
  })
  it('toPublic 投影 loginUi 的 text/password/button 行（button 只给 name/type，不交 action 脚本）', async () => {
    const { reg } = await fresh()
    const withUi = await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          ...raw,
          bookSourceUrl: 'https://c.com',
          loginUi: JSON.stringify([
            { name: '账号', type: 'text' },
            { name: '密码', type: 'password', default: '' },
            { name: '登录', type: 'button', action: 'https://login.example/x' },
            { name: '无动作', type: 'button' },
          ]),
        }),
      ),
    )
    expect(reg.toPublic(withUi).loginUi).toEqual([
      { name: '账号', type: 'text' },
      { name: '密码', type: 'password', default: '' },
      { name: '登录', type: 'button' },
    ])
  })
  it('hasLoginUrl 是「有没有登录脚本」的投影（UI 靠它决定「去登录」要不要问服务端）', async () => {
    const { reg } = await fresh()
    const plain = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(reg.toPublic(plain).hasLoginUrl, '未声明 loginUrl').toBe(false)
    const withLogin = await reg.edit((tx) =>
      tx.add(normalizeSource({ ...raw, bookSourceUrl: 'https://b.com', loginUrl: 'https://b.com/login' })),
    )
    expect(reg.toPublic(withLogin).hasLoginUrl, '声明了 loginUrl').toBe(true)
  })
  it('setAuth 录入后 flush 重载可见；toPublic 仍只给布尔位', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(await reg.edit((tx) => tx.setAuth(src.id, { cookies: { token: 'SECRET' } }))).toBe(true)
    expect(await reg.edit((tx) => tx.setAuth('nope', { cookies: {} }))).toBe(false)
    await reg.flush()
    const reloaded = must((await SourceRegistry.load(dir)).get(src.id), '读到的那一条')
    expect(reloaded.auth?.cookies).toEqual({ token: 'SECRET' })
    expect(JSON.stringify(reloaded)).toContain('SECRET') // 内部全量含凭据（落盘需要）
    const pub = (await SourceRegistry.load(dir)).toPublic(reloaded)
    expect(pub.hasAuth).toBe(true)
    expect(JSON.stringify(pub)).not.toContain('SECRET') // 对外投影绝不含
    await reg.edit((tx) => tx.setAuth(src.id, undefined))
    expect(must(reg.get(src.id), 'reg 里查到的那一条').auth).toBeUndefined()
  })
  it('remove 删除', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(await reg.edit((tx) => tx.remove(src.id))).toBe(true)
    expect(reg.list()).toHaveLength(0)
    await reg.flush()
    expect((await SourceRegistry.load(dir)).list()).toHaveLength(0)
  })
  it('removeAll 批量删除：命中计数、未知 id 静默跳过、重复 id 幂等、一次落盘全落', async () => {
    const { dir, reg } = await fresh()
    const a = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    const b = await reg.edit((tx) =>
      tx.add(normalizeSource({ ...raw, bookSourceName: 'B', bookSourceUrl: 'https://b.com' })),
    )
    const c = await reg.edit((tx) =>
      tx.add(normalizeSource({ ...raw, bookSourceName: 'C', bookSourceUrl: 'https://c.com' })),
    )
    expect(await reg.edit((tx) => tx.removeAll([a.id, 'nope', b.id, a.id]))).toBe(2) // 未知跳过 + 重复幂等
    expect(reg.list().map((s) => s.id)).toEqual([c.id])
    await reg.flush()
    expect((await SourceRegistry.load(dir)).list().map((s) => s.id)).toEqual([c.id])
    expect(await reg.edit((tx) => tx.removeAll([]))).toBe(0) // 空列表 → 0
  })
  it('replace：原位替换保列表序、复用旧 id、status 复位 unverified、flush 重载一致', async () => {
    const { dir, reg } = await fresh()
    const a = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    const b = await reg.edit((tx) =>
      tx.add(normalizeSource({ ...raw, bookSourceName: 'B', bookSourceUrl: 'https://b.com' })),
    )
    await reg.edit((tx) => tx.setStatus(b.id, 'broken', '旧规则坏了'))
    const out = await reg.edit((tx) =>
      tx.replace(b.id, normalizeSource({ ...raw, bookSourceName: 'B2', bookSourceUrl: 'https://b2.com' })),
    )
    expect(out.id).toBe(b.id) // 复用旧 id（书架/引用不断）
    expect(reg.list().map((s) => s.name)).toEqual(['A', 'B2']) // 原位保序
    expect(pick(reg.list(), 1).status).toBe('unverified') // 复位待重验
    expect(pick(reg.list(), 1).baseUrl).toBe('https://b2.com')
    await reg.flush()
    expect(must((await SourceRegistry.load(dir)).get(b.id), '读到的那一条').name).toBe('B2')
    expect(a.id).toBeTruthy()
  })
  it('replace：id 不存在抛错；result 不 ok 抛错（与 add 同口径）', async () => {
    const reg = await SourceRegistry.load(await tmp())
    await expect(reg.edit((tx) => tx.replace('nope', normalizeSource(raw)))).rejects.toThrow(/源不存在/)
    await expect(reg.edit((tx) => tx.replace('nope', normalizeSource({ bad: 1 })))).rejects.toThrow(/只收 ok/)
  })
  it('setEnabled：置位 + flush 重载一致；未知 id false', async () => {
    const { dir, reg } = await fresh()
    const a = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(await reg.edit((tx) => tx.setEnabled(a.id, false))).toBe(true)
    expect(must(reg.get(a.id), 'reg 里查到的那一条').enabled).toBe(false)
    expect(await reg.edit((tx) => tx.setEnabled('nope', false))).toBe(false)
    await reg.flush()
    expect(must((await SourceRegistry.load(dir)).get(a.id), '读到的那一条').enabled).toBe(false)
    await reg.edit((tx) => tx.setEnabled(a.id, true))
    expect(must(reg.get(a.id), 'reg 里查到的那一条').enabled).toBe(true)
  })
  it('load 归一：早期数据缺 enabled 字段 → 默认启用（否则搜索面静默排除老源）', async () => {
    const { dir, reg } = await fresh()
    const a = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.flush()
    // 手工把 enabled 键删掉，模拟早期 sources.json
    const file = path.join(dir, 'sources.json')
    const legacy = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>
    for (const s of legacy) delete s.enabled
    await fs.writeFile(file, JSON.stringify(legacy), 'utf8')
    const reloaded = await SourceRegistry.load(dir)
    expect(must(reloaded.get(a.id), 'reloaded 里查到的那一条').enabled).toBe(true) // 缺省即启用
  })
})

describe('load 探针状态迁移（陈旧 probing 归一）', () => {
  it('load 把盘上陈旧的 probing 归一为 review（nextAt=0）并立即落盘', async () => {
    const dir = await makeTempDir('novel-probing-stale-')
    // 先造一份合法 sources.json，再手改成「探针中」残留
    const reg = await SourceRegistry.load(dir)
    await reg.edit((tx) =>
      tx.add(normalizeSource({ bookSourceName: 'S', bookSourceUrl: 'https://s.com', ruleContent: '@css:#c@text' })),
    )
    await reg.flush()
    const id = must(reg.list()[0], 'reg 首条').id
    const file = join(dir, 'sources.json')
    const rows = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>
    pick(rows, 0).status = 'probing'
    await fs.writeFile(file, JSON.stringify(rows))
    const reloaded = await SourceRegistry.load(dir)
    expect(reloaded.get(id)).toMatchObject({ status: 'review', probeReview: { attempts: 0, nextAt: 0 } })
    expect(must(reloaded.get(id), 'reload 该条').statusDetail).toBe('上次探针中断，待复核')
    const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>
    expect(pick(persisted, 0).status).toBe('review') // 归一即落盘，不是只在内存
    expect(pick(persisted, 0).probeReview).toEqual({ attempts: 0, nextAt: 0 }) // 排期随 sources.json 落盘（wire 不投影）
  })
  it('归一保留旧 attempts（崩溃不重置已用复核轮数），只把 nextAt 置 0', async () => {
    const dir = await makeTempDir('novel-probing-attempts-')
    const reg = await SourceRegistry.load(dir)
    await reg.edit((tx) =>
      tx.add(normalizeSource({ bookSourceName: 'S', bookSourceUrl: 'https://s.com', ruleContent: '@css:#c@text' })),
    )
    await reg.flush()
    const id = must(reg.list()[0], 'reg 首条').id
    const file = join(dir, 'sources.json')
    const rows = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>
    const stale = pick(rows, 0)
    stale.status = 'probing'
    stale.probeReview = { attempts: 1, nextAt: 12345 }
    await fs.writeFile(file, JSON.stringify(rows))
    const reloaded = await SourceRegistry.load(dir)
    expect(reloaded.get(id)?.probeReview).toEqual({ attempts: 1, nextAt: 0 }) // 轮数不因崩溃清零；排期立即
  })
  it('probing 归一即落盘；二次 load 不再写（归一幂等，不是每次都标脏）', async () => {
    const dir = await makeTempDir('novel-probing-idempotent-')
    const reg = await SourceRegistry.load(dir)
    await reg.edit((tx) =>
      tx.add(normalizeSource({ bookSourceName: 'S', bookSourceUrl: 'https://s.com', ruleContent: '@css:#c@text' })),
    )
    await reg.flush()
    const file = join(dir, 'sources.json')
    const rows = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>
    pick(rows, 0).status = 'probing'
    await fs.writeFile(file, JSON.stringify(rows))
    await SourceRegistry.load(dir) // 第一次：归一为 review 并落盘
    expect(pick(JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>, 0).status).toBe('review')
    const bytes = await fs.readFile(file, 'utf8')
    const writes = vi.spyOn(fs, 'rename')
    await SourceRegistry.load(dir) // 第二次：已是新形状，不该再写
    // 与上面那条收敛用例同口径：只认打到本文件的 rename（全局 spy 会数进其它临时目录的迟到写）。
    expect(writes, '二次 load 已是新形状，不该再写').not.toHaveBeenCalledWith(expect.any(String), file)
    expect(await fs.readFile(file, 'utf8')).toBe(bytes)
  })
})

describe('load 内容形态迁移（bookSourceType 编码的存量收敛）', () => {
  it('raw.bookSourceType=2 的存量源：type 由误标的 text 重推为 image（这份输入格式里 2=图片）；enabled 不动', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      s.type = 'text' // 迁移前的存量误标形态
      s.raw = { ...(s.raw as Record<string, unknown>), bookSourceType: 2 }
    })
    await reg.flush()
    const re = pick((await SourceRegistry.load(dir)).list(), 0)
    expect(re.type).toBe('image') // 书源格式的 bookSourceType 真值：2=图片
    expect(re.enabled).toBe(true) // 迁移不动启用态
  })
  it('未知数值（如 4）的存量源：按 raw 重推为 unknown——退出参与集，但不打 status（探针会洗白）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      s.raw = { ...(s.raw as Record<string, unknown>), bookSourceType: 4 }
    })
    await reg.flush()
    const re = pick((await SourceRegistry.load(dir)).list(), 0)
    expect(re.type).toBe('unknown')
    expect(re.enabled).toBe(true) // 只出参与集，不动启用态
  })
  it('存量 raw 无 bookSourceType 字段 → text（Native 方言根本不产这个字段，缺省是合法形态）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.flush()
    const re = pick((await SourceRegistry.load(dir)).list(), 0)
    expect(re.type).toBe('text')
  })
  it('raw.ruleBookInfo.init 存在而 rules 缺 ruleDetailInit → load 按 raw 重推（init 换根映射的存量收敛：缺键则换根静默不生效、tocUrl 回退 → EmptyToc）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: 'QQ',
          bookSourceUrl: 'https://qq.example.com',
          ruleContent: 'x',
          ruleBookInfo: { init: '$.data.bookInfo', name: '$.name' },
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleDetailInit).toBe('$.data.bookInfo') // 入库时已映射
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      delete (s.rules as unknown as Record<string, unknown>).ruleDetailInit // 模拟存量库：该键缺席
    })
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleDetailInit).toBe('$.data.bookInfo')
  })
  it('raw 无 init 而 rules 键缺席 → load 补 null（NormalizedRules 是 required 形状，键应恒在场）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      delete (s.rules as unknown as Record<string, unknown>).ruleDetailInit
    })
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleDetailInit).toBeNull()
  })
  it('rules 缺 ruleExploreKinds 键 → load 补空数组（数组键同样按 required 形状收敛：消费者按 .length 读分类面，缺键是 TypeError）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      delete (s.rules as unknown as Record<string, unknown>).ruleExploreKinds // 模拟存量形状：老数据里没有这个键
    })
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleExploreKinds).toEqual([])
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleExploreKinds).toEqual([]) // 二次 load 幂等
    // 这个夹具是 legado 平铺源、raw 里没有发现面：正确值**就是**空数组（不是「没补出来」）
  })
  it('原生方言的存量源缺 explore 键 → load 按 raw 的 ruleFind 补推（不是补空数组：raw 里就带着分类清单，只补 [] 则书城整个是空的；ruleExploreUrl 同样缺席会让分类抓取一律判规则缺失）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          name: '笔趣阁',
          url: 'https://www.bqquge.com',
          searchUrl: '/so/{{keyword}}/{{page}}',
          ruleSearch: { list: '.item', name: 'h3 a', bookUrl: 'h3 a@href' },
          ruleContent: { content: '.con' },
          ruleFind: {
            url: '/{{kind}}/{{page}}',
            kinds: [
              { title: '玄幻', url: 'xuanhuan' },
              { title: '都市', url: 'dushi' },
            ],
          },
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleExploreKinds).toHaveLength(2) // 入库时已映射
    await reg.edit(() => {
      const rules = pick(reg.list(), 0).rules as unknown as Record<string, unknown>
      // 模拟存量库：发现面键整批缺席（动态键删除走 Reflect，与 `normalize.ts` 同一写法）
      for (const k of Object.keys(rules)) if (k.startsWith('ruleExplore')) Reflect.deleteProperty(rules, k)
    })
    await reg.flush()
    const rules = pick((await SourceRegistry.load(dir)).list(), 0).rules
    expect(rules.ruleExploreUrl).toBe('/{{kind}}/{{page}}') // 只补空数组的实现这里是 null
    expect(rules.ruleExploreKinds).toEqual([
      { title: '玄幻', url: 'xuanhuan' },
      { title: '都市', url: 'dushi' },
    ])
    expect(rules.ruleExploreList).toBeNull() // ruleFind 没带 ruleSearch → 整套不给
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleExploreKinds).toHaveLength(2) // 二次 load 幂等
  })
  it('发现面补推不覆盖在场且非空的值：新入库源已有的值不被第二条路改写', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          name: '手改',
          url: 'https://manual.example.com',
          ruleContent: { content: '.con' },
          ruleFind: { url: '/{{kind}}/{{page}}', kinds: [{ title: '玄幻', url: 'xuanhuan' }] },
        }),
      ),
    )
    // 键在场且与 raw 派生值不同——同值夹具下「只填缺席」与「恒覆盖」同绿，这条用例才可证伪
    await reg.edit(() => {
      pick(reg.list(), 0).rules.ruleExploreUrl = '/manual/{{page}}'
    })
    await reg.flush()
    const rules = pick((await SourceRegistry.load(dir)).list(), 0).rules
    expect(rules.ruleExploreUrl).toBe('/manual/{{page}}') // 恒覆盖的实现会把它改成 /{{kind}}/{{page}}
    expect(rules.ruleExploreKinds).toEqual([{ title: '玄幻', url: 'xuanhuan' }])
  })
  it('存量 legado 源在 load 时按 raw 补上发现面；第二次 load 无改动（幂等，且迁移即落盘）', async () => {
    const dir = await tmp()
    const staleRaw = {
      bookSourceName: '甲',
      bookSourceUrl: 'https://a.com',
      ruleContent: '@css:#c@text',
      exploreUrl: '玄幻::/xh/{{page}}',
      ruleExplore: { bookList: '.e@li', name: 'tag.a@text' },
    }
    // 存量形状：发现面十一键**在场但全是空**，而 raw 里有 legado 的 exploreUrl/ruleExplore。
    // 手写 sources.json 而不是 edit(add)——后者入库的源已带新派生值，构造不出这个形状。
    const stale = {
      id: 's1',
      name: '甲',
      baseUrl: 'https://a.com',
      enabled: true,
      type: 'text',
      groups: [],
      status: 'unverified',
      importedAt: 0,
      raw: staleRaw,
      rules: {
        ruleExploreKinds: [],
        ruleExploreUrl: null,
        ruleExploreList: null,
        ruleExploreName: null,
        ruleExploreAuthor: null,
        ruleExploreBookUrl: null,
        ruleExploreCoverUrl: null,
        ruleExploreIntro: null,
        ruleExploreKind: null,
        ruleExploreLastChapter: null,
        ruleExploreWordCount: null,
      },
    }
    await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify([stale]), 'utf8')

    const reg = await SourceRegistry.load(dir)
    expect(must(reg.get('s1'), 'reg 里查到的那一条').rules.ruleExploreKinds).toEqual([
      { title: '玄幻', url: '/xh/{{page}}' },
    ])
    expect(must(reg.get('s1'), 'reg 里查到的那一条').rules.ruleExploreList).toBe('.e@li')
    expect(must(reg.get('s1'), 'reg 里查到的那一条').rules.ruleExploreName).toBe('tag.a@text')

    // 幂等的证据必须是**文件层**的，不能是「再 load 一次值相同」：「当前值为空就写、哪怕派生值
    // 也是空」那种实现写回的是同一个空值，逐字段比值全等，代价却是每次启动重写整库。这里钉的是
    // 「changed → dirty → flush 那条链第二次没被走」。先把 mtime 拨到一个整块的时间再核回原值，
    // 不赌文件系统的时间戳粒度（粒度粗于写间隔时，「两次读到的 mtime 相等」会假绿）。
    const file = path.join(dir, 'sources.json')
    const epoch = new Date('2020-01-01T00:00:00Z')
    await fs.utimes(file, epoch, epoch)
    const bytesBefore = await fs.readFile(file, 'utf8')
    const again = await SourceRegistry.load(dir)
    expect(must(again.get('s1'), 'again 里查到的那一条').rules).toEqual(must(reg.get('s1'), 'reg 里查到的那一条').rules)
    const after = await fs.stat(file)
    expect([after.mtimeMs, await fs.readFile(file, 'utf8')]).toEqual([epoch.getTime(), bytesBefore])
  })
  // load 侧这条补推不许自成 raw 的**第二份**规则解释：只认对象容器、且容器优先于平铺——
  // 与导入侧（flattenDialect：字符串化容器照解析、平铺优先）在两种形态上分岔。恒覆盖配上这样
  // 的第二份解释，会把导入侧派生的正确值改写掉（抹成 null 或换成另一处的值），且落盘后看不出来。
  it('init 往返：字符串化 ruleBookInfo 容器不被 load 抹成 null', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '字符串容器 init',
          bookSourceUrl: 'https://str-init.example.com',
          ruleContent: 'x',
          ruleBookInfo: JSON.stringify({ init: '$.data', name: '$.name' }),
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleDetailInit).toBe('$.data') // 导入侧解析了字符串化容器
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleDetailInit).toBe('$.data')
  })
  it('init 往返：平铺与容器并存时 load 与导入侧同一优先级（平铺优先）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '两说 init',
          bookSourceUrl: 'https://two-init.example.com',
          ruleContent: 'x',
          ruleDetailInit: '$.flat',
          ruleBookInfo: { init: '$.nested' },
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleDetailInit).toBe('$.flat') // 导入侧：平铺优先（setIfVacant）
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleDetailInit).toBe('$.flat')
  })
  it('单一读路让恒覆盖幂等：ruleDetailInit 被写坏成 null 的存量在 load 时按 raw 修复', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '受损存量',
          bookSourceUrl: 'https://damaged.example.com',
          ruleContent: 'x',
          ruleBookInfo: JSON.stringify({ init: '$.data', name: '$.name' }),
        }),
      ),
    )
    await reg.edit(() => {
      const s = pick(reg.list(), 0)
      s.rules.ruleDetailInit = null // 模拟已被写坏并落盘的存量
    })
    await reg.flush()
    const re = pick((await SourceRegistry.load(dir)).list(), 0)
    expect(re.rules.ruleDetailInit).toBe('$.data')
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleDetailInit).toBe('$.data') // 二次 load 幂等
  })
  it('存量 rules 缺 bookUrlPattern 而 raw 带值 → load 按 raw 重推（不重推则声明了它的源照旧只跑列表规则，嗅探形同没写）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '嗅探',
          bookSourceUrl: 'https://sniff.example.com',
          ruleContent: 'x',
          bookUrlPattern: 'https://sniff\\.example\\.com/book/\\d+/',
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.bookUrlPattern).toBe('https://sniff\\.example\\.com/book/\\d+/')
    await reg.edit(() => {
      delete (pick(reg.list(), 0).rules as unknown as Record<string, unknown>).bookUrlPattern // 存量形状：键缺席
    })
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.bookUrlPattern).toBe(
      'https://sniff\\.example\\.com/book/\\d+/',
    )
  })
  it('存量 rules 缺 kind/wordCount 四键 → load 按 raw 补推（不补则已入库的源在分类与字数面恒为空）', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '分类',
          bookSourceUrl: 'https://kind.example.com',
          ruleContent: 'x',
          searchUrl: 'https://kind.example.com/s?q={{key}}',
          ruleSearch: { bookList: '.b', name: 'tag.a@text', kind: 'tag.span@class', wordCount: '12345' },
          ruleBookInfo: { name: 'tag.h1@text', kind: '.cat@text' },
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleKind).toBe('tag.span@class') // 入库时已映射
    await reg.edit(() => {
      const rules = pick(reg.list(), 0).rules as unknown as Record<string, unknown>
      for (const k of ['ruleKind', 'ruleWordCount', 'ruleDetailKind', 'ruleDetailWordCount'])
        Reflect.deleteProperty(rules, k)
    })
    await reg.flush()
    const rules = pick((await SourceRegistry.load(dir)).list(), 0).rules as unknown as Record<string, unknown>
    expect(rules.ruleKind).toBe('tag.span@class')
    expect(rules.ruleWordCount).toBe('12345')
    expect(rules.ruleDetailKind).toBe('.cat@text')
    expect(rules.ruleDetailWordCount).toBeNull() // raw 没有 → 键恒在场为 null
  })
  it('补推只填缺席键：新入库源已有的值不被第二条路改写', async () => {
    const { dir, reg } = await fresh()
    // 两条读路的**优先级不同**：导入侧平铺优先（setIfVacant），raw 重推侧容器优先（inBox 先取）——
    // 夹具要让两处给出**不同的值**，这条用例才有可证伪性：同值夹具下「只填缺席」与「恒覆盖」同绿
    // （同值夹具下两路算出同一个值，改坏了也照绿）。
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '两说',
          bookSourceUrl: 'https://two.example.com',
          ruleContent: 'x',
          ruleKind: 'tag.flat@text',
          ruleSearch: { bookList: '.b', name: 'tag.a@text', kind: 'tag.nested@text' },
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleKind).toBe('tag.flat@text') // 导入侧：平铺优先
    await reg.flush()
    const rules = pick((await SourceRegistry.load(dir)).list(), 0).rules as unknown as Record<string, unknown>
    expect(rules.ruleKind).toBe('tag.flat@text') // 恒覆盖的实现会把它改成 tag.nested@text
  })
  it('字符串化容器的值照旧由导入侧解析，load 不推翻它', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: '字符串容器',
          bookSourceUrl: 'https://str.example.com',
          ruleContent: 'x',
          ruleSearch: JSON.stringify({ bookList: '.b', name: 'tag.a@text', kind: 'tag.i@text' }),
        }),
      ),
    )
    expect(pick(reg.list(), 0).rules.ruleKind).toBe('tag.i@text')
    await reg.flush()
    expect(pick((await SourceRegistry.load(dir)).list(), 0).rules.ruleKind).toBe('tag.i@text')
  })
})

describe('load 分组迁移（逗号粘连存量收敛）', () => {
  it('早期形态「A,B 一段」在 load 时拆开并落盘；幂等', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    // 回灌脏数据（只按 `\` 拆分组的产物）——直改活体对象，包进 edit 以标脏落盘
    await reg.edit(() => {
      src.groups = ['快速书源 ⚡,通常书源 📂', '小说']
    })
    await reg.flush()
    const reg2 = await SourceRegistry.load(dir)
    expect(must(reg2.get(src.id), 'reg2 里查到的那一条').groups).toEqual(['快速书源 ⚡', '通常书源 📂', '小说'])
    expect(must((await SourceRegistry.load(dir)).get(src.id), '读到的那一条').groups) // 再载不变（幂等）
      .toEqual(['快速书源 ⚡', '通常书源 📂', '小说'])
  })
})
describe('load 名称迁移（前缀图标收敛）', () => {
  it('⚡📂打头的装饰前缀在 load 时剥掉并落盘；幂等', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit(() => {
      src.name = '⚡📂旧名'
    }) // 回灌脏数据（带装饰前缀的名字）
    await reg.flush()
    const reg2 = await SourceRegistry.load(dir)
    expect(must(reg2.get(src.id), 'reg2 里查到的那一条').name).toBe('旧名')
    expect(must((await SourceRegistry.load(dir)).get(src.id), '读到的那一条').name).toBe('旧名') // 再载不变（幂等）
  })
})

describe('edit 原子变更 + 合并落盘', () => {
  it('edit 后不 flush：内存可见、磁盘未写；flush 后重载一致', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(reg.get(src.id)).toBeTruthy() // 内存即见
    await expect(fs.readFile(path.join(dir, 'sources.json'), 'utf8')).rejects.toThrow() // 磁盘未写
    await reg.flush()
    expect(must((await SourceRegistry.load(dir)).get(src.id), '读到的那一条').name).toBe('A')
  })
  it('20 次变更阈值强制落盘（无需 flush 即重载可见）', async () => {
    const { dir, reg } = await fresh()
    for (let i = 0; i < 20; i++) {
      await reg.edit((tx) =>
        tx.add(normalizeSource({ ...raw, bookSourceName: `S${i}`, bookSourceUrl: `https://s${i}.com` })),
      )
    }
    expect((await SourceRegistry.load(dir)).list()).toHaveLength(20) // 第 20 次触发强制写
  })
  it('并发 edit：两次变更都完整生效、互不吞并', async () => {
    const { dir, reg } = await fresh()
    const [a] = await Promise.all([
      reg.edit((tx) => tx.add(normalizeSource(raw))),
      reg.edit((tx) => tx.add(normalizeSource({ ...raw, bookSourceName: 'B', bookSourceUrl: 'https://b.com' }))),
    ])
    expect(reg.list()).toHaveLength(2)
    await reg.flush()
    expect((await SourceRegistry.load(dir)).list()).toHaveLength(2)
    expect(a.id).toBeTruthy()
  })
  it('多步编辑抛错回滚列表、行引用、索引及待写的内容', async () => {
    const { dir, reg } = await fresh()
    const list = reg.list()
    const first = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    const second = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    const enabled = first.enabled
    await expect(
      reg.edit((tx) => {
        tx.setEnabled(first.id, !enabled)
        tx.setAuth(first.id, { cookies: { token: 'x' } })
        tx.replace(first.id, normalizeSource(raw))
        const added = tx.add(normalizeSource(raw))
        tx.removeAll([first.id, added.id, second.id])
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(reg.list()).toBe(list)
    expect(list).toEqual([first, second])
    expect(reg.get(first.id)).toBe(first)
    expect(reg.get(second.id)).toBe(second)
    expect(first.enabled).toBe(enabled)
    expect(first).not.toHaveProperty('auth')
    await reg.flush()
    expect((await SourceRegistry.load(dir)).list()).toEqual(list)
  })
})

describe('能力表持久化（最小必要默认 + 授权跨重导入保留）', () => {
  it('新源带默认能力表：私网 / WebView / 文件系统拒绝，同站 Cookie 保留；raw 不被写脏', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(must(reg.get(src.id), '新源').capabilities).toEqual(DEFAULT_CAPABILITIES)
    expect(reg.toPublic(must(reg.get(src.id), '新源')).capabilities).toEqual(DEFAULT_CAPABILITIES)
    // 能力不是书源格式字段：落盘时只能待顶层，不能混进 raw（否则一次导出就把内部授权带给别人）
    await reg.flush()
    const onDisk = JSON.parse(await fs.readFile(join(dir, 'sources.json'), 'utf8')) as Array<Record<string, unknown>>
    expect(pick(onDisk, 0).raw).toEqual(raw)
    expect(pick(onDisk, 0).capabilities).toEqual(DEFAULT_CAPABILITIES)
  })

  it('setCapabilities：授予/撤销都落盘；未知 id 返回 false', async () => {
    const { dir, reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    expect(await reg.edit((tx) => tx.setCapabilities(src.id, { net: 'private', webview: true }))).toBe(true)
    expect(must(reg.get(src.id), '授予后').capabilities).toMatchObject({ net: 'private', webview: true })
    await reg.flush()
    const reloaded = await SourceRegistry.load(dir)
    expect(must(reloaded.get(src.id), '重载后').capabilities).toMatchObject({ net: 'private', webview: true })
    expect(await reloaded.edit((tx) => tx.setCapabilities(src.id, { net: 'public', webview: false }))).toBe(true)
    expect(must(reloaded.get(src.id), '撤销后').capabilities).toEqual(DEFAULT_CAPABILITIES)
    expect(await reloaded.edit((tx) => tx.setCapabilities('nope', { net: 'private' }))).toBe(false)
  })

  it('replace（同址重导入）保留用户授予，不把权限重置成默认', async () => {
    const { reg } = await fresh()
    const src = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.edit((tx) => tx.setCapabilities(src.id, { net: 'private' }))
    await reg.edit((tx) => tx.replace(src.id, normalizeSource({ ...raw, bookSourceName: 'A2' })))
    expect(must(reg.get(src.id), 'replace 后的那一条')).toMatchObject({
      name: 'A2',
      capabilities: { net: 'private', cookie: 'site', webview: false },
    })
  })

  it('存量缺字段在 load 时收敛成默认并落盘；手改的非法值回落最保守档', async () => {
    const dir = await tmp()
    const stored = must(normalizeSource(raw).source, '归一化后的 source')
    const legacy = [
      { ...stored, id: 'a', name: 'A', status: 'unverified', importedAt: 0 },
      {
        ...stored,
        id: 'b',
        name: 'B',
        status: 'unverified',
        importedAt: 0,
        capabilities: { net: 'lan', cookie: 'all', webview: 'yes' },
      },
    ]
    await fs.writeFile(join(dir, 'sources.json'), JSON.stringify(legacy))
    const reg = await SourceRegistry.load(dir)
    expect(must(reg.get('a'), '旧源 a').capabilities).toEqual(DEFAULT_CAPABILITIES)
    expect(must(reg.get('b'), '旧源 b').capabilities).toEqual(DEFAULT_CAPABILITIES)
    const onDisk = JSON.parse(await fs.readFile(join(dir, 'sources.json'), 'utf8')) as Array<Record<string, unknown>>
    expect(pick(onDisk, 0).capabilities).toEqual(DEFAULT_CAPABILITIES)
    expect(pick(onDisk, 1).capabilities).toEqual(DEFAULT_CAPABILITIES)
  })

  it('只有 filesystem 非法时也写回收敛（幂等判等覆盖全表）', async () => {
    const dir = await tmp()
    const stored = must(normalizeSource(raw).source, '归一化后的 source')
    await fs.writeFile(
      join(dir, 'sources.json'),
      JSON.stringify([
        {
          ...stored,
          id: 'c',
          name: 'C',
          status: 'unverified',
          importedAt: 0,
          capabilities: { ...DEFAULT_CAPABILITIES, filesystem: 'read' },
        },
      ]),
    )
    const reg = await SourceRegistry.load(dir)
    expect(must(reg.get('c'), '源 c').capabilities).toEqual(DEFAULT_CAPABILITIES)
    const onDisk = JSON.parse(await fs.readFile(join(dir, 'sources.json'), 'utf8')) as Array<Record<string, unknown>>
    expect(pick(onDisk, 0).capabilities).toEqual(DEFAULT_CAPABILITIES)
  })
})

describe('SourceRegistry 卸载闸（同目录交接）', () => {
  it('dispose 等齐封闸前最后一笔落盘；封闸后 edit 拒绝、不再写盘', async () => {
    const { dir, reg } = await fresh()
    await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.dispose() // 封闸：封闸前已排程的防抖写在 dispose 里落盘
    const sealed = await SourceRegistry.load(dir)
    expect(sealed.list().map((s) => s.name)).toEqual(['A'])

    // 封闸后的任何写入（迟到探针 / 管理编辑 / 导入）一律拒绝
    await expect(reg.edit((tx) => tx.setEnabled(must(sealed.list()[0], 'A 行').id, false))).rejects.toThrow(/写闸/)
    await expect(
      reg.edit((tx) => tx.add(normalizeSource({ ...raw, bookSourceName: 'B', bookSourceUrl: 'https://b.com' }))),
    ).rejects.toThrow(/写闸/)
    // 过了防抖窗口磁盘仍是封闸那一刻的那份：迟到改的内存快照没有被写回
    await new Promise((r) => setTimeout(r, 200))
    const after = await SourceRegistry.load(dir)
    expect(after.list().map((s) => s.name)).toEqual(['A'])
    await reg.flush() // 封闸后的 flush 照常可用（无挂起写）
  })
})
