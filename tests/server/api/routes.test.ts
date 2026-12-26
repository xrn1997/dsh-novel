import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { PageCache } from '@dsh-novel/server/services/cache/cache.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import type { ApiEnvelope, DirectorModelCatalog, SearchPlan, TtsBookCastView } from '@dsh-novel/shared/wire.js'
import {
  BODY,
  BROWSER_TTS_ENGINE_ID,
  HOST_TTS_SERVICE_ID,
  NOVEL_API_PREFIX,
  PARAMS,
  bodies,
  paramOps,
  queries,
  ROUTES,
  SEG,
} from '@dsh-novel/shared/wire.js'
import { matchRoute, PARAM_PATTERN_PATHS } from '@dsh-novel/server/api/routes.js'
import type { ParamRouteName } from '@dsh-novel/server/api/routes.js'
import { must } from '../../support/fixture.js'
import { envelopeOf, errorOf, startServer, valueOf } from './helpers.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'

/**
 * 路由契约测试。身份对齐（表与分发）已由派生匹配 + 穷尽 Record 在编译期保证（ADR-0051），
 * 这里不再当胶水，只做三件事：
 *  - matchRoute 单元：匹配判据本身（静态优先、变体次序、垃圾尾段不认）；
 *  - 全表烟雾：ROUTES / paramOps 逐条按**正确方法**打过去，落点判据「不是未知路由 404」；
 *  - 405 全表扫描与负对照（未知路由、错前缀、非法百分号、无本地部件、SEG 孤儿）。
 * 落点判据：响应不是「未知路由」404
 * （400/403/404-源不存在/405/503 都算落到了路由上）。
 */

/** 参数路由代表值（原始值——百分号编码归构造器）：烟雾、405 扫描与 ⑧ 模式对照共用一份。 */
const PARAM_SAMPLES: Record<ParamRouteName, string> = {
  sourceProbe: 'uuid-1',
  sourceEnabled: 'uuid-2',
  sourceAiSearch: 'uuid-3',
  sourceAuth: 'uuid-4',
  sourceCapabilities: 'uuid-8',
  sourceDelete: 'uuid-5',
  shelfPut: 'k-1',
  shelfDelete: 'k-2',
  ttsEnginePut: 'uuid-6',
  ttsEngineDelete: 'uuid-7',
}

describe('参数路由模板只有一个家', () => {
  it('PARAM_PATTERN_PATHS 逐条等于 paramOps.pattern（routes 从 wire 派生，不另存第二份路径知识）', () => {
    expect(Object.keys(PARAM_PATTERN_PATHS).sort()).toEqual(Object.keys(paramOps).sort())
    for (const [name, op] of Object.entries(paramOps)) {
      expect(PARAM_PATTERN_PATHS[name as ParamRouteName], name).toBe(op.pattern)
    }
    // 模板里的 `:` 段数与构造器给它的参数个数同阶（改模板不改参数面，匹配会认不出构造出的路径）
    for (const [name, op] of Object.entries(paramOps)) {
      expect(op.pattern.split('/').filter((seg) => seg.startsWith(':')).length, name).toBe(op.path.length)
    }
  })
})

describe('matchRoute 单元', () => {
  it('① 静态路由逐条 (method, path 段) → hit 且名对', () => {
    for (const [name, target] of Object.entries(ROUTES)) {
      const m = matchRoute(target.method, target.path.split('/'))
      expect(m, target.path).toMatchObject({ kind: 'hit', route: name })
      if (m?.kind === 'hit') expect(m.params, target.path).toEqual([])
    }
  })

  it('② 10 条参数路由各一实例 → param-hit 且 params 保真（id/key 原值，不解码）', () => {
    const cases: Array<{ route: ParamRouteName; method: string; segs: string[]; params: string[] }> = [
      { route: 'sourceProbe', method: 'POST', segs: ['sources', 'uuid-1', 'probe'], params: ['uuid-1'] },
      { route: 'sourceEnabled', method: 'POST', segs: ['sources', 'uuid-2', 'enabled'], params: ['uuid-2'] },
      { route: 'sourceAiSearch', method: 'POST', segs: ['sources', 'uuid-3', 'ai-search'], params: ['uuid-3'] },
      { route: 'sourceAuth', method: 'POST', segs: ['sources', 'uuid-4', 'auth'], params: ['uuid-4'] },
      { route: 'sourceCapabilities', method: 'POST', segs: ['sources', 'uuid-8', 'capabilities'], params: ['uuid-8'] },
      { route: 'sourceDelete', method: 'DELETE', segs: ['sources', 'uuid-5'], params: ['uuid-5'] },
      { route: 'shelfPut', method: 'PUT', segs: ['shelf', 'book%3Akey'], params: ['book%3Akey'] },
      { route: 'shelfDelete', method: 'DELETE', segs: ['shelf', 'other%2Fkey'], params: ['other%2Fkey'] },
      { route: 'ttsEnginePut', method: 'PUT', segs: ['tts', 'engines', 'http%3Auuid-6'], params: ['http%3Auuid-6'] },
      {
        route: 'ttsEngineDelete',
        method: 'DELETE',
        segs: ['tts', 'engines', 'http%3Auuid-7'],
        params: ['http%3Auuid-7'],
      },
    ]
    for (const c of cases) {
      const m = matchRoute(c.method, c.segs)
      expect(m, c.route).toMatchObject({ kind: 'param-hit', route: c.route })
      if (m?.kind === 'param-hit') expect(m.params, c.route).toEqual(c.params)
    }
  })

  it('③ POST sources/import → 静态命中，不落参数表', () => {
    expect(matchRoute('POST', ['sources', 'import'])).toMatchObject({ kind: 'hit', route: 'sourcesImport' })
  })

  it('④ DELETE sources/import → method-mismatch（需 POST；静态优先于参数，不当成删源）', () => {
    expect(matchRoute('DELETE', ['sources', 'import'])).toEqual({
      kind: 'method-mismatch',
      expectedMethod: 'POST',
      pathForMessage: 'sources/import',
    })
  })

  it('⑤ GET sources/xyz → method-mismatch（需 DELETE；此前落 404 未知路由，行为收紧点）', () => {
    expect(matchRoute('GET', ['sources', 'xyz'])).toEqual({
      kind: 'method-mismatch',
      expectedMethod: 'DELETE',
      pathForMessage: 'sources/:id',
    })
  })

  it('⑥ 垃圾尾段 GET shelf/batch-delete/extra → null（404 未知路由；此前忽略尾段照接）', () => {
    expect(matchRoute('GET', ['shelf', 'batch-delete', 'extra'])).toBeNull()
  })

  it('⑦ shelf/:key 方法全不中 → 取先出现的变体（PUT）做 method-mismatch', () => {
    expect(matchRoute('POST', ['shelf', 'k'])).toEqual({
      kind: 'method-mismatch',
      expectedMethod: 'PUT',
      pathForMessage: 'shelf/:key',
    })
  })

  it('⑧ PARAM_PATTERN_PATHS 与 paramOps.at(样本).path 逐条相等（两处模板无编译期绑定，漂移在这里现形）', () => {
    for (const [name, pattern] of Object.entries(PARAM_PATTERN_PATHS) as Array<[ParamRouteName, string]>) {
      expect(paramOps[name].at(PARAM_SAMPLES[name]).path, name).toBe(pattern.replace(/:\w+/, PARAM_SAMPLES[name]))
    }
  })

  it('⑨ 同路径多静态方法（tts/cast：GET + PUT）各按方法命中；方法全不中报**先声明**的那条', () => {
    expect(matchRoute('GET', ['tts', 'cast'])).toMatchObject({ kind: 'hit', route: 'ttsCastGet' })
    expect(matchRoute('PUT', ['tts', 'cast'])).toMatchObject({ kind: 'hit', route: 'ttsCastPut' })
    expect(matchRoute('DELETE', ['tts', 'cast'])).toEqual({
      kind: 'method-mismatch',
      expectedMethod: 'GET',
      pathForMessage: 'tts/cast',
    })
  })

  it('⑩ 同路径多方法的另一种声明序（tts/drama-export：POST 在前、GET 在后）→ mismatch 报 POST', () => {
    expect(matchRoute('POST', ['tts', 'drama-export'])).toMatchObject({ kind: 'hit', route: 'ttsDramaExport' })
    expect(matchRoute('GET', ['tts', 'drama-export'])).toMatchObject({ kind: 'hit', route: 'ttsDramaExportStatus' })
    expect(matchRoute('DELETE', ['tts', 'drama-export'])).toEqual({
      kind: 'method-mismatch',
      expectedMethod: 'POST',
      pathForMessage: 'tts/drama-export',
    })
  })
})

let svc: ReadingService, base: string, close: () => Promise<void>
let dataDir: string
let voiceModel = 'model-a'
beforeAll(async () => {
  const dir = await makeTempDir('novel-routes-')
  dataDir = dir
  svc = trackService(
    await ReadingService.create({
      dir,
      tts: {
        // 宿主 textToSpeech 的最小读数：切 provider 即切音色作用域（选角视图只读目录，不合成）。
        readService: (name: string) =>
          name === 'textToSpeech'
            ? {
                snapshot: () => ({
                  selected: voiceModel,
                  providers: [
                    {
                      id: voiceModel,
                      voices: ['shared', '旁白', '苏杭'],
                      audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
                      maxCharacters: 200,
                      availability: { phase: 'ready' },
                    },
                  ],
                }),
              }
            : undefined,
      },
      fetchImpl: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    }),
  )
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

async function call<T = unknown>(
  route: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; json: ApiEnvelope<T> }> {
  // 无体时不建 body/headers 键：显式 `undefined` 在 fetch 的 init 上非法（载荷类形状按缺席表达）
  const r = await fetch(`${base}${NOVEL_API_PREFIX}${route === '' ? '' : `/${route}`}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return { status: r.status, json: await envelopeOf<T>(r) }
}

/** 落点判据：不是「未知路由」404 */
const landed = (res: { status: number; json: ApiEnvelope<unknown> }): boolean => {
  const error = res.json.error
  return !(res.status === 404 && error !== undefined && error.message.startsWith('未知路由'))
}

/** 烟雾调用：判据只到落点，故非流路由读完整信封；两条观察流（path 以 job-stream 段收尾）读到
 *  首帧就断流——不掐的话活连接挂到 afterAll，真 http.Server 的 close 永远等不到（整文件超时）。
 *  掐流后没有错误信封可读，故流的落点证据由首帧承担（`framed` 标记、载荷随 `json` 带回）：
 *  未知路由 404 是 JSON 信封、没有 data 行，落回通用 `landed` 判负。 */
async function smoke(target: {
  method: string
  path: string
}): Promise<{ status: number; json: ApiEnvelope<unknown>; framed: boolean }> {
  if (!target.path.endsWith(`/${SEG.jobStream}`)) {
    return { ...(await call(target.path, target.method)), framed: false }
  }
  const ac = new AbortController()
  const res = await fetch(`${base}${NOVEL_API_PREFIX}/${target.path}`, { method: target.method, signal: ac.signal })
  const status = res.status
  const first = await res.body?.getReader().read() // 首帧到手（空库是 {job:null} 基线帧）
  ac.abort() // 断流：不留活连接给 afterAll
  const text = new TextDecoder().decode(first?.value)
  const frame = text.split(/\r?\n/).find((line) => line.startsWith('data: '))
  // 帧不是信封：这里只当未知 JSON 承载，用例对它仅做「带 job 键」的断言
  return frame === undefined
    ? { status, json: JSON.parse(text) as ApiEnvelope<unknown>, framed: false } // 错误信封（小，首块即全）
    : { status, json: JSON.parse(frame.slice('data: '.length)) as ApiEnvelope<unknown>, framed: true }
}

/** 参数路由的代表实例目标（客户端视角：原始值过构造器，编码由构造器负责） */
const paramTarget = (name: ParamRouteName): { method: string; path: string } => ({
  method: paramOps[name].method,
  path: paramOps[name].path(PARAM_SAMPLES[name]),
})

describe('全表烟雾：正确方法 → 落点（非未知路由 404）', () => {
  it('静态路由逐条落点', async () => {
    for (const [name, target] of Object.entries(ROUTES)) {
      const res = await smoke(target)
      if (res.framed) {
        // 观察流掐流后没有错误信封：落点判据换成「首帧可解析且带 job 键」（未知路由 404 没有 data 行，落回 landed 判负）
        expect(res.status, `${name} ${target.path}`).toBe(200)
        expect(res.json, `${name} ${target.path}`).toHaveProperty('job')
      } else {
        expect(landed(res), `${name} ${target.method} /${target.path}`).toBe(true)
      }
    }
  })

  it('参数路由逐条落点（各一代表实例）', async () => {
    for (const name of Object.keys(paramOps) as ParamRouteName[]) {
      const target = paramTarget(name)
      const res = await smoke(target)
      expect(landed(res), `${name} ${target.method} ${target.path}`).toBe(true)
    }
  })

  it('health → 200 与信封', async () => {
    const res = await call<{ name: string; apiVersion: number }>(ROUTES.health.path, 'GET')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, value: { name: 'dsh-novel', apiVersion: 1 } })
  })

  it('tts/director/models：宿主 llm 面缺席 → 200 + available:false（不是空目录、不是 404）', async () => {
    const res = await call<DirectorModelCatalog>(ROUTES.ttsDirectorModels.path, 'GET')
    expect(res.status).toBe(200)
    expect(res.json.value).toEqual({ available: false, providers: [], failedProviders: 0 })
  })

  it('sources/batch-delete 未知 id → removed:0（未知 id 静默跳过，不是失败）', async () => {
    const bd = await call<{ removed: number }>(ROUTES.sourcesBatchDelete.path, 'POST', { ids: ['nope'] })
    expect(bd.status).toBe(200)
    expect(must(bd.json.value, 'removed').removed).toBe(0)
  })

  it('reading 面 query 齐全 → 落点（searchPlan 空参与集；book/toc/chapter/navigation 落在源不存在）', async () => {
    // 搜索参与计划：参与集唯一主人在服务端，空库 → 空参与集
    const plan = await call<SearchPlan>(ROUTES.searchPlan.path, 'GET')
    expect(plan.status).toBe(200)
    expect(plan.json.value).toEqual({ sourceIds: [] })

    for (const r of [ROUTES.book, ROUTES.toc, ROUTES.chapter, ROUTES.navigation]) {
      const q = `sourceId=x&url=${encodeURIComponent('https://x/b')}${r === ROUTES.chapter ? '&index=0' : ''}`
      const res = await call(`${r.path}?${q}`, 'GET')
      expect(landed(res)).toBe(true) // 落在源不存在（requireSourceUrl 通过后）
    }
  })

  it('参数路由源不存在 → 404「源不存在」；sourceDelete → removed:false', async () => {
    // probe / enabled 带不存在的 id → 落在「源不存在」404（不是未知路由）
    const cases: Array<[string, unknown]> = [
      [paramOps.sourceProbe.path('nope'), {}],
      [paramOps.sourceEnabled.path('nope'), { enabled: true }],
    ]
    for (const [route, body] of cases) {
      const res = await call(route, 'POST', body)
      expect(res.status, route).toBe(404)
      expect(must(res.json.error, '错误信封').message.startsWith('源不存在'), route).toBe(true)
    }
    const del = await call<{ removed: boolean }>(paramOps.sourceDelete.path('nope'), 'DELETE')
    expect(del.status).toBe(200)
    expect(del.json.value).toEqual({ removed: false })
  })

  it('auth 路由：垃圾 body {}/未知源 → 400（body 形状分派先于存在性——此前存在性预检先回 404，行为收紧钉）；合法 body + 未知源 → 404「源不存在」', async () => {
    const bad = await call(paramOps.sourceAuth.path('nope'), 'POST', {})
    expect(bad.status).toBe(400)
    expect(must(bad.json.error, '错误信封').message.startsWith('body 需为')).toBe(true)
    // 404 通道仍活：形状过了 readBodies.auth，门内 requireSource 接棒（SourceNotFoundError 经 classify）
    const gone = await call(paramOps.sourceAuth.path('nope'), 'POST', { runLogin: true })
    expect(gone.status).toBe(404)
    expect(must(gone.json.error, '错误信封').message.startsWith('源不存在')).toBe(true)
  })

  it('本地读口参数齐全 → 404「本地产物不存在」（不是未知路由）', async () => {
    for (const r of [
      `${ROUTES.localOriginal.path}?id=x`,
      `${ROUTES.localDocument.path}?id=x&documentId=d0`,
      `${ROUTES.localResource.path}?id=x&resourceId=r0`,
      `${ROUTES.localWarnings.path}?id=x`,
    ]) {
      const res = await call(r, 'GET')
      expect(res.status, r).toBe(404)
      expect(landed(res), r).toBe(true)
    }
  })
})

/** 错方法恒取路由表之外的 PATCH——不从被测表自己派生（表里方法配错时，派生期望会跟着错）。 */
describe('已知路由错方法 → 405（全表扫描）', () => {
  it('静态路由逐条：错方法 → 405 MethodNotAllowed', async () => {
    for (const [name, target] of Object.entries(ROUTES)) {
      const res = await call(target.path, 'PATCH')
      expect(res.status, `${name} ${target.path}`).toBe(405)
      expect(must(res.json.error, '错误信封').code, `${name} ${target.path}`).toBe('MethodNotAllowed')
    }
  })

  it('参数路由逐条：代表实例错方法 → 405（路径认得、方法不对）', async () => {
    for (const name of Object.keys(paramOps) as ParamRouteName[]) {
      const target = paramTarget(name)
      const res = await call(target.path, 'PATCH')
      expect(res.status, `${name} ${target.path}`).toBe(405)
      expect(must(res.json.error, '错误信封').code, `${name} ${target.path}`).toBe('MethodNotAllowed')
    }
  })

  it('GET sources/xyz → 405 需 DELETE（行为收紧钉子：此前落 404 未知路由）', async () => {
    const res = await call(`${ROUTES.sources.path}/xyz`, 'GET')
    expect(res.status).toBe(405)
    expect(must(res.json.error, '错误信封').code).toBe('MethodNotAllowed')
    expect(must(res.json.error, '错误信封').message).toBe('方法不允许: GET（/novel-api/sources/:id 需 DELETE）')
  })
})

describe('负对照', () => {
  it('未知路由 / 错误前缀仍是 404', async () => {
    const unknown = await call('nope', 'GET')
    expect(unknown.status).toBe(404)
    expect(must(unknown.json.error, '错误信封').message.startsWith('未知路由')).toBe(true)
    expect((await fetch(`${base}/other/sources`)).status).toBe(404)
  })

  it('shelf key 非法百分号编码 → 400（此前 URIError 归 other → 500）', async () => {
    const d = await fetch(`${base}${NOVEL_API_PREFIX}/shelf/%E0%A4%A`, { method: 'DELETE' })
    expect(d.status).toBe(400)
    expect((await errorOf(d)).code).toBe('BadRequest')
  })

  it('local / tts part 缺席（from() 不传对应部件）→ 503 Unavailable（判据归门面动词）', async () => {
    const dir = await makeTempDir('novel-routes-nolocal-')
    const jar = new CookieJar()
    const bare = trackService(
      await ReadingService.from({
        registry: await SourceRegistry.load(dir),
        shelf: await Shelf.load(dir),
        cache: new PageCache(dir),
        fetcher: createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }),
        cookieJar: jar,
      }),
    )
    const { base: b2, close: c2 } = await startServer(bare)
    try {
      for (const [route, method, body] of [
        [`${ROUTES.localImport.path}?name=a.txt`, 'POST', undefined],
        [`${ROUTES.local.path}?id=x`, 'DELETE', undefined],
        [`${ROUTES.localDocument.path}?id=x&documentId=d0`, 'GET', undefined],
        [`${ROUTES.localResource.path}?id=x&resourceId=r0`, 'GET', undefined],
        [`${ROUTES.localWarnings.path}?id=x`, 'GET', undefined],
        [`${ROUTES.localOriginal.path}?id=x`, 'GET', undefined],
        [ROUTES.ttsSources.path, 'GET', undefined],
        [ROUTES.ttsEngines.path, 'GET', undefined],
        [ROUTES.ttsSynthesize.path, 'POST', { engineId: 'builtin:baidu', text: 'x', rate: 1 }],
        [ROUTES.ttsEnginesImport.path, 'POST', { url: 'https://e.example/list.json' }],
        [`${ROUTES.ttsAudio.path}?key=${'0'.repeat(32)}`, 'GET', undefined],
        [paramOps.ttsEnginePut.path('http:x'), 'PUT', { name: 'n', url: 'https://e/x' }],
        [paramOps.ttsEngineDelete.path('http:x'), 'DELETE', undefined],
      ] as const) {
        const r = await fetch(`${b2}${NOVEL_API_PREFIX}/${route}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        })
        expect(r.status, route).toBe(503)
        expect((await errorOf(r)).code, route).toBe('Unavailable')
      }
    } finally {
      await c2()
    }
  })

  it('SEG 每一段都被某条路由使用（单一真相自洽：无孤儿段、无手抄段）', () => {
    const used = new Set<string>()
    for (const r of Object.values(ROUTES)) for (const s of r.segs) used.add(s)
    for (const op of Object.values(paramOps)) for (const s of op.path('x').split('/')) used.add(s)
    for (const [name, seg] of Object.entries(SEG)) {
      expect(used.has(seg), `SEG.${name}（${seg}）未被任何路由使用`).toBe(true)
    }
  })
})

describe('tts cast 路由：图谱视图 / 偏好与音色锁 / 用户纠错账', () => {
  const bookKey = 'https://cast.example/book/1'
  const engineId = 'http:cast'
  const entityId = 'global:苏晴'
  /** 只被提过一次、没说过话的幽灵：视图给它 `admitted: false`，但保留在图谱里。 */
  const ghostId = 'global:计划先'
  const storageKey = storageKeyOf(identityOf('选角之书', '某作者'), bookKey)

  beforeAll(async () => {
    svc.shelfAdd(bookKey, { sourceId: 'cast-source', title: '选角之书', author: '某作者' })
    const store = new BookGraphStore(dataDir)
    await store.loadOrCreate(identityOf('选角之书', '某作者'), bookKey)
    await store.recordChapterEntities(
      storageKey,
      [
        {
          entityId,
          displayName: '苏晴',
          aliases: ['苏晴', '晴儿'],
          namespace: 'global',
          mentionCount: 7,
          dialogueCount: 4,
          genderScore: 1,
          ageHint: 'adult',
        },
        {
          entityId: ghostId,
          displayName: '计划先',
          aliases: ['计划先'],
          namespace: 'global',
          mentionCount: 1,
          dialogueCount: 0,
          genderScore: 0,
          ageHint: 'unknown',
        },
      ],
      [],
      [],
      { index: 0, textHash: 'cast-seed' },
    )
    // 同名改写候选：只提示、不合并
    const sequelKey = storageKeyOf(identityOf('选角之书 番外', '某作者'), 'https://cast.example/book/2')
    await store.loadOrCreate(identityOf('选角之书 番外', '某作者'), 'https://cast.example/book/2')
    await store.recordChapterEntities(sequelKey, [])
  })

  it('GET → 图谱写真：entity / lock 投影 / 改名候选；不在架的书 400', async () => {
    const view = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(view.storageKey).toBe(storageKey)
    expect(view.identity.title).toBe('选角之书')
    expect(view.mode).toBe('expressive')
    expect(view.narratorVoiceId).toBeNull()
    expect(view.chaptersRecorded).toBe(1)
    expect(view.titleRewriteSuggestions.map((suggestion) => suggestion.title)).toEqual(['选角之书 番外'])
    const entity = must(
      view.entities.find((row) => row.entityId === entityId),
      'entity',
    )
    expect(entity).toMatchObject({
      displayName: '苏晴',
      mentionCount: 7,
      roleTier: 'main',
      genderScore: 1,
      ageHint: 'adult',
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    })
    const ghost = must(
      view.entities.find((row) => row.entityId === ghostId),
      'ghost',
    )
    expect(ghost.admitted).toBe(false)

    const missing = await fetch(
      `${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey: 'https://nope/1', engineId })}`,
    )
    expect(missing.status).toBe(400)
    expect((await errorOf(missing)).message).toContain('书架里没有这本书')
  })

  it('GET ?lite=1 → 返回 mode 与旁白读数，跳过角色列表、约束和全目录改名扫描', async () => {
    const view = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId, lite: true })}`),
    )
    expect(view.storageKey).toBe(storageKey)
    expect(view.identity.title).toBe('选角之书')
    expect(view.mode).toBe('expressive')
    expect(view.chaptersRecorded).toBe(1)
    expect(view.entities).toEqual([])
    expect(view.constraints).toEqual([])
    expect(view.titleRewriteSuggestions).toEqual([])
  })

  it('新书在朗读源缺席（scope === null）时保存 mode，落盘图谱保留真实书名与作者', async () => {
    const freshBookKey = 'https://cast.example/book/fresh-mode-only'
    svc.shelfAdd(freshBookKey, { sourceId: 'cast-source', title: '未建图之书', author: '某作者' })
    const res = await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey: freshBookKey, engine: 'http:missing-engine', mode: 'single' })),
    })
    expect(res.status).toBe(200)
    const freshStorageKey = storageKeyOf(identityOf('未建图之书', '某作者'), freshBookKey)
    const store = new BookGraphStore(dataDir)
    const disk = JSON.parse(await readFile(store.fileOf(freshStorageKey), 'utf8')) as {
      storageKey: string
      identity: { title: string; author: string }
      preferredMode: string
    }
    expect(disk.storageKey).toBe(freshStorageKey)
    expect(disk.identity.title).toBe('未建图之书')
    expect(disk.identity.author).toBe('某作者')
    expect(disk.preferredMode).toBe('single')
  })

  it('同一宿主服务切换供应商，旁白和角色锁各自独立；切回恢复', async () => {
    const engine = HOST_TTS_SERVICE_ID
    const get = async () =>
      valueOf<TtsBookCastView>(
        await fetch(base + NOVEL_API_PREFIX + '/' + queries.ttsCast({ bookKey, engineId: engine })),
      )
    const put = async (voice: string | null) =>
      valueOf<TtsBookCastView>(
        await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            bodies.ttsCastPut({
              bookKey,
              engine,
              narratorVoiceId: voice ?? '',
              voiceLock: { entityId, voiceId: voice },
            }),
          ),
        }),
      )
    expect((await put('shared')).narratorVoiceId).toBe('shared')
    try {
      voiceModel = 'model-b'
      const other = await get()
      expect(other.narratorVoiceId).toBeNull()
      expect(other.entities.find((row) => row.entityId === entityId)?.locked).toBe(false)
      voiceModel = 'model-a'
      const back = await get()
      expect(back.narratorVoiceId).toBe('shared')
      expect(back.entities.find((row) => row.entityId === entityId)?.voiceId).toBe('shared')
    } finally {
      voiceModel = 'model-a'
      await put(null)
    }
  })

  it('未注册的引擎拒绝保存角色锁', async () => {
    const result = await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, voiceLock: { entityId, voiceId: '苏杭' } })),
    })
    expect((await errorOf(result)).code).toBe('TTS_ENGINE_UNAVAILABLE')
  })

  it('朗读源不可用时仍能存模式：mode 是全局偏好，不跟着音色作用域一起拒', async () => {
    const put = async (mode: 'expressive' | 'single') =>
      fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, mode })),
      })
    const saved = await put('single')
    expect(saved.status).toBe(200)
    expect((await valueOf<TtsBookCastView>(saved)).mode).toBe('single')
    // 还原，后面的用例还读同一本图谱
    expect((await put('expressive')).status).toBe(200)
  })

  it('PUT → 递增 graphRevision、保存旁白/模式与分引擎锁；切引擎标缺锁但不抹旧锁', async () => {
    const engineId = HOST_TTS_SERVICE_ID
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    const put = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bodies.ttsCastPut({
          bookKey,
          engine: engineId,
          narratorVoiceId: '旁白',
          mode: 'multi',
          voiceLock: { entityId, voiceId: '苏杭' },
        }),
      ),
    })
    const view = await valueOf<TtsBookCastView>(put)
    expect(put.status).toBe(200)
    expect(view.graphRevision).toBeGreaterThan(before.graphRevision)
    expect(view.narratorVoiceId).toBe('旁白')
    expect(view.mode).toBe('multi')
    const entity = must(
      view.entities.find((row) => row.entityId === entityId),
      'entity',
    )
    expect(entity).toMatchObject({ voiceId: '苏杭', locked: true, lockMissingOnEngine: false })

    // 换引擎读：没有这把锁 → lockMissingOnEngine；旧引擎的锁仍在
    const other = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId: BROWSER_TTS_ENGINE_ID })}`),
    )
    expect(other.narratorVoiceId).toBeNull()
    expect(
      must(
        other.entities.find((row) => row.entityId === entityId),
        'other entity',
      ).lockMissingOnEngine,
    ).toBe(true)
    const back = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(
      must(
        back.entities.find((row) => row.entityId === entityId),
        'back entity',
      ).voiceId,
    ).toBe('苏杭')

    // 解锁：显式 null 删掉当前引擎的锁
    const unlocked = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, voiceLock: { entityId, voiceId: null } })),
      }),
    )
    expect(
      must(
        unlocked.entities.find((row) => row.entityId === entityId),
        'unlocked',
      ).locked,
    ).toBe(false)
  })

  it('POST /tts/cast/constraint：add 落 user 约束，remove 精确撤销；revision 只增不减', async () => {
    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: {
              kind: 'speaker-override',
              a: entityId,
              value: entityId,
              chapterIndex: 0,
              fragmentId: 'ch0:p1:f0',
            },
          }),
        ),
      }),
    )
    const constraint = must(
      added.constraints.find((row) => row.kind === 'speaker-override'),
      'constraint',
    )
    expect(constraint).toMatchObject({ source: 'user', a: entityId, chapterIndex: 0, fragmentId: 'ch0:p1:f0' })

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: constraint.id,
          }),
        ),
      }),
    )
    expect(removed.constraints.some((row) => row.id === constraint.id)).toBe(false)
    expect(removed.graphRevision).toBeGreaterThan(added.graphRevision)
  })

  it('未确认实体的准入：用户约束引用后进主表，撤销后回到未确认', async () => {
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(
      must(
        before.entities.find((row) => row.entityId === ghostId),
        'ghost',
      ).admitted,
    ).toBe(false)

    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'alias', a: ghostId, b: entityId },
          }),
        ),
      }),
    )
    expect(
      must(
        added.entities.find((row) => row.entityId === ghostId),
        'ghost admitted',
      ).admitted,
    ).toBe(true)
    const alias = must(
      added.constraints.find((row) => row.kind === 'alias' && row.a === ghostId),
      'alias',
    )

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: alias.id,
          }),
        ),
      }),
    )
    expect(
      must(
        removed.entities.find((row) => row.entityId === ghostId),
        'ghost back',
      ).admitted,
    ).toBe(false)
  })

  it('POST exclude-entity：视图剔除该实体，撤销后原样回来', async () => {
    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'exclude-entity', a: ghostId },
          }),
        ),
      }),
    )
    expect(added.entities.some((row) => row.entityId === ghostId)).toBe(false)
    const exclude = must(
      added.constraints.find((row) => row.kind === 'exclude-entity'),
      'exclude constraint',
    )

    const restored = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: exclude.id,
          }),
        ),
      }),
    )
    expect(restored.entities.some((row) => row.entityId === ghostId)).toBe(true)
  })

  it('称谓派生等价类：视图对「王林师兄」标非角色时同时剔除「王林」，撤销后两行一起回来', async () => {
    const variantBook = 'https://cast.example/book/title-variant'
    const variantStorageKey = storageKeyOf(identityOf('修仙之书', '某作者'), variantBook)
    svc.shelfAdd(variantBook, { sourceId: 'cast-source', title: '修仙之书', author: '某作者' })
    const store = new BookGraphStore(dataDir)
    await store.loadOrCreate(identityOf('修仙之书', '某作者'), variantBook)
    await store.recordChapterEntities(
      variantStorageKey,
      [
        {
          entityId: 'global:王林',
          displayName: '王林',
          aliases: ['王林'],
          namespace: 'global',
          mentionCount: 4,
          dialogueCount: 2,
          genderScore: -1,
          ageHint: 'adult',
        },
        {
          entityId: 'global:王林师兄',
          displayName: '王林师兄',
          aliases: ['王林师兄'],
          namespace: 'global',
          mentionCount: 3,
          dialogueCount: 1,
          genderScore: -1,
          ageHint: 'adult',
        },
      ],
      [],
      [],
      { index: 0, textHash: 'title-variant-seed' },
    )

    const excluded = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey: variantBook,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'exclude-entity', a: 'global:王林师兄' },
          }),
        ),
      }),
    )
    expect(excluded.entities.some((row) => row.entityId === 'global:王林师兄')).toBe(false)
    expect(
      excluded.entities.some((row) => row.entityId === 'global:王林'),
      '视图必须与规划器同口径剔除整条分量',
    ).toBe(false)

    const exclude = must(
      excluded.constraints.find((row) => row.kind === 'exclude-entity'),
      'exclude constraint',
    )
    const restored = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey: variantBook,
            engine: engineId,
            action: 'remove',
            constraintId: exclude.id,
          }),
        ),
      }),
    )
    expect(restored.entities.some((row) => row.entityId === 'global:王林')).toBe(true)
    expect(restored.entities.some((row) => row.entityId === 'global:王林师兄')).toBe(true)
  })

  it('POST gender 约束立即投影到 castViewOf 性别分数，撤销后恢复原判读', async () => {
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    const originalScore = must(
      before.entities.find((row) => row.entityId === entityId),
      'target',
    ).genderScore

    const flipped = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'gender', a: entityId, value: originalScore > 0 ? 'male' : 'female' },
          }),
        ),
      }),
    )
    const gender = must(
      flipped.constraints.find((row) => row.kind === 'gender'),
      'gender constraint',
    )
    expect(gender.id, '服务端按实体键铸稳定 id，反复切换覆盖同一行').toBe(`user:gender:${entityId}`)
    const flippedScore = must(
      flipped.entities.find((row) => row.entityId === entityId),
      'flipped',
    ).genderScore
    expect(flippedScore).toBe(originalScore > 0 ? -1 : 1)

    // 再切一次：同一实体只留一行，最后一次表态胜。
    const toggled = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'gender', a: entityId, value: originalScore > 0 ? 'female' : 'male' },
          }),
        ),
      }),
    )
    const genderRows = toggled.constraints.filter((row) => row.kind === 'gender')
    expect(genderRows, '反复切换只留一行').toHaveLength(1)
    expect(genderRows[0]?.value).toBe(originalScore > 0 ? 'female' : 'male')

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: gender.id,
          }),
        ),
      }),
    )
    expect(
      must(
        removed.entities.find((row) => row.entityId === entityId),
        'restored',
      ).genderScore,
    ).toBe(originalScore)
  })

  it('坏 body / 缺 query → 400，且错误点名具体字段', async () => {
    const noBook = await fetch(
      `${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastGet.path}?engine=${encodeURIComponent(engineId)}`,
    )
    expect(noBook.status).toBe(400)
    expect((await errorOf(noBook)).message).toContain(PARAMS.bookKey)

    const badMode = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, engine: engineId, mode: 'calm' }),
    })
    expect(badMode.status).toBe(400)
    expect((await errorOf(badMode)).message).toContain('single / multi / expressive')

    const badAction = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, engine: engineId, action: 'rewrite' }),
    })
    expect(badAction.status).toBe(400)
    expect((await errorOf(badAction)).message).toContain(BODY.action)

    const badGender = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bookKey,
        engine: engineId,
        action: 'add',
        constraint: { kind: 'gender', a: entityId, value: 'Female' },
      }),
    })
    expect(badGender.status).toBe(400)
    expect((await errorOf(badGender)).message).toContain('male / female / unknown')

    const badOrganize = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastOrganize.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: engineId }),
    })
    expect(badOrganize.status).toBe(400)
    expect((await errorOf(badOrganize)).message).toContain(PARAMS.bookKey)

    const noModel = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastOrganize.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastOrganize({ bookKey, engine: engineId })),
    })
    expect(noModel.status).toBe(400)
    expect((await errorOf(noModel)).message).toContain('服务商与模型')
  })
})
