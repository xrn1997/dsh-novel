import { describe, expect, it } from 'vitest'
import { paramOps, ROUTES } from '@dsh-novel/shared/wire.js'
import type { RouteName } from '@dsh-novel/server/api/routes.js'
import type { ParamRouteName } from '@dsh-novel/server/api/routes.js'

/**
 * `/novel-api` 的**副作用表**：每条路由只允许落到一档，改路由/加路由必须在这张表上表态。
 *
 * - `read` 只读（可以写派生缓存）：方法与 GET 绑定，不因一次调用改持久状态。
 * - `write` 改持久状态（sources.json / shelf.json / 书库文件 / 朗读引擎 / 选角账）。
 * - `task` 起后台任务或在内存里推进一轮状态（搜索/发现/合成/导出），任务收尾后的持久化由别的主人负责。
 *
 * 本轮**不改** `/novel-api` 的写授权（会打死匿名读与 `apiAllowHosts`，另立方案）；这张表是后续
 * 授权面的判据来源：写与 task 档就是要收口的那一批，读档必须保持匿名可达。
 */

type Effect = 'read' | 'write' | 'task'

const ROUTE_EFFECTS: Record<RouteName, Effect> = {
  health: 'read',
  sources: 'read',
  sourcesImport: 'write',
  sourcesJobStatus: 'read',
  sourcesJobCancel: 'task',
  sourcesBatchProbe: 'write',
  sourcesBatchEnabled: 'write',
  sourcesBatchAiSearch: 'write',
  sourcesBatchDelete: 'write',
  search: 'read',
  searchPlan: 'read',
  searchJob: 'task',
  searchJobStatus: 'read',
  searchJobStream: 'read',
  searchJobCancel: 'task',
  exploreKinds: 'read',
  exploreList: 'task',
  exploreListMore: 'task',
  exploreListStatus: 'read',
  exploreListStream: 'read',
  exploreListCancel: 'task',
  book: 'read',
  toc: 'read',
  chapter: 'read',
  navigation: 'read',
  shelf: 'read',
  shelfBatchDelete: 'write',
  exportBook: 'read',
  localImport: 'write',
  local: 'write',
  localOriginal: 'read',
  localDocument: 'read',
  localResource: 'read',
  localWarnings: 'read',
  ttsSources: 'read',
  ttsSynthesize: 'task',
  ttsPlan: 'read',
  ttsCastGet: 'read',
  ttsCastPut: 'write',
  ttsCastConstraint: 'write',
  ttsCastOrganize: 'write',
  ttsEngines: 'read',
  ttsEnginesImport: 'write',
  ttsDirectorModels: 'read',
  ttsAudio: 'read',
  ttsDramaExport: 'task',
  ttsDramaExportStatus: 'read',
  ttsDramaExportCancel: 'task',
  ttsDramaExportAudio: 'read',
}

const PARAM_EFFECTS: Record<ParamRouteName, Effect> = {
  sourceProbe: 'write', // 探针落定五态并写回 sources.json
  sourceEnabled: 'write',
  sourceAiSearch: 'write',
  sourceAuth: 'write',
  sourceCapabilities: 'write',
  sourceDelete: 'write',
  shelfPut: 'write',
  shelfDelete: 'write',
  ttsEnginePut: 'write',
  ttsEngineDelete: 'write',
}

describe('/novel-api 副作用表（读写面各归各档）', () => {
  it('静态路由逐条表态：表与 ROUTES 键集一一对应', () => {
    expect(Object.keys(ROUTE_EFFECTS).sort()).toEqual(Object.keys(ROUTES).sort())
  })

  it('参数路由逐条表态：表与 paramOps 键集一一对应（新增授权路由已在表上）', () => {
    expect(Object.keys(PARAM_EFFECTS).sort()).toEqual(Object.keys(paramOps).sort())
    expect(PARAM_EFFECTS.sourceCapabilities).toBe('write')
  })

  it('读档只能是 GET：GET 才允许进 read 档，写/任务档不得用 GET', () => {
    for (const [name, effect] of Object.entries(ROUTE_EFFECTS)) {
      const method = ROUTES[name as RouteName].method
      if (effect === 'read') expect(method, name).toBe('GET')
      else expect(method, name).not.toBe('GET')
    }
    for (const [name, effect] of Object.entries(PARAM_EFFECTS)) {
      const method = paramOps[name as ParamRouteName].method
      if (effect === 'read') expect(method, name).toBe('GET')
      else expect(method, name).not.toBe('GET')
    }
  })

  it('写与任务档的数量是显式读数（改一条路由就得回来改这里）', () => {
    const count = (m: Record<string, Effect>, e: Effect): number => Object.values(m).filter((x) => x === e).length
    expect({
      staticRead: count(ROUTE_EFFECTS, 'read'),
      staticWrite: count(ROUTE_EFFECTS, 'write'),
      staticTask: count(ROUTE_EFFECTS, 'task'),
      paramWrite: count(PARAM_EFFECTS, 'write'),
    }).toEqual({ staticRead: 28, staticWrite: 12, staticTask: 9, paramWrite: 10 })
  })
})
