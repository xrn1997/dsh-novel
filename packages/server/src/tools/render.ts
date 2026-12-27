import { chapterTitleOrFallback } from '@dsh-novel/shared/chapter-text.js'
import type { SourceStatus } from '@dsh-novel/shared/wire.js'
import type { ShelfItem } from './shelf-item.js'
import { UNTRUSTED_URL_MAX, renderUntrusted, sanitizeUntrusted } from './untrusted.js'

/**
 * 工具面的纯文本投影：规范值 → 模型读到的那段文案。单独立家是因为 render 是工具的 interface；
 * 纯函数可直接喂规范值，六个工具定义只负责把 `text()` 包上。缺块即炸，缺键投影归 `tools/project.ts`。
 *
 * 每个 render 都把源可控字段过 `sanitizeUntrusted`，整段输出再经 `renderUntrusted` 围栏——
 * 外部文本是数据不是指令（唯一入口 `tools/untrusted.ts`）。
 */

export const text = (s: string): Array<{ type: 'text'; text: string }> => [{ type: 'text', text: s }]

/** 字段级清洗与整段围栏分开，避免源内容伪造输出边界。 */
const f = sanitizeUntrusted
/** URL 字段用更宽的上限：模型必须能原样回传书地址给 toc/read。 */
const u = (text: string): string => sanitizeUntrusted(text, UNTRUSTED_URL_MAX)

export interface SearchRenderValue {
  books: Array<{
    title: string
    author?: string
    sourceCount: number
    sources: Array<{ sourceName: string; url?: string }>
  }>
  failed: Array<{ sourceName: string; code: string }>
  searched: number
  eligible: number
  answered: number
  filtered: number
  truncated?: string
}

/** 摘要行恒在；缺作者整键缺席；截断按行数判。`eligible` 单独一行：0 与「搜了但没找到」必须一眼分得开。 */
export function renderSearch(v: SearchRenderValue): string {
  const lines = v.books.map(
    (b) =>
      `《${f(b.title)}》${b.author === undefined ? '' : ` / ${f(b.author)}`} · ${b.sourceCount} 家源：${b.sources
        .slice(0, 3)
        .map((s) => `${f(s.sourceName)}(${u(s.url ?? '无地址')})`)
        .join('；')}${b.sources.length > 3 ? '…' : ''}`,
  )
  const fails = v.failed.map((x) => `${f(x.sourceName)}：${x.code}`).join('；')
  return renderUntrusted(
    `${v.books.length} 本（跑了 ${v.searched} 家、答话 ${v.answered} 家、滤去 ${v.filtered} 条不相关）：${lines.length === 0 ? '' : `\n${lines.join('\n')}`}` +
      `\nAI 搜索候选 ${v.eligible} 家（本轮跑了 ${v.searched} 家）` +
      (v.eligible === 0
        ? '\n本轮没有候选源：还没标记 AI 搜索源，或 sourceIds 收窄到空。前者请到「书源管理」勾选「AI」列；后者检查传入的 id。'
        : '') +
      (v.failed.length === 0 ? '' : `\n${v.failed.length} 家未答话：${fails}`) +
      (v.truncated === undefined ? '' : `\n${v.truncated}`),
  )
}

export interface ReadRenderValue {
  bookKey: string
  chapterIndex: number
  chapterName: string
  text: string
}

/** 正文：只印前 2000 字，规范值含全文。章号用工具面的 0 基索引（与 `renderToc` 和入参一致），
 *  后面的名字才是展示名——空名回退的「第 N 章」是 1 基显示名，不当索引读。 */
export function renderRead(v: ReadRenderValue): string {
  const name = chapterTitleOrFallback(v.chapterName, v.chapterIndex)
  const text = f(v.text, 2000)
  return renderUntrusted(
    `《${u(v.bookKey)}》[${v.chapterIndex}] ${f(name)} 共 ${v.text.length} 字：\n${text}${v.text.length > 2000 ? '…（截断，规范值含全文）' : ''}`,
  )
}

export interface TocRenderValue {
  bookKey: string
  total: number
  chapters: Array<{ chapterIndex: number; name: string }>
}

/** 目录规范值的章数上限：千章目录的 JSON 可达数百 KB，整份喂进上下文会挤掉正文。
 *  超限后 `total` 仍是全书章数、`chapterIndex` 仍可读任意章；render 如实报只含前 N 章。 */
export const TOC_CHAPTERS_CAP = 1000

/** 工具面只印这么多章：与规范值上限 `TOC_CHAPTERS_CAP` 是两个事实——文案与 `renderToc` 的 slice 同源于这一枚。 */
export const TOC_RENDER_CAP = 10

/** 目录：只印前 `TOC_RENDER_CAP` 章；规范值超上限时说明只含前 N 章。 */
export function renderToc(v: TocRenderValue): string {
  const shown = v.chapters
    .slice(0, TOC_RENDER_CAP)
    .map((c) => `[${c.chapterIndex}] ${f(chapterTitleOrFallback(c.name, c.chapterIndex))}`)
    .join('\n')
  const omitted =
    v.total > v.chapters.length
      ? `\n…（截断，规范值只含前 ${v.chapters.length} 章，全书共 ${v.total} 章）`
      : v.total > TOC_RENDER_CAP
        ? '\n…（截断，规范值含全部）'
        : ''
  return renderUntrusted(`《${u(v.bookKey)}》共 ${v.total} 章：\n${shown}${omitted}`)
}

export interface ShelfListRenderValue {
  books?: ShelfItem[]
}
export interface ShelfBookRenderValue {
  book?: ShelfItem
}
export interface ShelfRemoveRenderValue {
  removed?: boolean
}
export type ShelfBookAction = 'add' | 'save_progress'

/** 书架列表：空架是一句结论，不是零行。 */
export function renderShelfList(v: ShelfListRenderValue): string {
  const books = v.books
  if (books === undefined) throw new Error('dshnovel_shelf list 回执缺少 books')
  if (books.length === 0) return renderUntrusted('书架是空的。')
  return renderUntrusted(
    books
      .map((b) => {
        const p = b.progress
        return `《${f(b.title)}》${b.author === undefined ? '' : ` / ${f(b.author)}`} 读到第 ${p.chapterIndex} 章（${Math.round(p.offsetRatio * 100)}%）`
      })
      .join('\n'),
  )
}

/** 单本回执：add / save_progress 两个动作共用。 */
export function renderShelfBook(action: ShelfBookAction, v: ShelfBookRenderValue): string {
  const b = v.book
  if (b === undefined) throw new Error(`dshnovel_shelf ${action} 回执缺少 book`)
  return renderUntrusted(
    action === 'add' ? `已加书：《${f(b.title)}》` : `已存进度：《${f(b.title)}》读到第 ${b.progress.chapterIndex} 章`,
  )
}

export function renderShelfRemove(v: ShelfRemoveRenderValue): string {
  if (typeof v.removed !== 'boolean') throw new Error('dshnovel_shelf remove 回执缺少 removed')
  return renderUntrusted(`已移出书架（removed=${String(v.removed)}）`)
}

export interface SourceRenderItem {
  sourceId: string
  name: string
  baseUrl: string
  enabled: boolean
  aiSearch: boolean
  type: string
  status: SourceStatus
  statusDetail?: string
}

export interface SourceListRenderValue {
  sources?: SourceRenderItem[]
}
export interface SourceProbeRenderValue {
  /** 落定后的源状态（五态）：`ok=false` 但 `verified` = 沿用上次可用结论，不许说成「源不可用」 */
  status?: SourceStatus
  ok?: boolean
  itemCount?: number
  firstTitle?: string
  error?: { code: string; message: string }
}
export interface SourceToggleRenderValue {
  enabled?: boolean
  sourceId?: string
}
export interface SourceAiToggleRenderValue {
  aiSearch?: boolean
  sourceId?: string
}
export interface SourceRemoveRenderValue {
  sourceId?: string
  removed?: boolean
}

export function renderSourceList(v: SourceListRenderValue): string {
  const sources = v.sources
  if (sources === undefined) throw new Error('dshnovel_source list 回执缺少 sources')
  const on = sources.filter((s) => s.enabled).length
  const ai = sources.filter((s) => s.aiSearch).length
  return renderUntrusted(
    `共 ${sources.length} 个源（启用 ${on}，AI 搜索 ${ai}）：${sources
      .slice(0, 10)
      .map((s) => `${f(s.name)}（${s.status}${s.enabled ? '' : '，已停用'}${s.aiSearch ? '' : '，非 AI 搜索'}）`)
      .join('；')}${sources.length > 10 ? '…（截断，规范值含全部）' : ''}`,
  )
}

export function renderSourceProbe(v: SourceProbeRenderValue): string {
  if (typeof v.ok !== 'boolean') throw new Error('dshnovel_source probe 回执缺少 ok')
  if (v.ok) {
    if (v.itemCount === undefined) throw new Error('dshnovel_source probe 成功回执缺少 itemCount')
    return renderUntrusted(`源可用：命中 ${v.itemCount} 条，首条「${f(v.firstTitle ?? '')}」`)
  }
  if (v.error === undefined) throw new Error('dshnovel_source probe 失败回执缺少 error')
  const why = `${v.error.code} ${f(v.error.message, 1000)}`
  // 文案随**落定状态**走：网络类失败可能保留 verified（沿用上次结论）或落 review（待复核），都不是 broken。
  if (v.status === 'verified') return renderUntrusted(`源仍可用（沿用上次可用结论）：${why}`)
  if (v.status === 'review' || v.status === 'probing') return renderUntrusted(`源待复核：${why}`)
  return renderUntrusted(`源不可用：${why}`)
}

export function renderSourceToggle(v: SourceToggleRenderValue): string {
  if (typeof v.enabled !== 'boolean' || v.sourceId === undefined) {
    throw new Error('dshnovel_source enable/disable 回执缺少 enabled/sourceId')
  }
  return renderUntrusted(`已${v.enabled ? '启用' : '停用'}源 ${f(v.sourceId)}`)
}

export function renderSourceAiToggle(v: SourceAiToggleRenderValue): string {
  if (typeof v.aiSearch !== 'boolean' || v.sourceId === undefined) {
    throw new Error('dshnovel_source ai-enable/ai-disable 回执缺少 aiSearch/sourceId')
  }
  return renderUntrusted(`已把源 ${f(v.sourceId)} ${v.aiSearch ? '加入' : '移出'} AI 搜索`)
}

export function renderSourceRemove(v: SourceRemoveRenderValue): string {
  if (v.sourceId === undefined || typeof v.removed !== 'boolean') {
    throw new Error('dshnovel_source remove 回执缺少 sourceId/removed')
  }
  // 删除是幂等的：源本来就不在时 `removed` 为 false，措辞得说清「没删到东西」而不是「已删除」。
  return renderUntrusted(
    v.removed ? `已删除源 ${f(v.sourceId)}（removed=true）` : `源 ${f(v.sourceId)} 不在清单里（removed=false）`,
  )
}

export interface ImportOutcomeRender {
  name: string
  ok: boolean
  dupSkipped?: boolean
  missing?: Array<{ field: string; message: string }>
}

export interface ImportRenderValue {
  outcomes?: ImportOutcomeRender[]
}

/** 导入逐条回执：失败点名缺什么、去重命中说明保留已有、成功标注未验证。 */
export function renderImport(v: ImportRenderValue): string {
  const outcomes = v.outcomes
  if (outcomes === undefined) throw new Error('dshnovel_import_source 回执缺少 outcomes')
  return renderUntrusted(
    outcomes
      .map((o) => {
        if (!o.ok) return `✗ ${f(o.name)}：缺 ${(o.missing ?? []).map((m) => m.field).join('、')}`
        if (o.dupSkipped === true) return `↷ ${f(o.name)}：同址已有可用源，按址去重保留已有（未新增）`
        return `✓ ${f(o.name)}（已导入，未验证——用 dshnovel_source probe 验证）`
      })
      .join('\n'),
  )
}
