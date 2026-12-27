import { expect, it } from 'vitest'
import type {
  EnabledReceipt,
  RemoveReceipt,
  SourceCapabilities,
  SourceProbeReply,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { pick } from '../support/fixture.js'
import { readingApi, errorOf, valueOf } from '../server/api/helpers.js'

const BASE = 'https://s.com'
// 同一页既给旧规则（a 文本）也给新规则（strong 文本）的素材：重导入后探针读出的书名即证明规则真的换了
const SEARCH_HTML =
  '<html><body><div class="b"><a href="/book/1/">旧名</a><strong>改后书名</strong><span>唐家</span></div></body></html>'

/** 初版书源：书名取链接文本 */
const RAW_V1 = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleContent: '@css:#content@text',
}

/** 编辑版：改名 + 换书名规则（探针会读出 strong 里的书名） */
const RAW_V2 = { ...RAW_V1, bookSourceName: 'S·改', ruleBookName: 'tag.strong@text' }

/** 恶意编辑：夹带能力位——普通编辑/导入路径不认这一格，已授予的权限必须原样保留 */
const RAW_V3 = { ...RAW_V2, capabilities: { net: 'public', cookie: 'none', webview: false } }

it('导入 → 编辑 → 授权 → 启停 → 删除', async () => {
  const { api, importSource } = await readingApi((url) => (url.includes('/search') ? SEARCH_HTML : null))
  const listed = async () => valueOf<SourcePublic[]>(await api('sources'))
  async function onlySource() {
    const list = await listed()
    expect(list).toHaveLength(1)
    return pick(list, 0)
  }

  const initial = await importSource(RAW_V1)
  expect(initial).toMatchObject({ kind: 'import', phase: 'done', counts: { ok: 1, replaced: 0, failed: 0 } })

  const source = await onlySource()
  const sourceId = source.id
  expect(source).toMatchObject({
    name: 'S',
    baseUrl: BASE,
    status: 'unverified',
    enabled: true,
    aiSearch: false,
    hasAuth: false,
    hasLoginUrl: false,
    groups: [],
  })
  // 能力表是读面的一部分，默认最小必要授权
  expect(source.capabilities).toMatchObject({ net: 'public', cookie: 'site', webview: false, filesystem: 'none' })
  expect(typeof source.capabilities.cpuMs).toBe('number')
  expect(typeof source.capabilities.memoryMb).toBe('number')
  // 原文与规则只落盘：公开投影里既没有这些键，序列化后也不该出现规则字面量
  expect(source).not.toHaveProperty('raw')
  expect(source).not.toHaveProperty('rules')
  expect(source).not.toHaveProperty('auth')
  expect(JSON.stringify(source)).not.toContain('ruleBookList')

  const edited = await importSource(RAW_V2)
  expect(edited).toMatchObject({ phase: 'done', counts: { ok: 0, replaced: 1, failed: 0 } })

  const renamed = await onlySource()
  expect(renamed.id).toBe(source.id)
  expect(renamed.name).toBe('S·改')
  expect(renamed.importedAt).toBeGreaterThanOrEqual(source.importedAt)

  const postCapabilities = (body: unknown) =>
    api(`sources/${sourceId}/capabilities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const defaults = (await onlySource()).capabilities
  const granted = await valueOf<SourceCapabilities>(await postCapabilities({ net: 'private', webview: true }))
  expect(granted).toEqual({ ...defaults, net: 'private', webview: true })
  expect((await onlySource()).capabilities).toEqual(granted)

  for (const bad of [{ filesystem: 'read' }, { net: 'lan' }, { webview: 'yes' }]) {
    const res = await postCapabilities(bad)
    expect(res.status, JSON.stringify(bad)).toBe(400)
    expect((await errorOf(res)).code, JSON.stringify(bad)).toBe('BadRequest')
  }
  // 400 之后状态不变：授权位只能被明确授予/撤销改写
  expect((await onlySource()).capabilities).toEqual(granted)

  const unknown = await api('sources/no-such-source/capabilities', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ net: 'private' }),
  })
  expect(unknown.status).toBe(404)
  expect((await errorOf(unknown)).code).toBe('NotFound')

  const injected = await importSource(RAW_V3)
  expect(injected).toMatchObject({ phase: 'done', counts: { replaced: 1 } })

  const after = await onlySource()
  expect(after.name).toBe('S·改')
  // 编辑路径无权改授权：RAW_V3 里的 public/none/false 三格没有落地
  expect(after.capabilities).toEqual(granted)

  const probe = await valueOf<SourceProbeReply>(await api(`sources/${sourceId}/probe`, { method: 'POST' }))
  expect(probe).toMatchObject({ ok: true, itemCount: 1, firstTitle: '改后书名', status: 'verified' })
  expect((await onlySource()).status).toBe('verified')

  const off = await valueOf<EnabledReceipt>(
    await api(`sources/${sourceId}/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }),
  )
  expect(off).toEqual({ enabled: false })
  const disabled = await onlySource()
  expect(disabled.enabled).toBe(false)
  expect(disabled.name).toBe('S·改')

  const on = await valueOf<EnabledReceipt>(
    await api(`sources/${sourceId}/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }),
  )
  expect(on).toEqual({ enabled: true })
  expect((await onlySource()).enabled).toBe(true)

  const removed = await valueOf<RemoveReceipt>(await api(`sources/${sourceId}`, { method: 'DELETE' }))
  expect(removed).toEqual({ removed: true })
  expect(await listed()).toEqual([])

  const again = await api(`sources/${sourceId}`, { method: 'DELETE' })
  expect(again.status).toBe(200)
  expect(await valueOf<RemoveReceipt>(again)).toEqual({ removed: false })

  expect((await api(`sources/${sourceId}/probe`, { method: 'POST' })).status).toBe(404)
})
