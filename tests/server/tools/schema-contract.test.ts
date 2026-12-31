import { describe, expect, it } from 'vitest'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { buildTools } from '@dsh-novel/server/tools/tools.js'
import { SHELF_ITEM_EXCLUDED, SHELF_ITEM_FIELDS } from '@dsh-novel/server/tools/shelf-item.js'
import type { ShelfItemField } from '@dsh-novel/server/tools/shelf-item.js'
import { SHELF_META } from '@dsh-novel/shared/wire.js'
import type {
  ChapterEntry,
  MergedBook,
  MergedSource,
  SearchGroup,
  SearchHit,
  ShelfBook,
} from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { requestUrlOf } from '../../support/fetch-input.js'
import { must } from '../../support/fixture.js'

/**
 * 工具 schema 契约测试：
 * 六份手写 schema 是工具对 harness 的 interface（additionalProperties:false——execute 多吐一个键、
 * wire 类型加一个字段，整个工具调用被 lossless-JSON 校验拒收）。声明必须被本文件证成：
 * ① 每工具 execute 输出过 harness 同款校验（validateJsonSchemaValue）；
 * ② **从 wire 派生的字段清单是三面钉死**：`MergedBook`/`MergedSource`（`dshnovel_search`
 *    投影的是作品视图）、`ChapterEntry`、`ShelfBook` 的字段清单住在 `*_FIELDS` 常量里——
 *    **运行时**拿它与 schema 的属性集比、**编译期**再用 `Assert<Eq<keyof Wire, …>>` 把同一份清单绑回
 *    wire 类型；于是 wire 加/改字段会让 `pnpm typecheck` 红（纯字面快照则要人记得同步，
 *    缺口就在那里）。`SearchGroup`/`SearchHit` 的清单与编译期绑定**保留**——它们仍是跨半形状
 *    （HTTP 面与逐源折叠照旧消费），只是不再被这个工具直接投影。
 *    另三份（`dshnovel_read`/`dshnovel_import_source`/`dshnovel_source`）是**工具自己的**投影形状，
 *    没有对应 wire 类型可绑，仍是字面清单（照旧由 ① 的校验兜底）；
 * ③ schema 本体在 harness 的强制子集内（assertSupportedJsonSchema）。
 */

/** 编译期等值断言（与 `tests/engine/js-protocol.test.ts` 的 `_Ajax`/`_Get` 同一手法） */
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Assert<T extends true> = T

/** 下面这份清单是**唯一**一份：运行时比 schema，编译期比 wire 类型。
 *  `SearchGroup`/`SearchHit` 已不被这个工具直接投影，它们的清单只剩编译期绑定，故写成类型清单。 */
type GroupFields = 'sourceId' | 'sourceName' | 'status' | 'statusDetail' | 'hits' | 'error'
type HitFields = 'title' | 'author' | 'url' | 'coverUrl' | 'intro' | 'lastChapterName' | 'kind' | 'wordCount'
const BOOK_FIELDS = ['title', 'author', 'relevance', 'sources', 'sourceCount'] as const
const BOOK_SOURCE_FIELDS = ['sourceId', 'sourceName', 'title', 'author', 'url'] as const
const CHAPTER_FIELDS = ['chapterIndex', 'name', 'url'] as const

// 逐条 export（不攒第二份清单，理由同住 `tests/engine/js-protocol.test.ts`）
export type _GroupWire = Assert<Eq<keyof SearchGroup, GroupFields>>
export type _HitWire = Assert<Eq<keyof SearchHit, HitFields>>
export type _BookWire = Assert<Eq<keyof MergedBook, (typeof BOOK_FIELDS)[number]>>
export type _BookSourceWire = Assert<Eq<keyof MergedSource, (typeof BOOK_SOURCE_FIELDS)[number]>>
export type _ChapterWire = Assert<
  Eq<
    keyof ChapterEntry,
    | Extract<(typeof CHAPTER_FIELDS)[number], 'name' | 'url'>
    | 'isVip'
    | 'isVolume'
    | 'isPay'
    | 'updateTime'
    | 'generatedName'
    | 'pdfHasText'
  >
>
/** 工具刻意**不投影**的书目元数据（超集会被 harness 拒）；投影字段的唯一住址是 `shelf-item.ts`。
 *  `ShelfItemField ∪ SHELF_ITEM_EXCLUDED` 必须覆盖 `keyof ShelfBook`（编译期钉）。 */
export type _ShelfWire = Assert<Eq<keyof ShelfBook, ShelfItemField | (typeof SHELF_ITEM_EXCLUDED)[number]>>

/** 第三条与关键词有关且不带作者/分类/字数：工具面按相关性收视野之后，仍需有一条「整键缺席」的
 *  命中留在 kept 内，好让 ① 那次 harness 同款校验继续量到缺键投影后的形状（第二条是反例：它不进输出）。 */
const SEARCH_HTML =
  '<html><body>' +
  '<div class="b"><a href="/book/1/" title="120万字">斗罗</a><span class="z">唐家</span></div>' +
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
  ruleKind: 'tag.span@class',
  ruleWordCount: 'tag.a@title',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}
const exec = { signal: new AbortController().signal } as never

let sourceId = '' // 门面已无清单读口（凭据红线）——id 由 importOne 返回值接住
async function svc(): Promise<ReadingService> {
  const dir = await makeTempDir('novel-schema-')
  const s = trackService(
    await ReadingService.create({
      dir,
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
  sourceId = must((await s.sources.importOne(rawSource)).sourceId, '导入回执没有 sourceId')
  await s.sources.probe(sourceId)
  await s.sources.setAiSearch(sourceId, true)
  return s
}

const toolsOf = (s: ReadingService): ReturnType<typeof buildTools> => buildTools(s)
const schemaOf = (s: ReadingService, name: string): JsonSchemaNode =>
  must(
    toolsOf(s).find((t) => t.name === name),
    `工具 ${name}`,
  ).output.schema

/** 沿路径下钻一段：段缺席（items 或该属性名）即 schema 与契约表不符——响亮抛，不静默读空 */
const stepOf = (node: JsonSchemaNode, p: string): JsonSchemaNode => {
  const next = p === '[]' ? node.items : node.properties?.[p]
  if (next === undefined) throw new Error(`schema 路径段不存在：${p}`)
  return next
}

/** 对象节点的属性名集（契约表断言用）：路径段=属性名，'[]'=穿数组 items（编译后 required 是兄弟数组） */
const propsOf = (node: JsonSchemaNode, ...path: string[]): Set<string> => {
  let cur: JsonSchemaNode = node
  for (const p of path) cur = stepOf(cur, p)
  return new Set(Object.keys(cur.properties ?? {}))
}
const requiredOf = (node: JsonSchemaNode, ...path: string[]): string[] => {
  let cur: JsonSchemaNode = node
  for (const p of path) cur = stepOf(cur, p)
  return [...(cur.required ?? [])].sort()
}

describe('工具 schema 契约（execute 输出 ≡ 声明 schema；schema ≡ wire 字段）', () => {
  it('① 每个工具的 execute 输出都通过 harness 同款 schema 校验', async () => {
    const s = await svc()
    // 带 kind 入库：让 books/book 投影真的吐出该键（缺键投影会把 null 抹掉，声明了却没值 = 钉不住 schema）
    s.shelf.add('https://s.com/book/1/', { sourceId, title: '斗罗', kind: '玄幻', wordCount: '120万字' })
    const calls: Array<[string, unknown]> = [
      ['dshnovel_search', { keyword: '斗罗' }],
      ['dshnovel_read', { sourceId, bookKey: 'https://s.com/book/1/', chapterIndex: 0 }],
      ['dshnovel_toc', { sourceId, bookKey: 'https://s.com/book/1/' }],
      [
        'dshnovel_import_source',
        { sourceJson: '[{"bookSourceName":"B","bookSourceUrl":"https://b","ruleContent":"x"}]' },
      ],
      ['dshnovel_import_source', { sourceJson: JSON.stringify(rawSource) }], // 同址重复 → dupSkipped 分支也要过 schema
      ['dshnovel_import_source', { sourceJson: '{oops' }], // 坏 JSON 分支也要过 schema
      ['dshnovel_source', { action: 'list' }],
      ['dshnovel_source', { action: 'probe', sourceId }],
      ['dshnovel_source', { action: 'disable', sourceId }],
      ['dshnovel_source', { action: 'enable', sourceId }],
      ['dshnovel_source', { action: 'ai-disable', sourceId }],
      ['dshnovel_source', { action: 'ai-enable', sourceId }],
      ['dshnovel_shelf', { action: 'list' }],
      ['dshnovel_shelf', { action: 'add', bookKey: 'https://s.com/book/9/', title: 'X', sourceId }],
      [
        'dshnovel_shelf',
        { action: 'save_progress', bookKey: 'https://s.com/book/9/', chapterIndex: 1, offsetRatio: 0.25 },
      ],
      ['dshnovel_shelf', { action: 'remove', bookKey: 'https://s.com/book/9/' }],
    ]
    for (const [name, args] of calls) {
      const tool = must(
        toolsOf(s).find((t) => t.name === name),
        `工具 ${name}`,
      )
      const value = await tool.execute(args, exec)
      const violations = validateJsonSchemaValue(tool.output.schema, value, name)
      expect(violations, `${name} 输出违反自身声明 schema：${violations.join('；')}`).toEqual([])
    }
  })

  it('② schema 属性集 ≡ wire 类型字段集（表钉死；缺键投影差集=nullable→缺席）', async () => {
    const s = await svc()
    const search = schemaOf(s, 'dshnovel_search')
    // ── dshnovel_search ≡ MergedBook/MergedSource（`shared/wire.ts` 的作品视图两个 interface）──
    // 清单住在 BOOK_FIELDS/BOOK_SOURCE_FIELDS：运行时比 schema、编译期比 wire 类型（见文件头 ②）
    expect(propsOf(search)).toEqual(
      new Set(['books', 'failed', 'searched', 'eligible', 'answered', 'filtered', 'truncated']),
    )
    // 三读数是覆盖面回执，必须声明为必填——少一个 required，工具少报数就没人拦
    expect(requiredOf(search)).toEqual(['answered', 'books', 'eligible', 'failed', 'filtered', 'searched'])
    expect(propsOf(search, 'books', '[]')).toEqual(new Set(BOOK_FIELDS))
    expect(propsOf(search, 'books', '[]', 'sources', '[]')).toEqual(new Set(BOOK_SOURCE_FIELDS))
    // 必填差集：wire 上 nullable 的字段（author/url）经缺键投影后可缺席
    expect(requiredOf(search, 'books', '[]')).toEqual(['relevance', 'sourceCount', 'sources', 'title'])
    expect(requiredOf(search, 'books', '[]', 'sources', '[]')).toEqual(['sourceId', 'sourceName', 'title'])
    // `failed` 是工具自己的投影（没有对应 wire 类型可绑，字面清单 + ① 的校验兜底）
    expect(propsOf(search, 'failed', '[]')).toEqual(new Set(['sourceId', 'sourceName', 'code', 'message']))
    expect(requiredOf(search, 'failed', '[]')).toEqual(['code', 'message', 'sourceId', 'sourceName'])

    // ── dshnovel_read：随读工具自己的规范值（sourceId/bookKey/chapterIndex/chapterName/text）──
    expect(propsOf(schemaOf(s, 'dshnovel_read'))).toEqual(
      new Set(['sourceId', 'bookKey', 'chapterIndex', 'chapterName', 'text']),
    )

    // ── dshnovel_toc：ChapterEntry 加 0 起下标（章名→index 的映射是本工具的存在理由）──
    expect(propsOf(schemaOf(s, 'dshnovel_toc'))).toEqual(new Set(['sourceId', 'bookKey', 'total', 'chapters']))
    expect(propsOf(schemaOf(s, 'dshnovel_toc'), 'chapters', '[]')).toEqual(new Set(CHAPTER_FIELDS))
    expect(requiredOf(schemaOf(s, 'dshnovel_toc'), 'chapters', '[]')).toEqual(['chapterIndex', 'name', 'url'])

    // ── dshnovel_import_source ≡ ImportOutcome 投影（name/ok/sourceId/missing/warnings + 按址去重 dupSkipped）──
    expect(propsOf(schemaOf(s, 'dshnovel_import_source'), 'outcomes', '[]')).toEqual(
      new Set(['sourceId', 'name', 'ok', 'dupSkipped', 'missing', 'warnings']),
    )

    // ── dshnovel_source：action 分支共用一份出参 schema（action/回执字段 + probe 分支的 ProbeResult 投影）──
    expect(propsOf(schemaOf(s, 'dshnovel_source'))).toEqual(
      new Set([
        'action',
        'sources',
        'sourceId',
        'enabled',
        'aiSearch',
        'removed',
        'status',
        'ok',
        'itemCount',
        'firstTitle',
        'error',
        'probedAt',
      ]),
    )
    expect(propsOf(schemaOf(s, 'dshnovel_source'), 'sources', '[]')).toEqual(
      new Set(['sourceId', 'name', 'baseUrl', 'enabled', 'aiSearch', 'type', 'status', 'statusDetail']),
    )

    // ── dshnovel_shelf ≡ ShelfBook 投影（`shared/wire.ts` 的 ShelfBook；coverUrl/intro/totalChapters 刻意不投影——超集会被拒）──
    // 两层都钉住：投影表 ⊆ `SHELF_META`（写面孔径，表里改键名/加键这里跟着动）
    // ＋ `投影表 ∪ 排除表 ≡ keyof ShelfBook`（编译期类型钉，见文件头 ②；排除表还兜住 listen 这类系统状态）
    const shelfMeta = new Set(Object.keys(SHELF_META))
    const shelfItem = new Set<string>(Object.keys(SHELF_ITEM_FIELDS))
    expect(shelfItem, '工具投影表必须与「SHELF_META 减去刻意不投影的元数据项」逐键相等').toEqual(
      new Set([
        ...[...shelfMeta].filter((k) => !(SHELF_ITEM_EXCLUDED as readonly string[]).includes(k)),
        'bookKey',
        'progress',
        'addedAt',
      ]),
    )
    expect(propsOf(schemaOf(s, 'dshnovel_shelf'), 'books', '[]')).toEqual(shelfItem)
    expect(propsOf(schemaOf(s, 'dshnovel_shelf'), 'books', '[]', 'progress')).toEqual(
      new Set(['chapterIndex', 'offsetRatio', 'updatedAt']),
    )
    expect(requiredOf(schemaOf(s, 'dshnovel_shelf'), 'books', '[]', 'progress')).toEqual([
      'chapterIndex',
      'offsetRatio',
      'updatedAt',
    ])
    // add/save_progress 的单本回执与 list 的条目同形（同一投影，不长第二份）
    expect(propsOf(schemaOf(s, 'dshnovel_shelf'), 'book')).toEqual(shelfItem)
    expect(propsOf(schemaOf(s, 'dshnovel_shelf'))).toEqual(new Set(['action', 'books', 'book', 'removed']))
  })

  it('③ 六份 schema 本体都在 harness 强制子集内（assertSupportedJsonSchema 不抛）', async () => {
    const s = await svc()
    for (const t of toolsOf(s)) expect(() => assertSupportedJsonSchema(t.output.schema), t.name).not.toThrow()
  })
})
