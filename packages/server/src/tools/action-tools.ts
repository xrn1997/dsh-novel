import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import type { ShelfOps } from '../services/reading/shelf-ops.js'
import type { SourcesDomain } from '../services/reading/sources-domain.js'
import { SOURCE_STATUSES } from '@dsh-novel/shared/wire.js'
import type { SourceStatus } from '@dsh-novel/shared/wire.js'
import { project } from './project.js'
import {
  renderShelfBook,
  renderShelfList,
  renderShelfRemove,
  renderSourceAiToggle,
  renderSourceList,
  renderSourceProbe,
  renderSourceRemove,
  renderSourceToggle,
  text,
} from './render.js'
import { pickShelfItem, SHELF_ITEM_FIELDS } from './shelf-item.js'
import type { ShelfItem } from './shelf-item.js'

export type CheckAction = (args: Record<string, unknown>) => void
export type ShelfToolService = Pick<ShelfOps, 'list' | 'add' | 'saveProgress' | 'removeBook'>
export type SourceToolService = Pick<SourcesDomain, 'list' | 'probe' | 'setEnabled' | 'setAiSearch' | 'removeSource'>
type ActionTool = { tool: ReturnType<typeof defineTool>; checkAction: CheckAction }

/** action 行是唯一清单：schema 的 enum 由行派生，按行声明的 `needs` 拦缺参；静默兜底会写出读不了的书（宁炸不猜）。 */
const requireArgs = (action: string, present: object, needs: readonly string[]): void => {
  const values = present as Record<string, unknown>
  const missing = needs.filter((k) => values[k] === undefined || values[k] === null)
  if (missing.length > 0) throw new ToolArgsError([`dshnovel_${action} 缺少参数：${missing.join('、')}`])
}

const checkActionOf =
  (rows: Record<string, { needs: readonly string[] }>, toolName: string): CheckAction =>
  (args) => {
    if (typeof args.action !== 'string') throw new ToolArgsError(['缺少参数：action'])
    requireArgs(args.action, args, rowOf<{ needs: readonly string[] }>(rows, args.action, toolName).needs)
  }

/** 必填实参取用：`requireArgs` 已按 `needs` 验过，取不到是不可能状态，仍按同一错误通道炸。 */
const needArg = <T>(value: T | undefined, name: string): T => {
  if (value === undefined) throw new ToolArgsError([`缺少必填参数：${name}`])
  return value
}

/** action 行的唯一查找口：execute 与 render 共用，未知 action 在这里炸，不印兜底话。 */
const rowOf = <R>(rows: Record<string, R>, action: string, tool: string): R => {
  const row = rows[action]
  if (row === undefined) throw new Error(`${tool} 未知 action：${action}`)
  return row
}

/** 离线调用允许没有信号，宿主执行时由信号贯通取消。 */
export interface ToolExec {
  signal?: AbortSignal
}

/** 两个 action 工具共用一条行形：doc / 缺参 / 执行 / 纯文本投影。 */
interface ActionRow<A, V> {
  readonly doc: string
  readonly needs: readonly (keyof A & string)[]
  /** 同步值或 Promise 都收：调用点一律 `await`，故不需要为「回 Promise」硬加 async。
   *  不用 exec 的行照旧只写 `(args)`（TS 允许少参），用到的行才收第二个参数。 */
  execute(args: A, exec: ToolExec): V | Promise<V>
  render(value: V): string
}

const requiredActionsOf = (rows: Record<string, { needs: readonly string[] }>, key: string): string[] =>
  Object.entries(rows)
    .filter(([, row]) => row.needs.includes(key))
    .map(([action]) => action)

/** 参数描述里的「哪个 action 必填」从行派生：加一个 action 不必回来改第二份清单。 */
const needsDoc = (rows: Record<string, { needs: readonly string[] }>, key: string): string => {
  const all = Object.keys(rows)
  const required = requiredActionsOf(rows, key)
  if (required.length === 0) return ''
  if (required.length === all.length) return '（所有 action 必填）'
  if (required.length === 1) return `（仅 ${required[0]} 必填）`
  const unused = all.filter((action) => !required.includes(action))
  return `（${required.join('/')} 必填${unused.length === 0 ? '' : `；${unused.join('/')} 不用`}）`
}

/** 两个 action 工具的出参 schema 共用同一条 action 回显字段。 */
const ACTION_FIELD = { type: 'string', required: true, description: '回显所执行的 action' } as const

export function shelfTool(service: ShelfToolService): ActionTool {
  interface ShelfArgs {
    action: 'list' | 'add' | 'save_progress' | 'remove'
    bookKey?: string
    title?: string
    sourceId?: string
    chapterIndex?: number
    offsetRatio?: number
  }
  type ShelfAction = ShelfArgs['action']
  /** 规范值形状同时是 render/execute 的类型源：schema 改一个字段，行的入参类型跟着变。 */
  const shelfOutputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: ACTION_FIELD,
      books: {
        type: 'array',
        description: '书架条目（仅 list）',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: SHELF_ITEM_FIELDS,
        },
      },
      book: {
        type: 'object',
        additionalProperties: false,
        description: '受影响的单本条目（仅 add/save_progress，字段与 books 条目同形）',
        properties: SHELF_ITEM_FIELDS,
      },
      removed: { type: 'boolean', description: '是否真的移除了（仅 remove）' },
    },
  } as const
  type ShelfOutput = InferValue<typeof shelfOutputSchema>
  /** 书架：一 action 一行；action enum、描述与缺参检查都从这张表派生，不在五处各列一遍。 */
  const shelfRows = {
    list: {
      doc: '列书与进度（只读）',
      needs: [],
      execute: () => {
        const books: ShelfItem[] = project(service.list().map(pickShelfItem))
        return { action: 'list' as const, books }
      },
      render: (v) => renderShelfList(v),
    },
    add: {
      doc: '加书',
      needs: ['bookKey', 'title', 'sourceId'],
      execute: (args: ShelfArgs, exec) => {
        // 取消后不许落写：书架的写是持久化的，把「用户已经不要的那一步」写进去比报错更坏
        exec.signal?.throwIfAborted()
        // 投影改变类型（可空→缺席），出参类型由调用方断言——tools/project.ts 口径
        const book: ShelfItem = project(
          pickShelfItem(
            service.add(needArg(args.bookKey, 'bookKey'), {
              sourceId: needArg(args.sourceId, 'sourceId'),
              title: needArg(args.title, 'title'),
            }),
          ),
        )
        return { action: 'add' as const, book }
      },
      render: (v) => renderShelfBook('add', v),
    },
    save_progress: {
      doc: '存进度（书须已在架）',
      needs: ['bookKey', 'chapterIndex', 'offsetRatio'],
      execute: (args: ShelfArgs, exec) => {
        exec.signal?.throwIfAborted()
        // 缺席在本动词是错误：门面抛 `BookNotOnShelfError`，本层原样上抛，不另造工具面文案。
        const book: ShelfItem = project(
          pickShelfItem(
            service.saveProgress(
              needArg(args.bookKey, 'bookKey'),
              needArg(args.chapterIndex, 'chapterIndex'),
              needArg(args.offsetRatio, 'offsetRatio'),
            ),
          ),
        )
        return { action: 'save_progress' as const, book }
      },
      render: (v) => renderShelfBook('save_progress', v),
    },
    remove: {
      doc: '移出书架（本地书同时删除磁盘副本）',
      needs: ['bookKey'],
      execute: async (args: ShelfArgs, exec) => {
        exec.signal?.throwIfAborted()
        // remove 自身的 boolean 就是权威回执（未知键 false），不再二次核存在性
        const { removed } = await service.removeBook(needArg(args.bookKey, 'bookKey'))
        return { action: 'remove' as const, removed }
      },
      render: (v) => renderShelfRemove(v),
    },
  } satisfies Record<ShelfAction, ActionRow<ShelfArgs, ShelfOutput>>
  const shelfActionNames = Object.keys(shelfRows) as ShelfAction[]

  const shelf = defineTool({
    name: 'dshnovel_shelf',
    description: `书架与阅读进度。action 必填：${Object.entries(shelfRows)
      .map(([k, r]) => `${k}=${r.doc}`)
      .join('；')}。按所选 action 提供对应参数，缺参会报错。`,
    parameters: {
      action: { type: 'string', required: true, enum: shelfActionNames, description: '操作类型' },
      bookKey: { type: 'string', description: `书籍详情页 URL${needsDoc(shelfRows, 'bookKey')}` },
      title: { type: 'string', description: `书名${needsDoc(shelfRows, 'title')}` },
      sourceId: { type: 'string', description: `源 id${needsDoc(shelfRows, 'sourceId')}` },
      chapterIndex: { type: 'integer', description: `读到的章序 0 起${needsDoc(shelfRows, 'chapterIndex')}` },
      offsetRatio: { type: 'number', description: `章内进度 0~1${needsDoc(shelfRows, 'offsetRatio')}` },
    },
    output: {
      schema: shelfOutputSchema,
      render: (args, v) => text(rowOf(shelfRows, args.action, 'dshnovel_shelf').render(v)),
    },
    execute: async (args, exec) => {
      const a = args
      const row = rowOf(shelfRows, a.action, 'dshnovel_shelf')
      requireArgs(a.action, a, row.needs)
      return await row.execute(a, exec)
    },
  })
  return { tool: shelf, checkAction: checkActionOf(shelfRows, shelf.name) }
}

export function sourceTool(service: SourceToolService): ActionTool {
  interface SourceArgs {
    action: 'list' | 'probe' | 'enable' | 'disable' | 'ai-enable' | 'ai-disable' | 'remove'
    sourceId?: string
  }
  type SourceAction = SourceArgs['action']
  /** 规范值形状同时是 render/execute 的类型源：schema 改一个字段，行的入参类型跟着变。 */
  const sourceOutputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: ACTION_FIELD,
      sources: {
        type: 'array',
        description: '源清单（仅 list）',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sourceId: { type: 'string', required: true, description: '源 id' },
            name: { type: 'string', required: true, description: '源名' },
            baseUrl: { type: 'string', required: true, description: '源站地址' },
            enabled: { type: 'boolean', required: true, description: '是否启用（参与搜索）' },
            aiSearch: { type: 'boolean', required: true, description: '是否参与 AI 搜索工具（与启用正交）' },
            type: { type: 'string', required: true, description: '内容形态（text=文本）' },
            status: {
              type: 'string',
              required: true,
              enum: [...SOURCE_STATUSES],
              description: '五态：unverified 未验证 / probing 探针中 / review 待复核 / verified 可用 / broken 坏源',
            },
            statusDetail: { type: 'string', description: '状态原因（失败段级定位或复核留痕）' },
          },
        },
      },
      sourceId: { type: 'string', description: '目标源 id（probe/enable/disable/ai-enable/ai-disable/remove 回显）' },
      enabled: { type: 'boolean', description: '启停后的状态（仅 enable/disable）' },
      aiSearch: { type: 'boolean', description: 'AI 搜索标记后的状态（仅 ai-enable/ai-disable）' },
      removed: { type: 'boolean', description: '是否真的删除了（仅 remove）' },
      status: {
        type: 'string',
        enum: [...SOURCE_STATUSES],
        description: '探针落定后的源状态（五态，见源状态机；仅 probe）',
      },
      ok: { type: 'boolean', description: '探针是否跑通（仅 probe）' },
      itemCount: { type: 'integer', description: '搜索命中条目数（仅 probe）' },
      firstTitle: { type: 'string', description: '首条书名（仅 probe）' },
      error: {
        type: 'object',
        additionalProperties: false,
        description: '失败原因，含段级定位（仅 probe）',
        properties: {
          code: { type: 'string', required: true, description: '失败码' },
          message: { type: 'string', required: true, description: '失败原因（含段级定位时在此）' },
        },
      },
      probedAt: { type: 'integer', description: '探针时间戳（仅 probe）' },
    },
  } as const
  type SourceOutput = InferValue<typeof sourceOutputSchema>
  /** enable/disable 的共用执行体：只差目标状态；存在性防线归门面，工具面不预检。 */
  const toggleSource = (enabled: boolean) => async (args: SourceArgs, exec: ToolExec) => {
    exec.signal?.throwIfAborted()
    const sourceId = needArg(args.sourceId, 'sourceId')
    await service.setEnabled(sourceId, enabled)
    return { action: enabled ? ('enable' as const) : ('disable' as const), sourceId, enabled }
  }
  /** ai-enable/ai-disable 的共用执行体：与启停同一存在性语义，只改 AI 搜索标记。 */
  const toggleAiSearch = (aiSearch: boolean) => async (args: SourceArgs, exec: ToolExec) => {
    exec.signal?.throwIfAborted()
    const sourceId = needArg(args.sourceId, 'sourceId')
    await service.setAiSearch(sourceId, aiSearch)
    return { action: aiSearch ? ('ai-enable' as const) : ('ai-disable' as const), sourceId, aiSearch }
  }
  /** 书源管理：同样一 action 一行；enable/disable 共用 `toggleSource`，ai-enable/ai-disable 共用 `toggleAiSearch`。 */
  const sourceRows = {
    list: {
      doc: '列出全部源（只读）',
      needs: [],
      execute: () => {
        const sources: Array<{
          sourceId: string
          name: string
          baseUrl: string
          enabled: boolean
          aiSearch: boolean
          type: string
          status: SourceStatus
          statusDetail?: string
        }> = project(
          service.list().map((s) => ({
            sourceId: s.id,
            name: s.name,
            baseUrl: s.baseUrl,
            enabled: s.enabled,
            aiSearch: s.aiSearch,
            type: s.type,
            status: s.status,
            statusDetail: s.statusDetail,
          })),
        )
        return { action: 'list' as const, sources }
      },
      render: (v) => renderSourceList(v),
    },
    probe: {
      doc: '真实搜索验证可用性并给失败定位',
      needs: ['sourceId'],
      execute: async (args: SourceArgs, exec) => {
        const sourceId = needArg(args.sourceId, 'sourceId')
        // 探针是一串真实站点请求（命中 0 条还会换关键词重试）：取消要能中止在途 HTTP 请求，
        // 并且不再换下一个词（webView 导航没有取消面，见 source-request.ts 的 ReadFetchOptions）
        // outcome 里已带着门面写回源的 status（verdict→status 的唯一判定），本层只投影这个值。
        // `status: null` = 这一发不适用（源在探针在途被替换）：投影成缺席，不谎报一个新状态。
        const { result: r, status } = await service.probe(sourceId, {
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return project({
          action: 'probe',
          sourceId,
          status: status ?? undefined,
          ok: r.ok,
          itemCount: r.itemCount,
          probedAt: r.probedAt,
          firstTitle: r.firstTitle ?? undefined,
          error: r.error,
        })
      },
      render: (v) => renderSourceProbe(v),
    },
    enable: {
      doc: '启用单源',
      needs: ['sourceId'],
      execute: toggleSource(true),
      render: (v) => renderSourceToggle(v),
    },
    disable: {
      doc: '停用单源',
      needs: ['sourceId'],
      execute: toggleSource(false),
      render: (v) => renderSourceToggle(v),
    },
    'ai-enable': {
      doc: '加入 AI 搜索',
      needs: ['sourceId'],
      execute: toggleAiSearch(true),
      render: (v) => renderSourceAiToggle(v),
    },
    'ai-disable': {
      doc: '移出 AI 搜索',
      needs: ['sourceId'],
      execute: toggleAiSearch(false),
      render: (v) => renderSourceAiToggle(v),
    },
    remove: {
      doc: '删除单源',
      needs: ['sourceId'],
      execute: async (args: SourceArgs, exec) => {
        exec.signal?.throwIfAborted()
        const sourceId = needArg(args.sourceId, 'sourceId')
        // 删除路径的缺席是幂等成功：门面回 false 就是权威回执，本层只投影布尔——
        // 同一个「源不存在」不在工具面另造一句错（enable/disable 那个动词走的才是错误径）。
        const removed = await service.removeSource(sourceId)
        return { action: 'remove' as const, sourceId, removed }
      },
      render: (v) => renderSourceRemove(v),
    },
  } satisfies Record<SourceAction, ActionRow<SourceArgs, SourceOutput>>
  const sourceActionNames = Object.keys(sourceRows) as SourceAction[]

  const tool = defineTool({
    name: 'dshnovel_source',
    description: `书源管理。action 必填：${Object.entries(sourceRows)
      .map(([k, r]) => `${k}=${r.doc}`)
      .join('；')}。导入新源走 dshnovel_import_source。`,
    parameters: {
      action: { type: 'string', required: true, enum: sourceActionNames, description: '操作类型' },
      sourceId: { type: 'string', description: `源 id${needsDoc(sourceRows, 'sourceId')}` },
    },
    output: {
      schema: sourceOutputSchema,
      render: (args, v) => text(rowOf(sourceRows, args.action, 'dshnovel_source').render(v)),
    },
    execute: async (args, exec) => {
      const a = args
      const row = rowOf(sourceRows, a.action, 'dshnovel_source')
      requireArgs(a.action, a, row.needs)
      return await row.execute(a, exec)
    },
  })
  return { tool, checkAction: checkActionOf(sourceRows, tool.name) }
}
