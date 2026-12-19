import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import type { ReadingService } from '../services/reading/reading.js'
import { SOURCE_STATUSES } from '@dsh-novel/shared/wire.js'
import type { SourceStatus } from '@dsh-novel/shared/wire.js'
import { mergePartitioned } from '@dsh-novel/shared/merge-by-book.js'
import { summarizeRound } from '@dsh-novel/shared/round-summary.js'
import { project } from './project.js'
import {
  renderImport,
  renderRead,
  renderSearch,
  renderShelfBook,
  renderShelfList,
  renderShelfRemove,
  renderSourceAiToggle,
  renderSourceList,
  renderSourceProbe,
  renderSourceRemove,
  renderSourceToggle,
  renderToc,
  TOC_CHAPTERS_CAP,
  TOC_RENDER_CAP,
} from './render.js'
import { pickShelfItem, SHELF_ITEM_FIELDS } from './shelf-item.js'
import type { ShelfItem } from './shelf-item.js'
import { failedSources, truncationNotice } from './search-value.js'

/** defineTool 产物；registerTools 的 ctxLike 镜像 Cordis ToolRuntime。 */
export type ToolDefinition = ReturnType<typeof defineTool>

/** action 必填项不在静态 schema 中；策略目标交给宿主策略层（`tools/pre-execute` / `tools.guard`）。 */
export type CheckAction = (args: Record<string, unknown>) => void
export type ToolPolicyTarget = { name: string; parameters: Record<string, unknown>; checkAction: CheckAction }
export type ToolPolicySink = (target: ToolPolicyTarget) => void

/** 逐 step 激活判据（宿主 `register(def, { when })` 的窄镜像）：false 时工具既不进声明也不可调用。
 *  档位语义不在这里——`on-demand` 的判据由 `tools/exposure.ts` 生成，本层只认形状。 */
export interface ToolActivationLike {
  readonly agent?: unknown
}
export type ToolWhen = (context: ToolActivationLike) => boolean

export interface ToolsCtxLike {
  tools: { register(t: ToolDefinition, options?: { when?: ToolWhen }): () => void }
}

/** action 行是唯一清单：schema 的 enum 由行派生，按行声明的 `needs` 拦缺参；静默兜底会写出读不了的书（宁炸不猜）。 */
const requireArgs = (action: string, present: object, needs: readonly string[]): void => {
  const values = present as Record<string, unknown>
  const missing = needs.filter((k) => values[k] === undefined || values[k] === null)
  if (missing.length > 0) throw new ToolArgsError([`dshnovel_${action} 缺少参数：${missing.join('、')}`])
}

const checkActionOf =
  (rows: Record<string, { needs: readonly string[] }> | undefined, toolName: string): CheckAction =>
  (args) => {
    if (rows === undefined) return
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

/** 工具体拿到的执行上下文（只声明本仓用到的成员）：宿主为**每次**调用都交来 `signal`，
 *  用户中止这一轮时它进入 aborted。这里按可选声明只是让离线夹具与最小 exec 面不必造假；
 *  生产路径上它恒在。契约要求**每个工具体都观察它**——不观察的代价是「点了停止，插件还在
 *  挨家打站点」。 */
export interface ToolExec {
  signal?: AbortSignal
}

/** 取消位检查：已取消就抛 `signal.reason`（宿主认这个理由判 ABORTED），不把半轮结果当成功返回。 */
const checkAbort = (exec?: ToolExec): void => {
  exec?.signal?.throwIfAborted()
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

/**
 * agent 六工具：与 HTTP 面共用 ReadingService，返回值一律规范 JSON；render 只做文本投影，规范值全文保留。
 * 名字锁 `dshnovel_` 前缀（tests/server/tools/tools.test.ts 断言名字集合）——宿主重名直接抛，前缀是与生态的硬边界。
 * 形状取「工具少 + action 枚举」：action 的合法取值、描述与缺参清单从 action 行派生，渲染纯函数住 `tools/render.ts`。
 */
export function buildTools(service: ReadingService, policy?: ToolPolicySink): ToolDefinition[] {
  const text = (s: string): Array<{ type: 'text'; text: string }> => [{ type: 'text', text: s }]

  const searchBooks = defineTool({
    name: 'dshnovel_search',
    description:
      '只搜用户标记为「AI 搜索」的已启用文本书源（标记在书源管理里；停用的源不参与），按书名+作者分组：同一本书在多家源上的行收进 `sources[]`，逐行带 `sourceId` 与详情页 `url`（即其他工具的 bookKey；调 read/toc 时连同该行 `sourceId` 带上）。' +
      '`filtered` 是被判不相关而移出的行数；`eligible` 是本轮候选源数——为 0 说明没有候选源（还没标记 AI 搜索源，或 `sourceIds` 收窄到空），提示去勾选或换一组 id，不要说「没找到」；`failed` 逐家点名未答话的源。' +
      '`books` 为空时先看 `searched`/`answered`/`filtered`：「没人答话」与「答话了但都不相关」是两件事，照实说。',
    parameters: {
      keyword: { type: 'string', required: true, description: '书名/作者关键词' },
      sourceIds: {
        type: 'array',
        items: { type: 'string' },
        description: '限定源 id 列表（只在 AI 搜索源里收窄；缺省搜全部；空数组＝一家都不搜，不是「不限定」）',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          books: {
            type: 'array',
            required: true,
            description: '按书归并后的作品视图（相关性档 → 家数 → 到达序）',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true, description: '书名（首个到达源的原样）' },
                author: { type: 'string', description: '作者（源没给值时整键缺席）' },
                relevance: {
                  type: 'string',
                  required: true,
                  description: '相关性档：exact|contains（本工具只返回这两档）',
                },
                sourceCount: {
                  type: 'integer',
                  required: true,
                  description: '答话去重后的源家数（一家给两行仍算一家）',
                },
                sources: {
                  type: 'array',
                  required: true,
                  description: '这本书在各家源上的行（行≠家：一家的两种写法都留在册，不改写）',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      sourceId: {
                        type: 'string',
                        required: true,
                        description: '源 id（拿本行 bookKey 调其他工具时要一起带上）',
                      },
                      sourceName: { type: 'string', required: true, description: '源名' },
                      title: { type: 'string', required: true, description: '这一家把它叫作什么' },
                      author: { type: 'string', description: '这一家写的作者' },
                      url: { type: 'string', description: '详情页 URL（bookKey）' },
                    },
                  },
                },
              },
            },
          },
          failed: {
            type: 'array',
            required: true,
            description: '本轮未答话的源逐家点名——按书视图会把「哪家没回」抹掉，工具面没有页尾折叠，排查轴只能靠这一列',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sourceId: { type: 'string', required: true, description: '源 id' },
                sourceName: { type: 'string', required: true, description: '源名' },
                code: { type: 'string', required: true, description: '失败码' },
                message: { type: 'string', required: true, description: '失败原因（含段级定位时在此）' },
              },
            },
          },
          searched: { type: 'integer', required: true, description: '本轮实际跑了的源数' },
          eligible: {
            type: 'integer',
            required: true,
            description: '本轮 AI 搜索候选源数（已启用 + 文本 + 已标记 AI；给 sourceIds 时为收窄后的数）',
          },
          answered: { type: 'integer', required: true, description: '干净答话（无 error）的源数' },
          filtered: { type: 'integer', required: true, description: '因被判不相关而移出默认返回的行数' },
          truncated: { type: 'string', description: '本轮本数超过返回上限时的如实说明（缺席=没截断）' },
        },
      },
      render: (_args, v) => text(renderSearch(v)),
    },
    execute: async (args: { keyword: string; sourceIds?: string[] }, exec) => {
      const { eligible, groups: round } = await service.searchForAi(args.keyword, {
        ...(args.sourceIds === undefined ? {} : { sourceIds: args.sourceIds }),
        // 取消贯通到抓取层（webView 导航没有取消面）；停止语义归聚合搜索的 SearchRunner.run（ADR-0122）。
        signal: exec.signal,
      })
      // 与界面同一份轮级汇总与归并（`shared/round-summary.ts` 单点分区、`shared/merge-by-book.ts`
      // 单点归并）：模型看到的「一本书在几家源上」与覆盖面读数必须与用户点出来的那一份同源——
      // 两处各算一份迟早一边说三家一边说两家。
      const { counts, parts } = summarizeRound(args.keyword, round)
      const { books, total } = mergePartitioned(parts)
      // searched/answered/filtered：界面上「相关 0 · 共 20」有页尾折叠承接，工具面没有折叠——三个读数
      // 让「没人答话」与「答话了但全不相关」是两个可区分的事实，空 books 不再冒充「没找到」
      //（空结果冒充对世界的判断是本仓定的最高罪）。分档读数由 `summarizeRound` 汇总
      //（`shared/relevance.ts` 单点判据），不在这里复述 containment。
      // searchOne 的失败组恒带空 hits，所以归并与计数里把它们排除在外是口径防御而非活路——
      // 失败源唯一的活出口是 `failed` 列（「失败源贡献行」不可观测）。
      const filtered = counts.suspect
      // 缺键纪律归 project()（tools/project.ts 单点）：null/undefined 字段整键省略——
      // harness 的 lossless-JSON 校验对 undefined 属性值一票否决；truncated 缺席即没截断。
      const out: {
        books: Array<{
          title: string
          author?: string
          relevance: 'exact' | 'contains'
          sourceCount: number
          sources: Array<{ sourceId: string; sourceName: string; title: string; author?: string; url?: string }>
        }>
        failed: Array<{ sourceId: string; sourceName: string; code: string; message: string }>
        searched: number
        eligible: number
        answered: number
        filtered: number
        truncated?: string
      } = project({
        books: books.map((b) => ({
          title: b.title,
          author: b.author,
          relevance: b.relevance,
          sourceCount: b.sourceCount,
          sources: b.sources.map((s) => ({
            sourceId: s.sourceId,
            sourceName: s.sourceName,
            title: s.title,
            author: s.author,
            url: s.url,
          })),
        })),
        failed: failedSources(round),
        searched: counts.searched,
        eligible,
        answered: counts.answered,
        filtered,
        truncated: truncationNotice(total, books.length),
      })
      return out
    },
  })

  const readChapter = defineTool({
    name: 'dshnovel_read',
    description:
      '取某本书第 N 章（0 起）的正文纯文本。chapterIndex 从 dshnovel_toc 查；bookKey 用 dshnovel_search 返回的 url，连同该行 sourceId。正文可能很长（数千字），只在需要全文时读。图文书只给文字：插图落成 [图片：替代文字] 占位（无替代文字则 [图片]）。',
    parameters: {
      sourceId: { type: 'string', required: true, description: '源 id（来自搜索结果/源列表）' },
      bookKey: { type: 'string', required: true, description: '书籍详情页 URL' },
      chapterIndex: { type: 'integer', required: true, description: '章序（0 起，从 dshnovel_toc 查）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sourceId: { type: 'string', required: true, description: '源 id' },
          bookKey: { type: 'string', required: true, description: '书籍键' },
          chapterIndex: { type: 'integer', required: true, description: '章序' },
          chapterName: { type: 'string', required: true, description: '章名（来自目录）' },
          text: { type: 'string', required: true, description: '正文纯文本' },
        },
      },
      render: (_args, v) => text(renderRead(v)),
    },
    execute: async (args: { sourceId: string; bookKey: string; chapterIndex: number }, exec) => {
      // 目录 + 正文 + 章名的编排归服务层（`ReadingService.readChapter`）；越界也由那条缝按既有错误语义上抛。
      // 取消只查在请求前后：正文读取的 in-flight 同书共享，不因一个调用方取消而掐掉另一个读者。
      checkAbort(exec)
      const { name, text } = await service.readChapter(args.sourceId, args.bookKey, args.chapterIndex)
      checkAbort(exec)
      return {
        sourceId: args.sourceId,
        bookKey: args.bookKey,
        chapterIndex: args.chapterIndex,
        chapterName: name,
        text,
      }
    },
  })

  const tocTool = defineTool({
    name: 'dshnovel_toc',
    description: `取目录：逐章返回章名、0 起 chapterIndex（read 靠它定位）与章 URL。sourceId/bookKey 来自 dshnovel_search。目录可能上千章：render 只显示前 ${TOC_RENDER_CAP} 章，规范值最多 ${TOC_CHAPTERS_CAP} 章（total 仍是全书章数，chapterIndex 可直接读任意章）。`,
    parameters: {
      sourceId: { type: 'string', required: true, description: '源 id' },
      bookKey: { type: 'string', required: true, description: '书籍详情页 URL' },
      refresh: { type: 'boolean', description: 'true=跳过目录缓存强制重拉（默认用缓存）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sourceId: { type: 'string', required: true, description: '源 id' },
          bookKey: { type: 'string', required: true, description: '书籍键' },
          total: { type: 'integer', required: true, description: '总章数' },
          chapters: {
            type: 'array',
            required: true,
            description: '目录（按阅读顺序）',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                chapterIndex: { type: 'integer', required: true, description: '0 起章序（喂给 dshnovel_read）' },
                name: { type: 'string', required: true, description: '章名' },
                url: { type: 'string', required: true, description: '章节 URL' },
              },
            },
          },
        },
      },
      render: (_args, v) => text(renderToc(v)),
    },
    execute: async (args: { sourceId: string; bookKey: string; refresh?: boolean }, exec) => {
      // 目录读取有同书共享的 in-flight memo：取消只查前后，不把 signal 塞进共享 promise。
      checkAbort(exec)
      const toc = await service.getToc(
        args.sourceId,
        args.bookKey,
        args.refresh === true ? { refresh: true } : undefined,
      )
      checkAbort(exec)
      const chapters = toc.slice(0, TOC_CHAPTERS_CAP).map((c, i) => ({ chapterIndex: i, name: c.name, url: c.url }))
      return project({ sourceId: args.sourceId, bookKey: args.bookKey, total: toc.length, chapters })
    },
  })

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
        const books: ShelfItem[] = project(service.shelfList().map(pickShelfItem))
        return { action: 'list' as const, books }
      },
      render: (v) => renderShelfList(v),
    },
    add: {
      doc: '加书',
      needs: ['bookKey', 'title', 'sourceId'],
      execute: (args: ShelfArgs, exec) => {
        // 取消后不许落写：书架的写是持久化的，把「用户已经不要的那一步」写进去比报错更坏
        checkAbort(exec)
        // 投影改变类型（可空→缺席），出参类型由调用方断言——tools/project.ts 口径
        const book: ShelfItem = project(
          pickShelfItem(
            service.shelfAdd(needArg(args.bookKey, 'bookKey'), {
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
        checkAbort(exec)
        // 缺席在本动词是错误：门面抛 `BookNotOnShelfError`，本层原样上抛，不另造工具面文案。
        const book: ShelfItem = project(
          pickShelfItem(
            service.shelfSaveProgress(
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
        checkAbort(exec)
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
    checkAbort(exec)
    const sourceId = needArg(args.sourceId, 'sourceId')
    await service.setEnabled(sourceId, enabled)
    return { action: enabled ? ('enable' as const) : ('disable' as const), sourceId, enabled }
  }
  /** ai-enable/ai-disable 的共用执行体：与启停同一存在性语义，只改 AI 搜索标记。 */
  const toggleAiSearch = (aiSearch: boolean) => async (args: SourceArgs, exec: ToolExec) => {
    checkAbort(exec)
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
          service.listPublicSources().map((s) => ({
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
        checkAbort(exec)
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

  const sourceTool = defineTool({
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

  const addSource = defineTool({
    name: 'dshnovel_import_source',
    description:
      '导入 legado 书源 JSON 文本（对象或数组）。只做规范化+落盘、不探针：新源为「未验证」，要结论用 dshnovel_source 的 probe。同址已有可用源时去重保留已有（dupSkipped=true）；ok 反映规则可用性，missing 列出缺什么。',
    parameters: {
      sourceJson: { type: 'string', required: true, description: 'legado 书源 JSON 文本' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcomes: {
            type: 'array',
            required: true,
            description: '逐条导入结果',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sourceId: { type: 'string', description: '成功导入的源 id（去重命中时=已有可用源 id）' },
                name: { type: 'string', required: true, description: '源名' },
                ok: { type: 'boolean', required: true, description: '规范化是否通过' },
                dupSkipped: { type: 'boolean', description: '按址去重命中：同址已有可用源，保留已有未新增' },
                missing: {
                  type: 'array',
                  description: '缺的必填字段',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      field: { type: 'string', required: true, description: '字段名' },
                      message: { type: 'string', required: true, description: '缺失说明' },
                    },
                  },
                },
                warnings: {
                  type: 'array',
                  description: '警告（header 解析等）',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      field: { type: 'string', required: true, description: '字段名' },
                      message: { type: 'string', required: true, description: '警告说明' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, v) => text(renderImport(v)),
    },
    execute: async (args: { sourceJson: string }, exec) => {
      checkAbort(exec)
      let parsed: unknown
      try {
        parsed = JSON.parse(args.sourceJson)
      } catch (e) {
        return {
          outcomes: [
            {
              name: '(未解析)',
              ok: false,
              missing: [{ field: 'sourceJson', message: `JSON 解析失败: ${(e as Error).message}` }],
              warnings: [],
            },
          ],
        }
      }
      const outcomes: Array<{
        name: string
        ok: boolean
        sourceId?: string
        dupSkipped?: boolean
        missing: Array<{ field: string; message: string }>
        warnings: Array<{ field: string; message: string }>
      }> = project(
        (await service.importSource(parsed)).map((o) => ({
          name: o.name,
          ok: o.ok,
          sourceId: o.sourceId ?? undefined,
          dupSkipped: o.dupSkipped === true ? true : undefined,
          missing: o.missing.map((m) => ({ field: m.field, message: m.message })),
          warnings: o.warnings.map((w) => ({ field: w.field, message: w.message })),
        })),
      )
      return { outcomes }
    },
  })

  const definitions = [searchBooks, readChapter, tocTool, shelf, sourceTool, addSource]
  if (policy === undefined) return definitions
  const hardened = definitions.map((tool) => ({
    ...tool,
    parameters: { ...tool.parameters, additionalProperties: false },
  }))
  for (const tool of hardened) {
    const rows = tool.name === 'dshnovel_shelf' ? shelfRows : tool.name === 'dshnovel_source' ? sourceRows : undefined
    policy({ name: tool.name, parameters: tool.parameters, checkAction: checkActionOf(rows, tool.name) })
  }
  return hardened
}

/** 按定义表注册并返回聚合 disposer：新旧两条投递路径共用的注册形状。
 *  暴露判据由调用方交（`ADR-0144`），档位语义在 `tools/exposure.ts`；不交 `when` 就常驻。
 *  三档都不在注册期取舍——`off` 在逐 step 路径由判据恒 false 表达，新宿主用空可见集（`tools/agent-surface.ts`）。 */
export function registerToolDefinitions(
  ctxLike: ToolsCtxLike,
  definitions: readonly ToolDefinition[],
  when?: ToolWhen,
): () => void {
  const gate = when === undefined ? undefined : { when }
  const disposers = definitions.map((t) =>
    gate === undefined ? ctxLike.tools.register(t) : ctxLike.tools.register(t, gate),
  )
  return () => {
    for (const d of disposers) d()
  }
}

/** 注册六工具并返回聚合 disposer（buildTools + registerToolDefinitions 的直装入口）。 */
export function registerTools(ctxLike: ToolsCtxLike, service: ReadingService, when?: ToolWhen): () => void {
  return registerToolDefinitions(ctxLike, buildTools(service), when)
}
