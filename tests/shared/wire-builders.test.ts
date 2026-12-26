import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  bodies,
  BODY,
  encodeQuery,
  LOCAL_SOURCE_ID,
  PARAMS,
  paramOps,
  pickShelfMeta,
  planarNavigation,
  PROBE_ERROR_KINDS,
  queries,
  ROUTES,
  SHELF_META,
  SOURCE_STATUSES,
  ttsAudioUrl,
  readTtsVoices,
} from '@dsh-novel/shared/wire.js'
import { readBodies } from '@dsh-novel/shared/body-readers.js'
import type { ShelfBook, ShelfMetaField } from '@dsh-novel/shared/wire.js'
import { LOCAL_SOURCE_ID as NODE_LOCAL_SOURCE_ID } from '@dsh-novel/server/services/local/localbooks.js'

/**
 * **`SHELF_META` ↔ `ShelfBook` 的三向绑定**：
 * ① 表 → 书：表里类型串写错 → pickShelfMeta 的字面比较 TS2367；表里多出 `ShelfBook` 没有的键 →
 *    `ShelfMetaPatch` 索引 TS2536——这两向已被类型结构把住，不需要额外守卫。
 * ② 书 → 表：`ShelfBook` 加了书目字段而表漏加，类型结构不会红（多出的键只是「不在表里」）——
 *    由 `SHELF_META` describe 里的 `Record<TableMisses, never>` 反向钉把住。钉子必须是
 *    `Record<缺失键, never>`：空数组声明对任何元素类型都合法，等于没钉。
 * 系统字段（bookKey / progress / addedAt）是显式排除项：加新字段时必须在排除表里或进
 * `SHELF_META`，二选一。跨面投影的守卫见 `tests/server/tools/schema-contract.test.ts`（工具 schema ↔
 * wire，编译期钉死）。
 */

/** 客户端运行期拼出来的 meta 里会出现显式 `undefined`（可选字段直拼），而 `ShelfMetaPatch` 的
 *  类型面只收「缺席」或 null——那是 wire 契约，不收 undefined 是对的。本文件只为量构造口的
 *  **运行期**行为而造出这一个值：body 里必须没有它对应的键。类型面之外的走法只此一处、带名。 */
const EXPLICIT_UNDEFINED = undefined as unknown as string

describe('LOCAL_SOURCE_ID（跨半契约常量的唯一主人）', () => {
  it('持久化值钉死：改它会让既有 sources.json/shelf.json 里的本地书静默失联', () => {
    expect(LOCAL_SOURCE_ID).toBe('__local__')
  })
  it('服务半 re-export 与 wire 同源（不得再出第二份声明）', () => {
    expect(NODE_LOCAL_SOURCE_ID).toBe(LOCAL_SOURCE_ID)
  })
})

/** 路由身份的字面快照：不写函数、不从 `ROUTES` 自己派生——表写错也照样绿的表等于没断。
 *  加/改一条路由必须回来改这里，方法轴与路径轴各自逐条作证。 */
const ROUTE_IDENTITIES = {
  health: { method: 'GET', path: '' },
  sources: { method: 'GET', path: 'sources' },
  sourcesImport: { method: 'POST', path: 'sources/import' },
  sourcesJobStatus: { method: 'GET', path: 'sources/job-status' },
  sourcesJobCancel: { method: 'POST', path: 'sources/job-cancel' },
  sourcesBatchProbe: { method: 'POST', path: 'sources/batch-probe' },
  sourcesBatchEnabled: { method: 'POST', path: 'sources/batch-enabled' },
  sourcesBatchAiSearch: { method: 'POST', path: 'sources/batch-ai-search' },
  sourcesBatchDelete: { method: 'POST', path: 'sources/batch-delete' },
  search: { method: 'GET', path: 'search' },
  searchPlan: { method: 'GET', path: 'search/plan' },
  searchJob: { method: 'POST', path: 'search/job' },
  searchJobStatus: { method: 'GET', path: 'search/job-status' },
  searchJobStream: { method: 'GET', path: 'search/job-stream' },
  searchJobCancel: { method: 'POST', path: 'search/job-cancel' },
  exploreKinds: { method: 'GET', path: 'explore/kinds' },
  exploreList: { method: 'POST', path: 'explore/list' },
  exploreListMore: { method: 'POST', path: 'explore/list/more' },
  exploreListStatus: { method: 'GET', path: 'explore/list/job-status' },
  exploreListStream: { method: 'GET', path: 'explore/list/job-stream' },
  exploreListCancel: { method: 'POST', path: 'explore/list/job-cancel' },
  book: { method: 'GET', path: 'book' },
  toc: { method: 'GET', path: 'toc' },
  chapter: { method: 'GET', path: 'chapter' },
  navigation: { method: 'GET', path: 'navigation' },
  shelf: { method: 'GET', path: 'shelf' },
  shelfBatchDelete: { method: 'POST', path: 'shelf/batch-delete' },
  exportBook: { method: 'GET', path: 'export' },
  localImport: { method: 'POST', path: 'local/import' },
  local: { method: 'DELETE', path: 'local' },
  localDocument: { method: 'GET', path: 'local/document' },
  localOriginal: { method: 'GET', path: 'local/original' },
  localResource: { method: 'GET', path: 'local/resource' },
  localWarnings: { method: 'GET', path: 'local/warnings' },
  ttsSources: { method: 'GET', path: 'tts/sources' },
  ttsSynthesize: { method: 'POST', path: 'tts/synthesize' },
  ttsPlan: { method: 'GET', path: 'tts/plan' },
  ttsCastGet: { method: 'GET', path: 'tts/cast' },
  ttsCastPut: { method: 'PUT', path: 'tts/cast' },
  ttsCastConstraint: { method: 'POST', path: 'tts/cast/constraint' },
  ttsCastOrganize: { method: 'POST', path: 'tts/cast/organize' },
  ttsEngines: { method: 'GET', path: 'tts/engines' },
  ttsEnginesImport: { method: 'POST', path: 'tts/engines/import' },
  ttsDirectorModels: { method: 'GET', path: 'tts/director/models' },
  ttsAudio: { method: 'GET', path: 'tts/audio' },
  ttsDramaExport: { method: 'POST', path: 'tts/drama-export' },
  ttsDramaExportStatus: { method: 'GET', path: 'tts/drama-export' },
  ttsDramaExportCancel: { method: 'POST', path: 'tts/drama-export/cancel' },
  ttsDramaExportAudio: { method: 'GET', path: 'tts/drama-export/audio' },
} as const

const PARAM_IDENTITIES = {
  // `pattern` 是匹配器认的模板（`:` 段），`path` 是构造器按给定 key 生成的实路径：两份知识同住一行
  sourceProbe: { method: 'POST', key: 'x', pattern: 'sources/:id/probe', path: 'sources/x/probe' },
  sourceEnabled: { method: 'POST', key: 'x', pattern: 'sources/:id/enabled', path: 'sources/x/enabled' },
  sourceAiSearch: { method: 'POST', key: 'x', pattern: 'sources/:id/ai-search', path: 'sources/x/ai-search' },
  sourceAuth: { method: 'POST', key: 'x', pattern: 'sources/:id/auth', path: 'sources/x/auth' },
  sourceDelete: { method: 'DELETE', key: 'x', pattern: 'sources/:id', path: 'sources/x' },
  shelfPut: { method: 'PUT', key: 'local:x', pattern: 'shelf/:key', path: 'shelf/local%3Ax' },
  shelfDelete: { method: 'DELETE', key: 'local:x', pattern: 'shelf/:key', path: 'shelf/local%3Ax' },
  // 引擎 id 含 `:`（http:<uuid>）：与 shelf 同一条「进路径段必须编码」口径
  ttsEnginePut: { method: 'PUT', key: 'http:x', pattern: 'tts/engines/:id', path: 'tts/engines/http%3Ax' },
  ttsEngineDelete: { method: 'DELETE', key: 'http:x', pattern: 'tts/engines/:id', path: 'tts/engines/http%3Ax' },
  // 授权位是**独立**写口：与普通源编辑/导入分开，防止一次导入把权限一起覆写；id 是注册表 uuid（无需编码）
  sourceCapabilities: { method: 'POST', key: 'x', pattern: 'sources/:id/capabilities', path: 'sources/x/capabilities' },
} as const

describe('路由表计数钉死（总数只有一个家，别处不许手写）', () => {
  it('静态路由 49 条、参数操作 10 条', () => {
    expect(Object.keys(ROUTES)).toHaveLength(49)
    expect(Object.keys(paramOps)).toHaveLength(10)
  })

  it('每个静态路由的 method/path 与字面快照逐条一致', () => {
    expect(Object.keys(ROUTES).sort()).toEqual(Object.keys(ROUTE_IDENTITIES).sort())
    for (const [name, expected] of Object.entries(ROUTE_IDENTITIES)) {
      expect(ROUTES[name as keyof typeof ROUTES], name).toMatchObject(expected)
    }
  })

  it('每个参数操作的 method/path/at 与字面快照逐条一致', () => {
    expect(Object.keys(paramOps).sort()).toEqual(Object.keys(PARAM_IDENTITIES).sort())
    for (const [name, expected] of Object.entries(PARAM_IDENTITIES)) {
      const op = paramOps[name as keyof typeof paramOps]
      expect(op.method, name).toBe(expected.method)
      // 模板是匹配器唯一认的形状（`routes.ts` 从这里派生，不再另存一份 PARAM_PATTERN_PATHS）
      expect(op.pattern, name).toBe(expected.pattern)
      expect(op.path(expected.key), name).toBe(expected.path)
      expect(op.at(expected.key), name).toEqual({ method: expected.method, path: expected.path })
    }
  })

  it('explore 路由的 path 与 segs', () => {
    expect(ROUTES.exploreKinds).toEqual({ method: 'GET', path: 'explore/kinds', segs: ['explore', 'kinds'] })
    expect(ROUTES.exploreList).toEqual({ method: 'POST', path: 'explore/list', segs: ['explore', 'list'] })
    expect(ROUTES.exploreListMore).toEqual({
      method: 'POST',
      path: 'explore/list/more',
      segs: ['explore', 'list', 'more'],
    })
    expect(ROUTES.exploreListStatus).toEqual({
      method: 'GET',
      path: 'explore/list/job-status',
      segs: ['explore', 'list', 'job-status'],
    })
    expect(ROUTES.exploreListStream).toEqual({
      method: 'GET',
      path: 'explore/list/job-stream',
      segs: ['explore', 'list', 'job-stream'],
    })
  })

  it('分类词参数名在 PARAMS 里', () => {
    expect(PARAMS.kind).toBe('kind')
  })
  it('书架批量删除：path 与 segs 同源（复用 batch-delete 段，与书源批删同段名）', () => {
    expect(ROUTES.shelfBatchDelete).toEqual({
      method: 'POST',
      path: 'shelf/batch-delete',
      segs: ['shelf', 'batch-delete'],
    })
  })
  it('搜索任务两面：path 与 segs 同源（匹配器收请求 segs、join 后与 path 比对；表里这份只做结构自洽）', () => {
    expect(ROUTES.searchJob).toEqual({ method: 'POST', path: 'search/job', segs: ['search', 'job'] })
    expect(ROUTES.searchJobStatus).toEqual({ method: 'GET', path: 'search/job-status', segs: ['search', 'job-status'] })
    expect(ROUTES.searchJobStream).toEqual({ method: 'GET', path: 'search/job-stream', segs: ['search', 'job-stream'] })
    expect(ROUTES.searchJobCancel).toEqual({
      method: 'POST',
      path: 'search/job-cancel',
      segs: ['search', 'job-cancel'],
    })
  })
  it('导航与本地读口：path 与 segs 同源（本地读口不用路径段——bookKey 里的 / 不必编码成段）', () => {
    expect(ROUTES.localOriginal).toEqual({ method: 'GET', path: 'local/original', segs: ['local', 'original'] })
    expect(ROUTES.navigation).toEqual({ method: 'GET', path: 'navigation', segs: ['navigation'] })
    expect(ROUTES.localDocument).toEqual({ method: 'GET', path: 'local/document', segs: ['local', 'document'] })
    expect(ROUTES.localResource).toEqual({ method: 'GET', path: 'local/resource', segs: ['local', 'resource'] })
    expect(ROUTES.localWarnings).toEqual({ method: 'GET', path: 'local/warnings', segs: ['local', 'warnings'] })
  })
  it('听书面：path 与 segs 同源；音频读口走 query 键 key（照 localResource 先例，不用路径段）', () => {
    expect(ROUTES.ttsSources).toEqual({ method: 'GET', path: 'tts/sources', segs: ['tts', 'sources'] })
    expect(ROUTES.ttsSynthesize).toEqual({ method: 'POST', path: 'tts/synthesize', segs: ['tts', 'synthesize'] })
    expect(ROUTES.ttsEngines).toEqual({ method: 'GET', path: 'tts/engines', segs: ['tts', 'engines'] })
    expect(ROUTES.ttsEnginesImport).toEqual({
      method: 'POST',
      path: 'tts/engines/import',
      segs: ['tts', 'engines', 'import'],
    })
    expect(ROUTES.ttsDirectorModels).toEqual({
      method: 'GET',
      path: 'tts/director/models',
      segs: ['tts', 'director', 'models'],
    })
    expect(ROUTES.ttsAudio).toEqual({ method: 'GET', path: 'tts/audio', segs: ['tts', 'audio'] })
    expect(PARAMS.key).toBe('key')
  })
  it('整章有声剧导出：启动 / 状态 / 取消 / 下载四条静态路由，方法与路径各自钉死', () => {
    expect(ROUTES.ttsDramaExport).toEqual({ method: 'POST', path: 'tts/drama-export', segs: ['tts', 'drama-export'] })
    expect(ROUTES.ttsDramaExportStatus).toEqual({
      method: 'GET',
      path: 'tts/drama-export',
      segs: ['tts', 'drama-export'],
    })
    expect(ROUTES.ttsDramaExportCancel).toEqual({
      method: 'POST',
      path: 'tts/drama-export/cancel',
      segs: ['tts', 'drama-export', 'cancel'],
    })
    expect(ROUTES.ttsDramaExportAudio).toEqual({
      method: 'GET',
      path: 'tts/drama-export/audio',
      segs: ['tts', 'drama-export', 'audio'],
    })
  })
})

/**
 * wire 契约的构造器面：参数名与字段取舍只准活在 shared/wire.ts。
 * 这些用例同时是 dispatch 读取语义的镜像——builder 产出的参数名与 dispatch 的 PARAMS.* 读取同源。
 */
describe('encodeQuery', () => {
  it('编码 + 去 undefined/null（null = 键缺席，与 wire 可空口径一致）', () => {
    expect(encodeQuery({ a: '书', b: 2, c: true, d: undefined, e: null })).toBe('a=%E4%B9%A6&b=2&c=true')
  })
})

describe('queries（路径 + query 构造）', () => {
  it('search：sourceIds 逗号拼接', () => {
    expect(queries.search({ keyword: '斗罗', sourceIds: ['a', 'b'] })).toBe(
      'search?keyword=%E6%96%97%E7%BD%97&sourceIds=a%2Cb',
    )
  })
  it('searchJobStatus：缺省 = 全量快照（无 query），带 since = 增量游标', () => {
    expect(queries.searchJobStatus()).toBe('search/job-status')
    expect(queries.searchJobStatus(0)).toBe('search/job-status?since=0')
    expect(queries.searchJobStatus(37)).toBe('search/job-status?since=37')
  })
  it('searchJobStream：与快照查询同一游标口径（推送与查询共用一条游标，读数才不会分叉）', () => {
    expect(queries.searchJobStream()).toBe('search/job-stream')
    expect(queries.searchJobStream(0)).toBe('search/job-stream?since=0')
    expect(queries.searchJobStream(37)).toBe('search/job-stream?since=37')
  })
  it('search：不限源时 sourceIds 缺席', () => {
    expect(queries.search({ keyword: 'x' })).toBe('search?keyword=x')
  })
  it('toc/chapter：refresh 仅 true 时出现且为 1（dispatch === "1" 判定）', () => {
    expect(queries.toc({ sourceId: 's', url: 'https://a/1' })).toBe('toc?sourceId=s&url=https%3A%2F%2Fa%2F1')
    expect(queries.toc({ sourceId: 's', url: 'u', refresh: true })).toContain('refresh=1')
    expect(queries.chapter({ sourceId: 's', url: 'u', index: 3 })).toBe('chapter?sourceId=s&url=u&index=3')
    expect(queries.chapter({ sourceId: 's', url: 'u', index: 3, refresh: false })).not.toContain('refresh')
  })
  it('exportBook：from/to 只在传入时出现（缺省 = 全本，向后兼容零参数旧链接）', () => {
    expect(queries.exportBook({ sourceId: 's', url: 'u', title: 't' })).toBe('export?sourceId=s&url=u&title=t')
    expect(queries.exportBook({ sourceId: 's', url: 'u', title: 't', from: 5, to: 80 })).toBe(
      'export?sourceId=s&url=u&title=t&from=5&to=80',
    )
  })
  it('localImport / localDelete：参数名归 PARAMS', () => {
    expect(queries.localImport({ name: '我的书.txt' })).toBe(
      `local/import?${PARAMS.name}=${encodeURIComponent('我的书.txt')}`,
    )
    expect(queries.localDelete({ id: 'x1' })).toBe('local?id=x1')
  })
  it('navigation / 本地读口：参数名归 PARAMS，本地读口的 id 一律是 bookKey', () => {
    expect(queries.navigation({ sourceId: 's', url: 'https://a/1' })).toBe(
      'navigation?sourceId=s&url=https%3A%2F%2Fa%2F1',
    )
    expect(queries.localDocument({ id: 'local:x', documentId: 'd2' })).toBe('local/document?id=local%3Ax&documentId=d2')
    expect(queries.localResource({ id: 'local:x', resourceId: 'r0' })).toBe('local/resource?id=local%3Ax&resourceId=r0')
    expect(queries.localWarnings({ id: 'local:x' })).toBe('local/warnings?id=local%3Ax')
    expect(queries.localOriginal({ id: 'local:x' })).toBe('local/original?id=local%3Ax')
  })
  it('ttsAudio：query 键归 PARAMS；ttsAudioUrl 与 resourceUrl 同形（前缀 + query 构造器）', () => {
    expect(queries.ttsAudio({ key: 'abc' })).toBe('tts/audio?key=abc')
    expect(queries.ttsAudio({ key: 'a b/c' })).toBe(`tts/audio?${PARAMS.key}=${encodeURIComponent('a b/c')}`)
    expect(ttsAudioUrl('abc')).toBe('/novel-api/tts/audio?key=abc')
    expect(ttsAudioUrl('../shelf')).toBe(`/novel-api/tts/audio?key=${encodeURIComponent('../shelf')}`)
  })
  it('ttsCast：默认不带 lite，开启 lite 才附 ?lite=1', () => {
    expect(queries.ttsCast({ bookKey: 'b1', engineId: 'http:1' })).toBe('tts/cast?bookKey=b1&engine=http%3A1')
    expect(queries.ttsCast({ bookKey: 'b1', engineId: 'http:1', lite: true })).toBe(
      `tts/cast?bookKey=b1&engine=http%3A1&${PARAMS.lite}=1`,
    )
  })
})

describe('planarNavigation（线性目录 → 平面树，唯一实现）', () => {
  it('逐章一个叶、无分组层级；id 稳定、target 指整章（无锚点）', () => {
    expect(
      planarNavigation([
        { name: '一', url: 'u#0' },
        { name: '二', url: 'u#1' },
      ]),
    ).toEqual([
      { id: 't0', label: '一', target: { kind: 'chapter', index: 0, anchorId: null }, children: [] },
      { id: 't1', label: '二', target: { kind: 'chapter', index: 1, anchorId: null }, children: [] },
    ])
    expect(planarNavigation([])).toEqual([])
  })
})

describe('SHELF_META 字段集（书目元数据的唯一主人）', () => {
  it('字段集与 wire 形状同源：表里每个键都是 ShelfBook 元数据键（bookKey/进度/听书/时间戳除外）', () => {
    // 表 = 元数据写口可写的键全集；bookKey 是身份、progress/listen/addedAt 是系统字段，不属于元数据写口
    expect(Object.keys(SHELF_META).sort()).toEqual([
      'author',
      'coverUrl',
      'intro',
      'kind',
      'lastChapterName',
      'sourceId',
      'title',
      'totalChapters',
      'wordCount',
    ])
  })

  it('listen 不是书目元数据：听书位置是书架记录字段（照 progress 先例），不进 SHELF_META', () => {
    expect(Object.keys(SHELF_META)).not.toContain('listen')
  })

  // 反向绑定（书 → 表）：TableMisses = ShelfBook 有而 SHELF_META 漏掉的键。
  // 现表与书相等时它是 never（映射类型空腹即 {}）；一旦书加了书目字段而表没加，
  // 下面这条类型要求该键存在且值为 never——`missing` 缺键即本行 typecheck 红。
  // listen 与 progress 同为书架记录里的**系统状态**（按书听书位置），不是书目元数据。
  type BookMetaKeys = Exclude<keyof ShelfBook, 'bookKey' | 'progress' | 'listen' | 'addedAt'>
  type TableMisses = Exclude<BookMetaKeys, ShelfMetaField>
  it('反向绑定：ShelfBook 加书目字段而表漏加 → 本行 typecheck 红', () => {
    const missing: { [K in TableMisses]: never } = {}
    expect(missing).toEqual({})
  })
})

describe('pickShelfMeta（任意 JSON body → 合法元数据字段；类型判别单点，数值归一化归 Shelf）', () => {
  it('类型判别：string 字段非 string 缺席、number 字段非 number 缺席、未知键缺席', () => {
    expect(pickShelfMeta({ author: 42, totalChapters: '300', hacker: true })).toEqual({})
  })
  it('null/undefined 键缺席（保值语义的缺席形态）', () => {
    expect(pickShelfMeta({ author: null, coverUrl: undefined, intro: 'x' })).toEqual({ intro: 'x' })
  })
  it('数值位只过类型与有限性：12.9 / -3 原样（钳位归 Shelf.applyPatch）；NaN / Infinity 缺席', () => {
    expect(pickShelfMeta({ totalChapters: 12.9 })).toEqual({ totalChapters: 12.9 })
    expect(pickShelfMeta({ totalChapters: -3 })).toEqual({ totalChapters: -3 })
    expect(pickShelfMeta({ totalChapters: Number.NaN })).toEqual({})
    expect(pickShelfMeta({ totalChapters: Infinity })).toEqual({})
  })
  it('空串保留——title 非空判别归调用方（dispatch 的 shelfPut 臂）', () => {
    expect(pickShelfMeta({ title: '' })).toEqual({ title: '' })
  })
})

describe('书架 PUT 四形态（body 形状纪律）', () => {
  it('shelfAdd：null/undefined 字段一律缺键（{...existing,...input} 下 :undefined 会抹掉已有元数据）', () => {
    // 显式 undefined 是客户端从可选字段直拼 meta 时会出现、而 `ShelfMetaPatch` 类型面不收的运行期值：
    // 造值只走带名的 EXPLICIT_UNDEFINED，其余字段照旧过类型检查；要钉的是运行期「缺键」这条性质
    const body = bodies.shelfAdd('s', {
      title: '斗罗',
      author: '唐家',
      coverUrl: null,
      intro: EXPLICIT_UNDEFINED,
      lastChapterName: null,
      totalChapters: 300,
    })
    expect(body).toEqual({ sourceId: 's', title: '斗罗', author: '唐家', totalChapters: 300 })
    expect('coverUrl' in body).toBe(false)
    expect('intro' in body).toBe(false)
    expect('lastChapterName' in body).toBe(false)
  })
  it('shelfAdd：整条命中直接进来——认得出的位全落 body，认不出的键（url 等）整键丢', () => {
    const hit = {
      title: '斗罗',
      author: '唐家',
      url: 'https://a/1',
      coverUrl: 'https://c/1',
      intro: '简介',
      lastChapterName: '第 300 章',
      kind: '玄幻',
      wordCount: '120万',
    }
    expect(bodies.shelfAdd('s9', hit)).toEqual({
      sourceId: 's9',
      title: '斗罗',
      author: '唐家',
      coverUrl: 'https://c/1',
      intro: '简介',
      lastChapterName: '第 300 章',
      kind: '玄幻',
      wordCount: '120万',
    })
    expect('url' in bodies.shelfAdd('s9', hit)).toBe(false)
  })
  it('shelfAdd：走 pickShelfMeta 同一口径——12.9 原样上行（落盘归一化归 Shelf）', () => {
    expect(bodies.shelfAdd('s', { title: 'T', totalChapters: 12.9 })).toEqual({
      sourceId: 's',
      title: 'T',
      totalChapters: 12.9,
    })
  })
  it('progress：只带 progress 两字段（形状判据，值域门归门面）', () => {
    expect(bodies.shelfProgress(3, 0.42)).toEqual({ progress: { chapterIndex: 3, offsetRatio: 0.42 } })
  })
  it('listen：单对象入参 → { listen: 六字段 }', () => {
    const p = { chapterIndex: 2, paragraphIndex: 5, engineId: 'edge', voice: null, rate: 1.5, volume: 0.8 }
    expect(bodies.shelfListen(p)).toEqual({ listen: p })
    expect(readBodies.shelfPut(bodies.shelfListen(p))).toEqual({
      kind: 'listen',
      listen: p,
    })
  })
  it('patch：缺省/null 字段不出现在 body（与 Shelf.update 保值语义双保险；ReaderView 回写单字段形态）', () => {
    expect(bodies.shelfPatch({ totalChapters: 300 })).toEqual({ patch: { totalChapters: 300 } })
    // 造值走带名的 EXPLICIT_UNDEFINED，其余字段照旧过类型检查
    expect(bodies.shelfPatch({ author: null, coverUrl: EXPLICIT_UNDEFINED, title: 'T' })).toEqual({
      patch: { title: 'T' },
    })
  })
  it('书架各写口只返回对应的动词和参数', () => {
    expect(readBodies.shelfPut(bodies.shelfAdd('s', { title: '斗罗' }))).toEqual({
      kind: 'add',
      meta: { sourceId: 's', title: '斗罗' },
    })
    expect(readBodies.shelfPut(bodies.shelfProgress(3, 0.42))).toEqual({
      kind: 'progress',
      progress: { chapterIndex: 3, offsetRatio: 0.42 },
    })
    expect(readBodies.shelfPut(bodies.shelfPatch({ totalChapters: 300 }))).toEqual({
      kind: 'patch',
      patch: { totalChapters: 300 },
    })
  })
  it('拒绝缺失、混合、非有限和不完整的书架操作', () => {
    const full = { chapterIndex: 0, paragraphIndex: 0, engineId: null, voice: null, rate: 1, volume: 1 }
    expect(readBodies.shelfPut({ listen: full })).toEqual({ kind: 'listen', listen: full })
    for (const body of [
      {},
      { patch: {} },
      { title: 'T', patch: { kind: '玄幻' } },
      { progress: { chapterIndex: Infinity, offsetRatio: 0.5 } },
      { listen: { ...full, engineId: undefined } },
      { listen: { ...full, engineId: 42 } },
      { listen: { ...full, rate: Infinity } },
    ]) {
      expect(() => readBodies.shelfPut(body)).toThrow()
    }
  })
})

describe('漂移守卫', () => {
  it('命中行加书架的路径必须走 paramOps.shelfPut——手拼 shelf/… 曾是活漂移', () => {
    const bookKey = 'https://a.com/book/1/?x=1&y=2'
    expect(paramOps.shelfPut.path(bookKey)).toBe(`shelf/${encodeURIComponent(bookKey)}`)
    expect(paramOps.shelfPut.method).toBe('PUT')
    expect(paramOps.shelfDelete.path(bookKey)).toBe(paramOps.shelfPut.path(bookKey))
    expect(paramOps.shelfDelete.method).toBe('DELETE')
    // 统一断言：任何 client 装配点产出的 shelf 路径都要能被这个构造器生成
    expect(paramOps.shelfPut.path('local:00000000-0000-0000-0000-000000000000')).toBe(
      `shelf/${encodeURIComponent('local:00000000-0000-0000-0000-000000000000')}`,
    )
  })
})

describe('写路由 body：构造器与读口同源（wire 单点承诺的另一半）', () => {
  it('body 构造器与读口计数钉死（书架四形态共一条判别读口），加路由必须加一对', () => {
    expect(Object.keys(bodies)).toHaveLength(29)
    expect(Object.keys(readBodies)).toHaveLength(23)
  })

  it('每条 shape 都能 round-trip：构造器产的东西，读口原样收回来', () => {
    expect(readBodies.auth(bodies.authLoginInfo({ u: 'alice' }))).toEqual({
      mode: 'login-info',
      loginInfo: { u: 'alice' },
    })
    const files = [
      { name: 'a.json', text: '[]' },
      { name: 'b.json', text: '{}' },
    ]
    expect(readBodies.import(bodies.import(files))).toEqual({ files })
    const ids = ['s1', 's2']
    expect(readBodies.ids(bodies.ids(ids))).toEqual(ids)
    expect(readBodies.keys(bodies.keys(['local:1']))).toEqual(['local:1'])
    expect(readBodies.enabled(bodies.enabled(false))).toBe(false)
    expect(readBodies.aiSearch(bodies.aiSearch(true))).toBe(true)
    expect(readBodies.batchEnabled(bodies.batchEnabled(ids, true))).toEqual({ ids, enabled: true })
    expect(readBodies.batchAiSearch(bodies.batchAiSearch(ids, false))).toEqual({ ids, aiSearch: false })
    expect(readBodies.searchJob(bodies.searchJob('三体'))).toEqual({ keyword: '三体' })
    expect(readBodies.searchJob(bodies.searchJob('三体', ids))).toEqual({ keyword: '三体', sourceIds: ids })
    expect(readBodies.jobCancel(bodies.jobCancel('A'))).toEqual({ jobId: 'A' })
    for (const bad of [null, {}, { jobId: '   ' }, { jobId: 42 }])
      expect(() => readBodies.jobCancel(bad)).toThrow(/jobId/)
    expect(readBodies.exploreList(bodies.exploreList('s1', '玄幻'))).toEqual({ sourceId: 's1', kind: '玄幻' })
    // 续页 / 整章导出取消：jobId 可选（旧调用方不带 body = 旧口径）；带了必须是非空串
    expect(readBodies.exploreMore(bodies.exploreMore('j1'))).toEqual({ jobId: 'j1' })
    expect(readBodies.exploreMore(null)).toEqual({})
    expect(readBodies.exploreMore({})).toEqual({})
    expect(() => readBodies.exploreMore({ jobId: ' ' })).toThrow(/jobId/)
    expect(readBodies.dramaExportCancel(bodies.dramaExportCancel('exp-1'))).toEqual({ jobId: 'exp-1' })
    expect(readBodies.dramaExportCancel(bodies.dramaExportCancel())).toEqual({})
    expect(readBodies.dramaExportCancel(null)).toEqual({})
    expect(() => readBodies.dramaExportCancel({ jobId: 42 })).toThrow(/jobId/)
    // 分类轮次停止：jobId 与批次号都必填——重试沿用同一轮 id，批次号才分得开新旧批
    expect(readBodies.exploreCancel(bodies.exploreCancel('j1', 3))).toEqual({ jobId: 'j1', batch: 3 })
    for (const bad of [
      null,
      {},
      { jobId: 'j1' },
      { jobId: 'j1', batch: 0 },
      { jobId: 'j1', batch: 1.5 },
      { jobId: 'j1', batch: '1' },
    ])
      expect(() => readBodies.exploreCancel(bad), JSON.stringify(bad)).toThrow(/jobId|batch/)
    expect(readBodies.auth(bodies.runLogin())).toEqual({ mode: 'run-login' })
    expect(readBodies.auth(bodies.loginAction('打开'))).toEqual({ mode: 'login-action', name: '打开' })
    const cookies = { token: 'abc' }
    expect(readBodies.auth(bodies.authCookies(cookies))).toEqual({ mode: 'cookies', cookies })
    expect(readBodies.auth(bodies.authCookies(cookies, { 'user-agent': 'x' }))).toEqual({
      mode: 'cookies',
      cookies,
      headers: { 'user-agent': 'x' },
    })
  })

  it('能力授权 body：只带给了的授权位，读口按面收窄并拒收越界/未知键', () => {
    // 构造器与读口必须同源：patch 缺席的位不落键（PUT 式合并，不把没提到的位重写一遍）
    expect(bodies.sourceCapabilities({ net: 'private', webview: true })).toEqual({ net: 'private', webview: true })
    expect(readBodies.sourceCapabilities(bodies.sourceCapabilities({ net: 'private', webview: true }))).toEqual({
      net: 'private',
      webview: true,
    })
    expect(readBodies.sourceCapabilities(bodies.sourceCapabilities({ cookie: 'none' }))).toEqual({ cookie: 'none' })
    // 空 patch 是合法的幂等读：回执给当前整表，不把空 body 当 400
    expect(readBodies.sourceCapabilities({})).toEqual({})
    // 认不出的枚举/类型不静默改写成默认：写口宁炸不猜，400 由 dispatch 落
    expect(() => readBodies.sourceCapabilities({ net: 'lan' })).toThrow(/net/)
    expect(() => readBodies.sourceCapabilities({ cookie: 'all' })).toThrow(/cookie/)
    expect(() => readBodies.sourceCapabilities({ webview: 'true' })).toThrow(/webview/)
    // 授权位之外的能力不能从这个写口进：预算与文件系统不随普通授权一起放开
    expect(() => readBodies.sourceCapabilities({ filesystem: 'read' })).toThrow(/filesystem/)
    expect(() => readBodies.sourceCapabilities({ cpuMs: 90_000 })).toThrow(/cpuMs/)
    expect(() => readBodies.sourceCapabilities({ whatever: true })).toThrow(/whatever/)
  })

  it('听书 body 逐条 round-trip：合成请求 / 订阅导入两条来路 / 引擎可编辑字段集', () => {
    const synth = { engineId: 'builtin:baidu', text: '你好', rate: 1.25, voice: 'v1' }
    expect(readBodies.ttsSynthesize(bodies.ttsSynthesize(synth))).toEqual(synth)
    const noVoice = { engineId: 'builtin:baidu', text: '你好', rate: 1 }
    expect(readBodies.ttsSynthesize(bodies.ttsSynthesize(noVoice))).toEqual(noVoice)

    expect(readBodies.ttsEnginesImport(bodies.ttsEnginesImport({ json: '[]' }))).toEqual({ json: '[]' })
    const url = 'https://e.example/list.json'
    expect(readBodies.ttsEnginesImport(bodies.ttsEnginesImport({ url }))).toEqual({ url })

    const input = {
      name: '订阅',
      url: 'https://tts.example/x',
      contentType: 'audio/mpeg',
      header: '{"a":"b"}',
      jsLib: 'js',
      auth: { cookies: { sid: '1' }, headers: { 'user-agent': 'ua' }, loginInfo: { u: 'a' } },
    }
    expect(readBodies.ttsEnginePut(bodies.ttsEnginePut(input))).toEqual(input)
    expect(readBodies.ttsEnginePut(bodies.ttsEnginePut({ name: 'n', url: 'u' }))).toEqual({ name: 'n', url: 'u' })
  })

  it('引擎 put 的 voices：往返不丢（空数组也往返）；缺席 = body 不带这个键', () => {
    const withVoices = { name: 'n', url: 'u', voices: [{ id: 'v1', name: '音色一' }] }
    expect(readBodies.ttsEnginePut(bodies.ttsEnginePut(withVoices))).toEqual(withVoices)
    const cleared = { name: 'n', url: 'u', voices: [] as { id: string; name: string }[] }
    expect(readBodies.ttsEnginePut(bodies.ttsEnginePut(cleared))).toEqual(cleared)
    // 缺席是契约的一半：构造器不带键，读口也不补一个空数组出来
    expect(Object.hasOwn(bodies.ttsEnginePut({ name: 'n', url: 'u' }), BODY.voices)).toBe(false)
  })

  it('引擎 put 的 voices 形状判别：在场但认不出 → 400（写口不静默丢；导入条才按条剪）', () => {
    const base = { name: 'n', url: 'u' }
    const bad: unknown[] = [
      'x',
      [1],
      { id: 'v1', name: 'n' }, // 非数组 / 元素非对象
      [{ id: 'v1' }],
      [{ name: '只有名字' }], // 缺一格
      [{ id: 'v1', name: ' ' }],
      [{ id: ' ', name: 'n' }], // 空白串不算在场
      [{ id: 'v1', name: 'ok' }, { id: 'v2' }], // 一项坏 = 整表坏（逐项全对才算）
    ]
    for (const voices of bad) {
      expect(() => readBodies.ttsEnginePut({ ...base, voices }), JSON.stringify(voices)).toThrow(/voices/)
    }
    // 空数组是合法值（put 的整组替换语义 = 清掉音色表），不是「形状不符」
    expect(readBodies.ttsEnginePut({ ...base, voices: [] })).toEqual({ ...base, voices: [] })
  })

  it('voices 的目录声明（language / gender / ageGroup）：往返不丢，域外值不静默变成缺席', () => {
    const declared = {
      name: 'n',
      url: 'u',
      voices: [
        { id: 'v1', name: '音色一', language: 'zh' as const, gender: 'female' as const, ageGroup: 'young' as const },
      ],
    }
    expect(readBodies.ttsEnginePut(bodies.ttsEnginePut(declared))).toEqual(declared)
    // 写口：域外声明值 400，而不是收下再在落盘口悄悄剥掉
    expect(() =>
      readBodies.ttsEnginePut({ name: 'n', url: 'u', voices: [{ id: 'v1', name: 'n', language: 'fr' }] }),
    ).toThrow(/language/)
    // 落盘读口：同一张值域表，认不出的那一格按缺席（其余格照常保留）
    expect(readTtsVoices([{ id: 'v1', name: 'n', language: 'fr', gender: 'female' }])).toEqual([
      { id: 'v1', name: 'n', gender: 'female' },
    ])
  })

  it('选角写口 round-trip：偏好 / 模式 / 音色锁，以及 add / remove 两条约束来路', () => {
    const plain = { bookKey: 'k', engine: 'http:e' }
    expect(readBodies.ttsCastPut(bodies.ttsCastPut(plain))).toEqual(plain)

    const full = {
      bookKey: 'k',
      engine: 'http:e',
      narratorVoiceId: '白桦',
      mode: 'multi' as const,
      voiceLock: { entityId: 'global:苏晴', voiceId: '冰糖' },
    }
    expect(readBodies.ttsCastPut(bodies.ttsCastPut(full))).toEqual(full)
    // null 是在场的值：解锁不是缺键
    const unlock = { ...full, voiceLock: { entityId: 'global:苏晴', voiceId: null } }
    expect(readBodies.ttsCastPut(bodies.ttsCastPut(unlock))).toEqual(unlock)
    // 缺席 = body 不带该键
    expect(Object.hasOwn(bodies.ttsCastPut(plain), BODY.narratorVoiceId)).toBe(false)
    expect(Object.hasOwn(bodies.ttsCastPut(plain), BODY.voiceLock)).toBe(false)

    const add = {
      bookKey: 'k',
      engine: 'http:e',
      action: 'add' as const,
      constraint: {
        kind: 'speaker-override' as const,
        a: 'global:林远',
        value: 'global:苏晴',
        chapterIndex: 3,
        fragmentId: 'ch3:p1:f0',
      },
    }
    expect(readBodies.ttsCastConstraint(bodies.ttsCastConstraint(add))).toEqual(add)
    const remove = { bookKey: 'k', engine: 'http:e', action: 'remove' as const, constraintId: 'c1' }
    expect(readBodies.ttsCastConstraint(bodies.ttsCastConstraint(remove))).toEqual(remove)
  })

  it('选角写口读口拒得如实：缺定位 / 非法 mode / 锁缺键 / 未知约束种类 / remove 缺 id', () => {
    expect(() => readBodies.ttsCastPut({ engine: 'e' })).toThrow(PARAMS.bookKey)
    expect(() => readBodies.ttsCastPut({ bookKey: 'k' })).toThrow(PARAMS.engine)
    expect(() => readBodies.ttsCastPut({ bookKey: 'k', engine: 'e', mode: 'calm' })).toThrow(
      /single \/ multi \/ expressive/,
    )
    expect(() => readBodies.ttsCastPut({ bookKey: 'k', engine: 'e', voiceLock: { entityId: 'x' } })).toThrow(
      BODY.voiceId,
    )
    expect(() => readBodies.ttsCastPut({ bookKey: 'k', engine: 'e', voiceLock: 'x' })).toThrow(BODY.voiceLock)
    expect(() => readBodies.ttsCastConstraint({ bookKey: 'k', engine: 'e', action: 'add' })).toThrow(BODY.constraint)
    expect(() =>
      readBodies.ttsCastConstraint({
        bookKey: 'k',
        engine: 'e',
        action: 'add',
        constraint: { kind: 'age', a: 'x' },
      }),
    ).toThrow(/constraint.kind/)
    expect(() =>
      readBodies.ttsCastConstraint({
        bookKey: 'k',
        engine: 'e',
        action: 'add',
        constraint: { kind: 'alias', a: '' },
      }),
    ).toThrow(BODY.a)
    expect(() => readBodies.ttsCastConstraint({ bookKey: 'k', engine: 'e', action: 'remove' })).toThrow(
      BODY.constraintId,
    )
    expect(() => readBodies.ttsCastConstraint({ bookKey: 'k', engine: 'e', action: 'rewrite' })).toThrow(BODY.action)
  })

  it('整章导出启动体 round-trip：定位必填、可选位缺席即缺键；非法 mode / 章号拒收', () => {
    const plain = { bookKey: 'k', chapterIndex: 3, engineId: 'cordis:speechSynthesis' }
    expect(readBodies.ttsDramaExport(bodies.ttsDramaExport(plain))).toEqual(plain)
    const full = { ...plain, voice: '白桦', mode: 'multi' as const }
    expect(readBodies.ttsDramaExport(bodies.ttsDramaExport(full))).toEqual(full)
    expect(Object.hasOwn(bodies.ttsDramaExport(plain), PARAMS.voice)).toBe(false)
    expect(Object.hasOwn(bodies.ttsDramaExport(plain), PARAMS.mode)).toBe(false)
    expect(() => readBodies.ttsDramaExport({ chapterIndex: 0, engine: 'e' })).toThrow(PARAMS.bookKey)
    expect(() => readBodies.ttsDramaExport({ bookKey: 'k', chapter: -1, engine: 'e' })).toThrow(PARAMS.chapter)
    expect(() => readBodies.ttsDramaExport({ bookKey: 'k', chapter: 0, engine: 'e', mode: 'calm' })).toThrow(/single/)
  })

  it('AI 整理演员表请求体 round-trip：定位必填，chapterIndex 可选非负整数', () => {
    const plain = { bookKey: 'k', engine: 'http:e' }
    expect(readBodies.ttsCastOrganize(bodies.ttsCastOrganize(plain))).toEqual(plain)
    const withChapter = { ...plain, chapterIndex: 2 }
    expect(readBodies.ttsCastOrganize(bodies.ttsCastOrganize(withChapter))).toEqual(withChapter)
    expect(() => readBodies.ttsCastOrganize({ engine: 'e' })).toThrow(PARAMS.bookKey)
    expect(() => readBodies.ttsCastOrganize({ bookKey: 'k', engine: 'e', chapterIndex: -1 })).toThrow(BODY.chapterIndex)
  })

  it('逐片合成 body 读口刻意不认 voiceDesignPrompt：VoiceDesign 只住整章导出（T0 隔离不开 HTTP 口子）', () => {
    const request = readBodies.ttsSynthesize({
      engineId: 'e',
      text: 'x',
      rate: 1,
      voiceDesignPrompt: 'a deep male voice',
    })
    expect(request.voiceDesignPrompt).toBeUndefined()
    expect('voiceDesignPrompt' in request).toBe(false)
  })

  it('键名只有一处字面量：构造器写的键就是读口认的键（改名不会两边各自漂移）', () => {
    expect(bodies.ids(['x'])).toHaveProperty(BODY.ids)
    expect(bodies.keys(['x'])).toHaveProperty(BODY.keys)
    expect(bodies.enabled(true)).toHaveProperty(BODY.enabled)
    expect(bodies.runLogin()).toHaveProperty(BODY.runLogin)
    expect(bodies.loginAction('x')).toHaveProperty(BODY.loginAction)
    expect(bodies.authCookies({})).toHaveProperty(BODY.cookies)
    expect(
      bodies.shelfListen({ chapterIndex: 0, paragraphIndex: 0, engineId: null, voice: null, rate: 1, volume: 1 }),
    ).toHaveProperty(BODY.listen)
    // 与 query 同名的业务键沿用 PARAMS——同一个业务名词不许有第二个字面量
    expect(bodies.searchJob('k')).toHaveProperty(PARAMS.keyword)
    expect(Object.hasOwn(bodies.searchJob('k', ['s']), PARAMS.sourceIds)).toBe(true)
    expect(bodies.exploreList('s', 'k')).toHaveProperty(PARAMS.sourceId)
    expect(bodies.exploreList('s', 'k')).toHaveProperty(PARAMS.kind)
  })

  it('读口拒得如实：空数组、类型错、空白串都点名，不静默放行也不折成空结果', () => {
    expect(() => readBodies.ids({ ids: [] })).toThrow(/非空/)
    expect(() => readBodies.ids({ ids: [1] })).toThrow(/string\[\]/)
    expect(() => readBodies.enabled({ enabled: 'true' })).toThrow(/boolean/)
    expect(() => readBodies.batchEnabled({ ids: ['s'] })).toThrow(/enabled/)
    expect(() => readBodies.searchJob({ keyword: '   ' })).toThrow(/缺 body 字段/)
    expect(() => readBodies.searchJob({ keyword: 'k', sourceIds: 's1' })).toThrow(/需为 string\[\]/)
    expect(() => readBodies.exploreList({ sourceId: 's' })).toThrow(/kind/)
    // 表位值类型也要查：非字符串值会一路拼出 "[object Object]" 垃圾出站头
    expect(() => readBodies.auth({ [BODY.cookies]: { token: 1 } })).toThrow(/Record<string,string>/)
    expect(() => readBodies.auth({ [BODY.cookies]: { token: 'a' }, [BODY.headers]: { ua: null } })).toThrow(
      /Record<string,string>/,
    )
    expect(() => readBodies.auth({ cookies: [], loginInfo: {} })).toThrow(/cookies/)
    expect(() => readBodies.auth({ headers: {}, loginInfo: {} })).toThrow(/headers/)
    expect(() => readBodies.auth({ runLogin: true, loginAction: 'x' })).toThrow()
    expect(() => readBodies.auth({ runLogin: false, cookies: {} })).toThrow()
    expect(readBodies.auth({ cookies: {}, loginInfo: {} })).toEqual({ mode: 'cookies', cookies: {}, loginInfo: {} })
    expect(() => readBodies.auth(null)).toThrow(/cookies/)
    expect(() => readBodies.auth({ cookies: [] })).toThrow(/cookies/)
    // 认不出的 headers 不许静默丢掉：整字段被忽略等于拿半份配置冒充录入了
    expect(() => readBodies.auth({ cookies: {}, headers: 'x' })).toThrow(/headers/)
    expect(() => readBodies.auth({ loginAction: '   ' })).toThrow(/loginAction/)
    // 听书三 shape：必填位点名、typo 类型拒收、订阅来路恰一
    expect(() => readBodies.ttsSynthesize({ text: 'x', rate: 1 })).toThrow(BODY.engineId)
    expect(() => readBodies.ttsSynthesize({ engineId: 'e', rate: 1 })).toThrow(BODY.text)
    expect(() => readBodies.ttsSynthesize({ engineId: 'e', text: 'x', rate: '1' })).toThrow(BODY.rate)
    expect(() => readBodies.ttsSynthesize({ engineId: 'e', text: 'x', rate: 1, voice: 2 })).toThrow(BODY.voice)
    expect(() => readBodies.ttsEnginesImport({})).toThrow(/恰/)
    expect(() => readBodies.ttsEnginesImport({ json: '[]', url: 'https://e' })).toThrow(/恰/)
    expect(() => readBodies.ttsEnginesImport({ url: 'file:///etc/passwd' })).toThrow(/http/)
    expect(() => readBodies.ttsEnginePut({ name: 'n' })).toThrow(PARAMS.url)
    expect(() => readBodies.ttsEnginePut({ name: 'n', url: 'u', enabledCookieJar: true })).not.toThrow()
    expect(readBodies.ttsEnginePut({ name: 'n', url: 'u', enabledCookieJar: true })).toEqual({ name: 'n', url: 'u' })
    expect(() => readBodies.ttsEnginePut({ name: 'n', url: 'u', auth: { headers: {} } })).toThrow(/cookies/)
    expect(() => readBodies.ttsEnginePut(null)).toThrow(PARAMS.name)
  })
})

describe('SourceStatus 与探针失败码分档（跨半契约）', () => {
  it('五态与顺序：未验证 → 探针中 → 待复核 → 可用 → 坏源', () => {
    expect(SOURCE_STATUSES).toEqual(['unverified', 'probing', 'review', 'verified', 'broken'])
  })
  it('失败码两类归因全表可枚举（缺一码运行时也红）', () => {
    expect(Object.keys(PROBE_ERROR_KINDS).sort()).toEqual([
      'DecodeError',
      'Error',
      'FetchError',
      'JsSandboxError',
      'RuleEvalError',
      'RuleMissing',
      'UnsupportedRuleError',
    ])
    expect(PROBE_ERROR_KINDS.Error).toBe('network')
    expect(PROBE_ERROR_KINDS.RuleMissing).toBe('rule')
  })
})

describe('写入契约的往返与边界', () => {
  it('进度与纠错往返，混用操作或原型键必拒绝', () => {
    fc.assert(
      fc.property(
        fc.nat(),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.constantFrom('__proto__', 'constructor', 'prototype'),
        (chapterIndex, offsetRatio, bad) => {
          const progress = bodies.shelfProgress(chapterIndex, offsetRatio)
          expect(readBodies.shelfPut(progress)).toEqual({ kind: 'progress', progress: { chapterIndex, offsetRatio } })
          expect(() => readBodies.shelfPut({ ...progress, patch: { title: 'T' } })).toThrow()
          const add = {
            bookKey: 'k',
            engine: 'e',
            action: 'add',
            constraint: { kind: 'alias', a: 'x', b: String(chapterIndex) },
          } as const
          expect(readBodies.ttsCastConstraint(bodies.ttsCastConstraint(add))).toEqual(add)
          expect(() => readBodies.ttsCastConstraint({ ...add, constraint: { ...add.constraint, b: bad } })).toThrow()
          expect(() => readBodies.ttsCastConstraint({ ...add, action: 'remove', constraintId: 'c' })).toThrow()
        },
      ),
      { seed: 20261213, numRuns: 64 },
    )
  })
})
