import { describe, expect, it } from 'vitest'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolOutputDefinition } from '@deepseek-ai/dsh-tools'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { BookNotOnShelfError } from '@dsh-novel/server/services/http/errors.js'
import type { ChapterEntry, MergedBook, ShelfBook } from '@dsh-novel/shared/wire.js'
import { SEARCH_BOOKS_CAP } from '@dsh-novel/shared/wire.js'
import { buildTools, registerTools } from '@dsh-novel/server/tools/tools.js'
import type { ToolsCtxLike } from '@dsh-novel/server/tools/tools.js'
import { TOC_CHAPTERS_CAP, TOC_RENDER_CAP } from '@dsh-novel/server/tools/render.js'
import { must, pick } from '../../support/fixture.js'
import { requestUrlOf } from '../../support/fetch-input.js'
import { makeTempDir, trackService } from '../../temp-dir.js'

/** 三条 .b：① 含关键词且带作者、② 与关键词无涉、③ 含关键词而无作者 span。
 *  ②③ 分工：② 钉「疑似无关整条不进输出」、③ 让「kept 内」与「缺键投影」两条判据同处可钉。 */
const SEARCH_HTML =
  '<html><body>' +
  '<div class="b"><a href="/book/1/">斗罗</a><span>唐家</span></div>' +
  '<div class="b"><a href="/book/2/">无名书</a></div>' +
  '<div class="b"><a href="/book/3/">斗罗外传</a></div>' +
  '</body></html>'
const TOC_HTML = '<html><body><div class="b ch"><a href="/c/1.html">第一章</a></div></body></html>'
const CONTENT_HTML = '<html><body><div id="content">正文内容</div></body></html>'
const rawSource = {
  bookSourceName: 'S',
  bookSourceUrl: 'https://s.com',
  searchUrl: 'https://s.com/search?q={{key}}',
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}
/** 工具体从 `exec.signal` 取取消位（六个 execute 里搜索/探针真贯通到抓取层，其余在入口与落写前查）：
 *  按 harness 的 ToolRunContext 位置交一份最小面，与 tests/tools/{tool-declarations,schema-contract}.test.ts
 *  同一手法。 */
const exec = { signal: new AbortController().signal } as never

/** 工具 execute 的静态返回是 `unknown`（harness 契约：出参形状由各工具的 output.schema 声明，
 *  逐键钉在 tests/tools/schema-contract.test.ts）。用例读到的形状在这里点名声明一次：
 *  读错字段会在读的时候炸，而不是靠 any 蒙过去。 */
interface SearchOut {
  books: MergedBook[]
  failed: Array<{ sourceId: string; sourceName: string; code: string; message: string }>
  searched: number
  eligible: number
  answered: number
  filtered: number
  truncated?: string
}
interface ReadOut {
  sourceId: string
  bookKey: string
  chapterIndex: number
  chapterName: string
  text: string
}
interface ChapterRow extends ChapterEntry {
  chapterIndex: number
}
interface TocOut {
  sourceId: string
  bookKey: string
  total: number
  chapters: ChapterRow[]
}
interface ImportOutcome {
  sourceId?: string
  name: string
  ok: boolean
  dupSkipped?: boolean
  missing: Array<{ field: string; reason?: string }>
  warnings?: string[]
}
interface ImportOut {
  outcomes: ImportOutcome[]
}
interface ShelfOut {
  action: string
  books?: ShelfBook[]
  book?: ShelfBook
  removed?: boolean
}
interface SourceRow {
  sourceId: string
  name: string
  baseUrl: string
  enabled: boolean
  aiSearch: boolean
  type: string
  status: string
}
interface SourceOut {
  action: string
  sources?: SourceRow[]
  sourceId?: string
  enabled?: boolean
  aiSearch?: boolean
  removed?: boolean
  status?: string
  ok?: boolean
  itemCount?: number
  firstTitle?: string | null
  error?: { code: string; message: string }
  probedAt?: number
}

/** lossless JSON 兜底：值为 undefined 的属性键会让 harness 拒收整个工具输出
 *（"value is not lossless JSON"——真实结果被吞）。递归断言输出里没有任何 undefined。 */
const hasUndefined = (x: unknown): boolean =>
  typeof x === 'undefined' ||
  (Array.isArray(x) ? x.some(hasUndefined) : typeof x === 'object' && x !== null && Object.values(x).some(hasUndefined))

let sourceId = '' // 门面已无清单读口（凭据红线）——id 由 importOne 返回值接住
async function svc(): Promise<ReadingService> {
  const dir = await makeTempDir('novel-tools-')
  const s = trackService(
    await ReadingService.create({
      dir,
      // 站点替身按 URL 分流：fetchImpl 的面就是 `typeof globalThis.fetch`，参数照它收窄即可
      fetchImpl: async (input: RequestInfo | URL) => {
        const u = requestUrlOf(input)
        const body = u.includes('/search')
          ? SEARCH_HTML
          : u.includes('/c/1.html')
            ? CONTENT_HTML
            : u.includes('/book/1')
              ? TOC_HTML
              : null
        return body === null
          ? new Response('', { status: 404 })
          : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    }),
  )
  sourceId = must((await s.importOne(rawSource)).sourceId, 'importOne 受理的 sourceId')
  await s.probe(sourceId) // 导入不探针——搜索用例要 verified 态，显式探一次
  await s.setAiSearch(sourceId, true) // AI 工具只搜已标记源：夹具显式标记，不靠导入缺省
  return s
}
const run = async <T>(s: ReadingService, name: string, args: unknown): Promise<T> => {
  const tool = must(
    buildTools(s).find((t) => t.name === name),
    `工具 ${name}`,
  )
  return (await tool.execute(args, exec)) as T
}
/** render 的产物是 content 块数组，拼回一句文本才是模型读到的那一份——文案断言只能量这里。
 *  入参类型取自 harness 的 ToolOutputDefinition，不在测试里放宽成 any：render 只认规范 JSON 值 */
const asText = (blocks: unknown): string =>
  (blocks as Array<{ type: 'text'; text: string }>).map((c) => c.text).join('')
const renderOf = (s: ReadingService, name: string, args: unknown, value: unknown): string =>
  asText(
    must(
      buildTools(s).find((t) => t.name === name),
      `工具 ${name}`,
    )
      // render 的 value 位是规范 JSON 值：上面各 Out 声明的就是规范值形状，交出去这一处不丢检查
      .output.render(args, value as Parameters<ToolOutputDefinition['render']>[1]),
  )

describe('agent 工具六件套', () => {
  it('工具名齐 6 个且全部带 dshnovel_ 前缀（防生态撞名——宿主重名直接抛错）；dshnovel_search 按书返回且不摆疑似无关', async () => {
    const s = await svc()
    const names = buildTools(s)
      .map((t) => t.name)
      .sort()
    expect(names).toEqual([
      'dshnovel_import_source',
      'dshnovel_read',
      'dshnovel_search',
      'dshnovel_shelf',
      'dshnovel_source',
      'dshnovel_toc',
    ])
    // 名字集合是占位锁：新增/改名工具必须显式过这条——前缀是与生态其他插件的硬边界
    for (const n of names) expect(n.startsWith('dshnovel_'), `${n} 缺 dshnovel_ 前缀`).toBe(true)
    const v = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    // 按书视图：档序在前（exact 的斗罗先于 contains 的斗罗外传）；无名书与关键词无涉 ⇒ 整行不进输出
    //（与用户看到的默认视野同一份，模型不该多看见一条）。列表式 toEqual 同时钉住「谁不进」与档序。
    expect(v.books.map((b) => b.title)).toEqual(['斗罗', '斗罗外传'])
    expect(pick(v.books, 0)).toMatchObject({ title: '斗罗', author: '唐家', relevance: 'exact', sourceCount: 1 })
    // 逐源行的 sourceId 必须留在册——bookKey 单独不够，其他工具调用要行自己那一家的 id
    expect(pick(pick(v.books, 0).sources, 0)).toMatchObject({
      sourceId,
      sourceName: 'S',
      title: '斗罗',
      url: 'https://s.com/book/1/',
    })
    expect(pick(v.books, 1).relevance).toBe('contains')
    expect(v.failed).toEqual([])
    expect(JSON.stringify(v)).not.toContain('raw') // 凭据/原文红线
    // 覆盖面三读数：跑了几家、几家干净答话、几条因不相关被移出默认视野——
    // 「没人答话」与「答了但全不相关」是两个可区分的事实，空 books 不许冒充「没找到」。
    expect({ searched: v.searched, eligible: v.eligible, answered: v.answered, filtered: v.filtered }).toEqual({
      searched: 1,
      eligible: 1,
      answered: 1,
      filtered: 1,
    })
    expect('truncated' in v).toBe(false) // 缺席=没截断：上限读数不许常驻
    // 工具面真实输出整键缺席（project() 自身的形状纪律由 tests/tools/project.test.ts 钉住）——
    // 这里是唯一证明 execute 真走了 project() 而非绕过的地方；hasUndefined 只管值不许是 undefined，管不到键。
    expect('author' in pick(v.books, 1)).toBe(false)
    expect('author' in pick(pick(v.books, 1).sources, 0)).toBe(false)
    expect(hasUndefined(v)).toBe(false)
  })
  it('dshnovel_search：只搜 AI 标记源——未标记的启用源一发请求都不发，eligible=0 时给配置指引', async () => {
    let calls = 0
    const dir = await makeTempDir('novel-ai-pool-')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () => {
          calls += 1
          return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
      }),
    )
    const id = must((await s.importOne(rawSource)).sourceId, 'importOne 受理的 sourceId')
    // 导入缺省 aiSearch=false：源已启用，但 AI 工具不该碰它
    const none = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    expect(none).toMatchObject({ books: [], searched: 0, eligible: 0 })
    expect(calls, '未标记 AI 搜索的源不该发请求').toBe(0)
    const say = renderOf(s, 'dshnovel_search', { keyword: '斗罗' }, none)
    expect(say).toContain('本轮没有候选源')
    expect(say).toContain('还没标记 AI 搜索源')
    // 标记后只跑这一家；显式 sourceIds 也只能在 AI 集合内收窄
    await s.setAiSearch(id, true)
    const marked = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    expect(marked).toMatchObject({ searched: 1, eligible: 1 })
    const narrowed = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗', sourceIds: [id] })
    expect(narrowed).toMatchObject({ searched: 1, eligible: 1 })
    const stranger = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗', sourceIds: ['not-an-ai-source'] })
    expect(stranger).toMatchObject({ books: [], searched: 0, eligible: 0 })
    const emptyHint = renderOf(s, 'dshnovel_search', { keyword: '斗罗', sourceIds: ['not-an-ai-source'] }, stranger)
    expect(emptyHint).toContain('sourceIds 收窄到空')
    // 显式空数组＝点名零家的收窄请求（ADR-0097 决定 3）：零请求零候选，不落回「搜全部已标记」
    const empty = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗', sourceIds: [] })
    expect(empty).toMatchObject({ books: [], searched: 0, eligible: 0 })
    expect(calls, '显式空数组不该落回全量（marked/narrowed 各发过一次，此后不增）').toBe(2)
  })
  it('dshnovel_search：books 为空时分得开「没人答话」「答了但全不相关」「答了但 0 条」（三读数 + failed 逐家点名）', async () => {
    const dir = await makeTempDir('novel-disclose-')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async (input: RequestInfo | URL) => {
          const u = requestUrlOf(input)
          // A 家答话但唯一一条与关键词无涉；B 家直接 404（本轮没答话）
          if (u.includes('/searchA')) {
            return new Response('<html><body><div class="b"><a href="/a/1/">射雕</a></div></body></html>', {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            })
          }
          // C 家的搜索页是空列表：干净答话、0 命中——本仓口径「0 命中是结果不是失败」，
          // 所以 answered 认的是有没有 error，不是有没有货。按命中数计会让「答了但全不相关」与
          // 「答了但这本没有」重新焊成一团，三读数存在的理由就没了。
          if (u.includes('/searchC')) {
            return new Response('<html><body></body></html>', {
              headers: { 'content-type': 'text/html; charset=utf-8' },
            })
          }
          return new Response('', { status: 404 })
        },
      }),
    )
    await s.importOne({
      ...rawSource,
      bookSourceName: 'A',
      bookSourceUrl: 'https://a.com',
      searchUrl: 'https://a.com/searchA?q={{key}}',
    })
    const idB = must(
      (
        await s.importOne({
          ...rawSource,
          bookSourceName: 'B',
          bookSourceUrl: 'https://b.com',
          searchUrl: 'https://b.com/searchB?q={{key}}',
        })
      ).sourceId,
      'importOne 受理的 sourceId',
    )
    await s.importOne({
      ...rawSource,
      bookSourceName: 'C',
      bookSourceUrl: 'https://c.com',
      searchUrl: 'https://c.com/searchC?q={{key}}',
    })
    for (const src of s.searchPlan().sourceIds) await s.setAiSearch(src, true)
    const v = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    expect(v.books).toEqual([])
    // 界面上这一轮是「相关 0 · 共 1」外加折叠；工具面没有折叠，只能靠读数分开几回事——
    // C 家计入 answered 却不给 filtered 添一笔
    expect({ searched: v.searched, eligible: v.eligible, answered: v.answered, filtered: v.filtered }).toEqual({
      searched: 3,
      eligible: 3,
      answered: 2,
      filtered: 1,
    })
    expect(v.failed).toEqual([expect.objectContaining({ sourceId: idB, sourceName: 'B' })])
    expect(typeof pick(v.failed, 0).code).toBe('string')
    expect(hasUndefined(v)).toBe(false)
    // 三读数进了结构字段还不算交付：模型读的是文案里「答话 N 家」那一分句，它得在场上
    const say = renderOf(s, 'dshnovel_search', { keyword: '斗罗' }, v)
    expect(say).toContain('0 本（跑了 3 家、答话 2 家、滤去 1 条不相关）')
    // books 为空时摘要行直接接「未答话」那一行——那里多出来的空行是一条不存在的分隔
    expect(say).not.toContain('\n\n')
  })
  it('dshnovel_search：本数超过返回上限时 truncated 如实报数，且那一支的输出过自身 schema', async () => {
    const dir = await makeTempDir('novel-truncated-')
    // 上限之上的那一支只有 cap+1 本才走得到；夹具按常量生成，改上限不用回来改这里的数字
    const many = Array.from(
      { length: SEARCH_BOOKS_CAP + 1 },
      (_, i) => `<div class="b"><a href="/book/${i}/">斗罗第${i}部</a><span>唐家</span></div>`,
    ).join('')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () =>
          new Response(`<html><body>${many}</body></html>`, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      }),
    )
    const id = must((await s.importOne(rawSource)).sourceId, 'importOne 受理的 sourceId')
    await s.setAiSearch(id, true)
    const v = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    expect(v.books.length).toBe(SEARCH_BOOKS_CAP)
    // 两个数各指各的：共几本说全量、只返回前几本说返回量——调换了模型就会以为没丢东西
    expect(v.truncated).toBe(`本轮共 ${SEARCH_BOOKS_CAP + 1} 本，只返回前 ${SEARCH_BOOKS_CAP} 本`)
    expect('truncated' in v).toBe(true)
    // 声明了却没值的键钉不住 schema（tests/tools/schema-contract.test.ts 的口径）——
    // 截断那一支也过一次 harness 同款校验，不靠字面量独自作证
    const tool = must(
      buildTools(s).find((t) => t.name === 'dshnovel_search'),
      '工具 dshnovel_search',
    )
    expect(validateJsonSchemaValue(tool.output.schema, v, 'dshnovel_search')).toEqual([])
  })
  it('dshnovel_search 的 render：逐书一行、缺作者不印幽灵、行超 3 才标 …、覆盖面与未答话点名', async () => {
    const s = await svc()
    const body = renderOf(
      s,
      'dshnovel_search',
      { keyword: '斗罗' },
      await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' }),
    )
    expect(body).toContain('《斗罗》 / 唐家 · 1 家源：S(https://s.com/book/1/)')
    // 缺作者是整键不在（规范值经缺键投影）——按 null 哨兵比对的老写法会在这里印出「 / undefined」的幽灵作者
    expect(body).toContain('《斗罗外传》 · 1 家源：S(https://s.com/book/3/)')
    expect(body).not.toContain('undefined')
    expect(body).toContain('2 本（跑了 1 家、答话 1 家、滤去 1 条不相关）')
    // 行与家是两条读数：一家两行仍标 2 家（家数按去重）；省略号按**行数**超 3 判——按家数判会把 4 行截成
    // 3 行还不吭声。缺 url 的行给「无地址」，不能印成空串冒充「没有地址这件事」。
    const wide = renderOf(
      s,
      'dshnovel_search',
      { keyword: '甲' },
      {
        books: [
          {
            title: '甲',
            relevance: 'exact',
            sourceCount: 2,
            sources: [
              { sourceId: 'x', sourceName: 'X', title: '甲', url: 'https://x/1' },
              { sourceId: 'x', sourceName: 'X', title: '甲' },
              { sourceId: 'y', sourceName: 'Y', title: '甲', url: 'https://y/1' },
              { sourceId: 'y', sourceName: 'Y', title: '甲', url: 'https://y/2' },
            ],
          },
        ],
        failed: [{ sourceId: 'z', sourceName: 'Z', code: 'Timeout', message: '等超时' }],
        searched: 3,
        eligible: 3,
        answered: 2,
        filtered: 5,
        truncated: '本轮共 9 本，只返回前 8 本',
      },
    )
    expect(wide).toContain('《甲》 · 2 家源：X(https://x/1)；X(无地址)；Y(https://y/1)…')
    expect(wide).toContain('1 本（跑了 3 家、答话 2 家、滤去 5 条不相关）')
    expect(wide).toContain('1 家未答话：Z：Timeout')
    expect(wide).toContain('本轮共 9 本，只返回前 8 本')
  })
  it('dshnovel_read：按 index 取正文', async () => {
    const s = await svc()
    const v = await run<ReadOut>(s, 'dshnovel_read', {
      sourceId: sourceId,
      bookKey: 'https://s.com/book/1/',
      chapterIndex: 0,
    })
    expect(v).toMatchObject({ chapterIndex: 0, chapterName: '第一章', text: '正文内容' })
  })
  it('dshnovel_toc：章名→0 起下标（跳章流的地基——dshnovel_read 的 chapterIndex 从这里查）', async () => {
    const s = await svc()
    const v = await run<TocOut>(s, 'dshnovel_toc', { sourceId, bookKey: 'https://s.com/book/1/' })
    expect(v).toMatchObject({ sourceId, bookKey: 'https://s.com/book/1/', total: 1 })
    expect(pick(v.chapters, 0)).toMatchObject({ chapterIndex: 0, name: '第一章', url: 'https://s.com/c/1.html' })
    expect(hasUndefined(v)).toBe(false)
  })
  it('dshnovel_toc：规范值超过章数上限时截断，total 仍报全书章数（读取不因此受限）', async () => {
    const many = Array.from({ length: TOC_CHAPTERS_CAP + 1 }, (_, i) => ({
      name: `第${i}章`,
      url: `https://s.com/c/${i}`,
    }))
    const stub = { getToc: async () => many } as unknown as ReadingService
    const v = await run<TocOut>(stub, 'dshnovel_toc', { sourceId: 's', bookKey: 'k' })
    expect(v.total).toBe(TOC_CHAPTERS_CAP + 1) // total 是全书章数
    expect(v.chapters).toHaveLength(TOC_CHAPTERS_CAP) // 规范值本身有上限
    expect(pick(v.chapters, TOC_CHAPTERS_CAP - 1).chapterIndex).toBe(TOC_CHAPTERS_CAP - 1)
    expect(renderOf(stub, 'dshnovel_toc', { sourceId: 's', bookKey: 'k' }, v)).toContain(
      `规范值只含前 ${TOC_CHAPTERS_CAP} 章`,
    )
  })
  it('dshnovel_toc：描述与 render 同源——渲染上限与规范值上限各就各位，不混名', async () => {
    const s = await svc()
    const desc = must(
      buildTools(s).find((t) => t.name === 'dshnovel_toc'),
      '工具 dshnovel_toc',
    ).description
    // 两个常数是两个事实：文案里「只显示前 N 章」必须来自 TOC_RENDER_CAP（与 renderToc 的 slice 同源），
    // 「规范值最多 N 章」必须来自 TOC_CHAPTERS_CAP。任一被写成另一枚的字面量，这条就红。
    expect(desc).toContain(`前 ${TOC_RENDER_CAP} 章`)
    expect(desc).toContain(`${TOC_CHAPTERS_CAP} 章`)
  })
  it('dshnovel_import_source：好/坏 JSON 文本各走其道（导入不含探针——outcome 无 probe 键）', async () => {
    const s = await svc()
    const v = await run<ImportOut>(s, 'dshnovel_import_source', {
      sourceJson: '[{"bookSourceName":"B","bookSourceUrl":"https://b","ruleContent":"x"}]',
    })
    expect(pick(v.outcomes, 0)).toMatchObject({ ok: true })
    expect('probe' in pick(v.outcomes, 0)).toBe(false) // 导入不探针：好条目也不带 probe 键
    expect(hasUndefined(v)).toBe(false)
    const bad = await run<ImportOut>(s, 'dshnovel_import_source', { sourceJson: '{oops' })
    expect(pick(bad.outcomes, 0).ok).toBe(false)
    expect(pick(pick(bad.outcomes, 0).missing, 0).field).toBe('sourceJson')
  })
  it('dshnovel_import_source：规范化失败的 outcome 缺键而非 undefined（失败原因能报出来，不被 harness 吞掉）', async () => {
    const s = await svc()
    // Native 判别边界外的残缺源：既无 bookSource* 也无 name+url → 书源路径报三件套缺失
    const bad = await run<ImportOut>(s, 'dshnovel_import_source', { sourceJson: '[{"name":"X"}]' })
    expect(pick(bad.outcomes, 0).ok).toBe(false)
    expect(pick(bad.outcomes, 0).missing.length).toBeGreaterThan(0)
    expect('sourceId' in pick(bad.outcomes, 0)).toBe(false)
    expect('probe' in pick(bad.outcomes, 0)).toBe(false)
    expect(hasUndefined(bad)).toBe(false)
  })
  it('dshnovel_shelf：list/add/save_progress/remove 全 action 走通', async () => {
    const s = await svc()
    const added = await run<ShelfOut>(s, 'dshnovel_shelf', {
      action: 'add',
      bookKey: 'https://s.com/book/2/',
      title: 'T2',
      sourceId,
    })
    expect(added).toMatchObject({ action: 'add', book: { title: 'T2', sourceId } })
    expect(hasUndefined(added)).toBe(false)
    const saved = await run<ShelfOut>(s, 'dshnovel_shelf', {
      action: 'save_progress',
      bookKey: 'https://s.com/book/2/',
      chapterIndex: 3,
      offsetRatio: 0.5,
    })
    expect(saved).toMatchObject({ action: 'save_progress', book: { progress: { chapterIndex: 3, offsetRatio: 0.5 } } })
    const shelf = await run<ShelfOut>(s, 'dshnovel_shelf', { action: 'list' })
    expect(must(shelf.books, 'shelf 回执的 books').some((b) => b.title === 'T2')).toBe(true)
    expect(hasUndefined(shelf)).toBe(false)
    const removed = await run<ShelfOut>(s, 'dshnovel_shelf', { action: 'remove', bookKey: 'https://s.com/book/2/' })
    expect(removed).toMatchObject({ action: 'remove', removed: true })
    const after = await run<ShelfOut>(s, 'dshnovel_shelf', { action: 'list' })
    expect(must(after.books, 'shelf 回执的 books').some((b) => b.title === 'T2')).toBe(false)
  })
  it('dshnovel_shelf：action 缺该 action 的必填参数时抛清楚的错（宁炸不猜）', async () => {
    const s = await svc()
    await expect(run(s, 'dshnovel_shelf', { action: 'add', title: '无bookKey' })).rejects.toThrow(/缺少参数/)
  })
  it('dshnovel_shelf：值域门在门面动词上，工具面写不进非法值（与 HTTP 面同一道门）', async () => {
    const s = await svc()
    const key = 'https://s.com/book/3/'
    // 值域门在门面动词上：只在路由拦时工具面会直穿，落一条永远读不了的书（getToc('') 才炸）
    await expect(run(s, 'dshnovel_shelf', { action: 'add', bookKey: key, title: 'T3', sourceId: '' })).rejects.toThrow(
      /非空 sourceId/,
    )
    await expect(run(s, 'dshnovel_shelf', { action: 'add', bookKey: key, title: '', sourceId })).rejects.toThrow(
      /非空 title/,
    )
    await run(s, 'dshnovel_shelf', { action: 'add', bookKey: key, title: 'T3', sourceId })
    // Infinity 是这条路最危险的值：JSON.stringify(Infinity) === 'null' → 落盘成 null 的静默数据损坏
    await expect(
      run(s, 'dshnovel_shelf', { action: 'save_progress', bookKey: key, chapterIndex: 0, offsetRatio: Infinity }),
    ).rejects.toThrow(/offsetRatio/)
    await expect(
      run(s, 'dshnovel_shelf', { action: 'save_progress', bookKey: key, chapterIndex: 1.5, offsetRatio: 0 }),
    ).rejects.toThrow(/chapterIndex/)
    const shelf = await run<ShelfOut>(s, 'dshnovel_shelf', { action: 'list' })
    const b = must(
      must(shelf.books, 'shelf 回执的 books').find((x) => x.title === 'T3'),
      '书架里的 T3',
    )
    expect(b.progress).toMatchObject({ chapterIndex: 0, offsetRatio: 0 })
  })
  it('dshnovel_shelf save_progress：书不在架 → 上抛门面 BookNotOnShelfError（工具面不自造第二句文案）', async () => {
    const s = await svc()
    // 此前这条分支没有用例，且工具面自造了「dshnovel_shelf 书架里没有这本书…」；缺席语义并入
    // 错误目录后，唯一诊断句来自 `services/http/errors.ts` 的类，工具面只把错误原样交还 harness。
    const args = { action: 'save_progress', bookKey: 'https://s.com/book/404/', chapterIndex: 0, offsetRatio: 0 }
    await expect(run(s, 'dshnovel_shelf', args)).rejects.toThrow(BookNotOnShelfError)
    await expect(run(s, 'dshnovel_shelf', args)).rejects.toThrow(/书架里没有这本书: https:\/\/s\.com\/book\/404\//)
  })
  it('dshnovel_source：list/probe/enable/disable/ai-enable/ai-disable/remove 走通', async () => {
    const s = await svc()
    const id = sourceId
    const list = await run<SourceOut>(s, 'dshnovel_source', { action: 'list' })
    expect(pick(must(list.sources, 'source 回执的 sources'), 0)).toMatchObject({
      sourceId: id,
      name: 'S',
      enabled: true,
      aiSearch: true,
      status: 'verified',
    })
    expect(hasUndefined(list)).toBe(false)
    // 探针成功：error 键不存在而非 error:undefined（同款 lossless 雷）
    // itemCount 是**搜索面解析到的条数**，与相关性视野无关（探针答的是「这一家能不能搜出东西」，
    // 不是「这一家有几本相关」）——夹具三条 .b 就是三条。
    const p = await run<SourceOut>(s, 'dshnovel_source', { action: 'probe', sourceId: id })
    expect(p).toMatchObject({ action: 'probe', sourceId: id, ok: true, itemCount: 3 })
    expect('error' in p).toBe(false)
    expect(hasUndefined(p)).toBe(false)
    const aiOff = await run<SourceOut>(s, 'dshnovel_source', { action: 'ai-disable', sourceId: id })
    expect(aiOff).toMatchObject({ action: 'ai-disable', sourceId: id, aiSearch: false })
    expect(
      pick(must((await run<SourceOut>(s, 'dshnovel_source', { action: 'list' })).sources, 'source 回执的 sources'), 0)
        .aiSearch,
    ).toBe(false)
    const aiOn = await run<SourceOut>(s, 'dshnovel_source', { action: 'ai-enable', sourceId: id })
    expect(aiOn).toMatchObject({ action: 'ai-enable', sourceId: id, aiSearch: true })
    const off = await run<SourceOut>(s, 'dshnovel_source', { action: 'disable', sourceId: id })
    expect(off).toMatchObject({ action: 'disable', sourceId: id, enabled: false })
    const on = await run<SourceOut>(s, 'dshnovel_source', { action: 'enable', sourceId: id })
    expect(on).toMatchObject({ action: 'enable', sourceId: id, enabled: true })
    const rm = await run<SourceOut>(s, 'dshnovel_source', { action: 'remove', sourceId: id })
    expect(rm).toMatchObject({ action: 'remove', sourceId: id, removed: true })
    const empty = await run<SourceOut>(s, 'dshnovel_source', { action: 'list' })
    expect(must(empty.sources, 'source 回执的 sources')).toHaveLength(0)
  })
  it('dshnovel_source：enable 未知 id 必抛错（不静默回「已启用」）', async () => {
    const s = await svc()
    await expect(run(s, 'dshnovel_source', { action: 'enable', sourceId: 'nope' })).rejects.toThrow(/源不存在/)
  })
  it('dshnovel_source remove：未知源 → removed:false（幂等成功，工具面不自造错误）', async () => {
    const s = await svc()
    // 删除路径的缺席是幂等成功：门面回 false 就是权威回执。此前这条分支由工具面自造
    // 「dshnovel_source 源不存在…」（无覆盖）；现在工具面只投影布尔，不再造第二句文案。
    const out = await run<SourceOut>(s, 'dshnovel_source', { action: 'remove', sourceId: 'nope' })
    expect(out).toMatchObject({ action: 'remove', sourceId: 'nope', removed: false })
    expect(hasUndefined(out)).toBe(false) // lossless JSON：removed 是 false，不是缺席
  })
  it('dshnovel_source：id 类 action 缺 sourceId 时抛清楚的错', async () => {
    const s = await svc()
    await expect(run(s, 'dshnovel_source', { action: 'probe' })).rejects.toThrow(/缺少参数/)
  })
  it('六个工具各至少一条 render：规范值经各自 render 成模型读到的文案', async () => {
    const s = await svc()
    const bookKey = 'https://s.com/book/1/'
    const read = await run<ReadOut>(s, 'dshnovel_read', { sourceId, bookKey, chapterIndex: 0 })
    expect(renderOf(s, 'dshnovel_read', { sourceId, bookKey, chapterIndex: 0 }, read)).toContain('第一章')
    const toc = await run<TocOut>(s, 'dshnovel_toc', { sourceId, bookKey })
    expect(renderOf(s, 'dshnovel_toc', { sourceId, bookKey }, toc)).toContain('共 1 章')
    const added = await run<ShelfOut>(s, 'dshnovel_shelf', { action: 'add', bookKey, title: 'T', sourceId })
    expect(renderOf(s, 'dshnovel_shelf', { action: 'add' }, added)).toContain('已加书：《T》')
    const sources = await run<SourceOut>(s, 'dshnovel_source', { action: 'list' })
    expect(renderOf(s, 'dshnovel_source', { action: 'list' }, sources)).toContain('共 1 个源')
    const imported = await run<ImportOut>(s, 'dshnovel_import_source', {
      sourceJson: '[{"bookSourceName":"B","bookSourceUrl":"https://b","ruleContent":"x"}]',
    })
    expect(renderOf(s, 'dshnovel_import_source', {}, imported)).toContain('✓ B')
    const searched = await run<SearchOut>(s, 'dshnovel_search', { keyword: '斗罗' })
    expect(renderOf(s, 'dshnovel_search', { keyword: '斗罗' }, searched)).toContain('本（跑了')
  })
  it('registerTools：6 次注册 + disposer 聚合全触发', () => {
    const calls: string[] = []
    const ctxLike: ToolsCtxLike = {
      tools: {
        register: (t) => {
          calls.push(t.name)
          return () => calls.push(`off:${t.name}`)
        },
      },
    }
    const off = registerTools(ctxLike, {} as unknown as ReadingService)
    expect(calls.filter((c) => !c.startsWith('off:'))).toHaveLength(6)
    off()
    expect(calls.filter((c) => c.startsWith('off:'))).toHaveLength(6)
  })
  it('Native 源端到端：导入 → 探针走裁剪后的首页 URL（带 /1 直接 404 的站点）', async () => {
    const dir = await makeTempDir('novel-native-')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async (input: RequestInfo | URL) => {
          const u = requestUrlOf(input)
          // 站点首页路径不带页码：/so/书/1 → 404；/so/书 → 搜索结果页
          if (u === 'https://n.com/so/%E4%B9%A6/1') return new Response('nf', { status: 404 })
          if (u === 'https://n.com/so/%E4%B9%A6') {
            return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
          }
          return new Response('', { status: 404 })
        },
      }),
    )
    const outcome = await s.importOne({
      name: 'N',
      url: 'https://n.com',
      searchUrl: '/so/{{keyword}}/{{page}}',
      ruleSearch: { list: '.b', name: 'tag.a@text' },
      ruleContent: { content: '#c' },
    })
    expect(outcome.ok).toBe(true)
    // 导入不探针——显式探一次验证 Native 分页语义：首页裁掉 /{{page}} 页码段
    const { result: probe } = await s.probe(must(outcome.sourceId, 'importOne 受理的 sourceId'))
    expect(probe.ok).toBe(true)
  })
})

describe('工具面取消（exec.signal）', () => {
  it('已取消的调用直接抛：搜索不返回空集、探针不发请求、书架不落写', async () => {
    const s = await svc()
    const ctrl = new AbortController()
    ctrl.abort(new Error('用户取消了这一轮'))
    const cancelled = { signal: ctrl.signal } as never
    const toolOf = (name: string) =>
      must(
        buildTools(s).find((t) => t.name === name),
        `工具 ${name}`,
      )

    // 搜索：空数组是「搜了没命中」的事实，不能拿来冒充「被取消」
    await expect(toolOf('dshnovel_search').execute({ keyword: '斗罗' }, cancelled)).rejects.toThrow('用户取消了这一轮')
    // 探针：一次站点请求都不该发（连关键词重试的第一发都不发）
    await expect(toolOf('dshnovel_source').execute({ action: 'probe', sourceId }, cancelled)).rejects.toThrow(
      '用户取消了这一轮',
    )
    // 书架：写是持久化的，取消后不许落盘
    await expect(
      toolOf('dshnovel_shelf').execute(
        { action: 'add', bookKey: 'https://s.com/book/cancel', title: '取消', sourceId },
        cancelled,
      ),
    ).rejects.toThrow('用户取消了这一轮')
    expect(s.shelfList().some((b) => b.bookKey === 'https://s.com/book/cancel')).toBe(false)
  })
})
