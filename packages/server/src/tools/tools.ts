import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ReadingDomain } from '../services/reading/reading-domain.js'
import type { SearchDomain } from '../services/reading/search-domain.js'
import type { SourcesDomain } from '../services/reading/sources-domain.js'
import { mergePartitioned } from '@dsh-novel/shared/merge-by-book.js'
import { summarizeRound } from '@dsh-novel/shared/round-summary.js'
import { project } from './project.js'
import { renderImport, renderRead, renderSearch, text, renderToc, TOC_CHAPTERS_CAP, TOC_RENDER_CAP } from './render.js'
import { failedSources, truncationNotice } from './search-value.js'
import {
  shelfTool,
  sourceTool,
  type CheckAction,
  type ShelfToolService,
  type SourceToolService,
} from './action-tools.js'

export type { CheckAction, ToolExec } from './action-tools.js'
export type ToolReadingService = {
  sources: SourceToolService & Pick<SourcesDomain, 'importSource'>
  shelf: ShelfToolService
  reading: Pick<ReadingDomain, 'toc' | 'readChapter'>
  search: Pick<SearchDomain, 'searchForAi'>
}
/** defineTool 产物。 */
export type ToolDefinition = ReturnType<typeof defineTool>

/** action 必填项不在静态 schema 中；策略目标交给宿主策略层（`tools/pre-execute` / `tools.guard`）。 */
export type ToolPolicyTarget = { name: string; parameters: Record<string, unknown>; checkAction: CheckAction }
export type ToolPolicySink = (target: ToolPolicyTarget) => void

/** 逐 step 激活判据（宿主 `register(def, { when })` 的窄镜像）：false 时工具既不进声明也不可调用。
 *  档位语义不在这里——`on-demand` 的判据由 `tools/exposure.ts` 生成，本层只认形状。 */
export interface ToolActivationLike {
  readonly agent?: unknown
}
export type ToolWhen = (context: ToolActivationLike) => boolean

function searchTool(service: Pick<SearchDomain, 'searchForAi'>): ToolDefinition {
  return defineTool({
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
}

function readTool(service: Pick<ReadingDomain, 'readChapter'>): ToolDefinition {
  return defineTool({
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
      exec.signal.throwIfAborted()
      const { name, text } = await service.readChapter(args.sourceId, args.bookKey, args.chapterIndex, exec.signal)
      exec.signal.throwIfAborted()
      return {
        sourceId: args.sourceId,
        bookKey: args.bookKey,
        chapterIndex: args.chapterIndex,
        chapterName: name,
        text,
      }
    },
  })
}

function tocTool(service: Pick<ReadingDomain, 'toc'>): ToolDefinition {
  return defineTool({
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
      // `waitForToc` 已实现按等待者引用计数的取消：signal 可直传，单方取消不误伤同书共享的其它等待者。
      exec.signal.throwIfAborted()
      const toc = await service.toc(args.sourceId, args.bookKey, {
        ...(args.refresh === true ? { refresh: true } : {}),
        signal: exec.signal,
      })
      exec.signal.throwIfAborted()
      const chapters = toc.slice(0, TOC_CHAPTERS_CAP).map((c, i) => ({ chapterIndex: i, name: c.name, url: c.url }))
      return project({ sourceId: args.sourceId, bookKey: args.bookKey, total: toc.length, chapters })
    },
  })
}

function importTool(service: Pick<SourcesDomain, 'importSource'>): ToolDefinition {
  return defineTool({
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
      exec.signal.throwIfAborted()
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
}

/** 六个工具的顺序与策略在此组装。动作校验随书架和书源工具一起生成，避免再按名字分派。 */
export function buildTools(service: ToolReadingService, policy?: ToolPolicySink): ToolDefinition[] {
  const definitions: Array<{ tool: ToolDefinition; checkAction?: CheckAction }> = [
    { tool: searchTool(service.search) },
    { tool: readTool(service.reading) },
    { tool: tocTool(service.reading) },
    shelfTool(service.shelf),
    sourceTool(service.sources),
    { tool: importTool(service.sources) },
  ]
  return definitions.map(({ tool, checkAction }) => {
    if (policy === undefined) return tool
    const parameters = { ...tool.parameters, additionalProperties: false }
    policy({ name: tool.name, parameters, checkAction: checkAction ?? (() => {}) })
    return { ...tool, parameters }
  })
}
