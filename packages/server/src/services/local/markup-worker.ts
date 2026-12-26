import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { load } from 'cheerio'
import type { AnyNode } from 'domhandler'
import iconv from 'iconv-lite'
import { marked } from 'marked'
import { isScalar, isSeq, parseDocument } from 'yaml'
import { isTextNode } from '@dsh-novel/epub/xml.js'
import { parseDocx } from '@dsh-novel/server/services/local/docx.js'
import {
  assertReadableDecodedText,
  decodeLocalText,
  splitChapters,
} from '@dsh-novel/server/services/local/text-import.js'
import type { LocalImportWarning } from '@dsh-novel/shared/wire.js'
import type { DocumentSpan } from './local-meta.js'
import type { MarkupJob, MarkupReply } from './documents.js'

/** 结构化文档只交给阅读器纯文字，目录来自作者的标题。无标题时沿用 TXT 分章。
 *  解析和写正文都在一次性线程，按包导出引用运行时依赖，便于同一入口直接跑 TS 源码与 JS 产物。 */
class DocumentText {
  title: string | null = null
  author: string | null = null
  encoding: string | null = null
  private readonly sections: { name: string; text: string }[] = []
  private readonly losses = new Map<string, { message: string; count: number }>()
  private name = ''
  private lines: string[] = []

  /** 只消去扉页上明确标为书名或作者、又与书目完全相同的段落。 */
  isTitlePageField(style: string, value: string): boolean {
    if (this.name || this.lines.length || this.sections.length) return false
    const field = style.toLowerCase()
    return (field === 'title' && value.trim() === this.title) || (field === 'author' && value.trim() === this.author)
  }

  heading(name: string): void {
    let label = name.trim()
    if (!label) return
    if (!this.lines.length && this.name) {
      // 封面标题或卷名后直接跟章名，保留两级标题，不产生空章。
      if ((!this.title || this.title === this.name) && !this.sections.length) this.title = this.name
      else label = `${this.name} · ${label}`
    }
    this.endSection()
    this.name = label.slice(0, 512)
    if (label.length > 512) this.lines.push(label)
  }

  line(value: string): void {
    const text = value.trim()
    if (text) this.lines.push(text)
  }

  loss(code: string, message: string): void {
    const existing = this.losses.get(code)
    if (existing) existing.count++
    else this.losses.set(code, { message, count: 1 })
  }

  private endSection(): void {
    if (this.lines.length) this.sections.push({ name: this.name || '正文', text: this.lines.join('\n') })
    this.lines = []
  }

  finish(job: MarkupJob): MarkupReply {
    if (!this.name) {
      const text = this.lines.join('\n')
      for (const span of splitChapters(text, 512)) {
        this.sections.push({ name: span.name, text: text.slice(span.start, span.end).trim() })
      }
      // 只有标题样式的短句仍是正文，不能被自动分章全部吞掉。
      if (text && this.sections.every((section) => !section.text))
        this.sections.splice(0, this.sections.length, { name: '正文', text })
    } else {
      if (!this.lines.length) this.lines.push(this.name)
      this.endSection()
    }
    if (!this.sections.some((s) => s.text)) throw new Error('文档没有可读正文')
    if (this.sections.length > job.maxChapters) throw new Error(`文档超过 ${job.maxChapters} 章上限`)
    let offset = 0
    const chapters: DocumentSpan[] = []
    const fd = openSync(job.output, 'wx')
    try {
      for (const { name, text } of this.sections) {
        const end = offset + Buffer.byteLength(text)
        if (end > job.maxBytes) throw new Error('文档正文超过导入预算')
        writeFileSync(fd, text)
        chapters.push({ name, start: offset, end })
        offset = end
      }
    } finally {
      closeSync(fd)
    }
    const warnings: LocalImportWarning[] = Array.from(this.losses, ([code, { message, count }]) => ({
      code,
      message: count > 1 ? `${message}（${count} 处）` : message,
      resource: null,
    }))
    return { encoding: this.encoding, data: { title: this.title, author: this.author, chapters, warnings } }
  }
}

const BLOCKS = new Set([
  'p',
  'div',
  'article',
  'section',
  'main',
  'blockquote',
  'header',
  'footer',
  'aside',
  'pre',
  'ul',
  'ol',
  'li',
  'table',
  'tr',
  'dl',
  'dt',
  'dd',
  'figure',
  'figcaption',
  'hr',
])
const OMIT = new Set([
  'head',
  'script',
  'style',
  'template',
  'noscript',
  'iframe',
  'frame',
  'object',
  'embed',
  'canvas',
  'svg',
  'audio',
  'video',
  'form',
  'button',
  'select',
  'textarea',
  'input',
])

/** 只看开头有明确书目字段的 YAML。普通分隔线、损坏或无法识别的块按原文处理。
 *  只取标量和作者列表，任何别名都不展开。 */
function markdownBody(text: string, result: DocumentText): string {
  if (!text.startsWith('---')) return text
  const head = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*\r?\n/.exec(text.slice(0, 64 * 1024))
  if (!head?.[1]) return text
  const meta = parseDocument(head[1], { schema: 'failsafe', resolveKnownTags: false, prettyErrors: false })
  if (meta.errors.length || meta.warnings.length) return text
  const title = meta.get('title')
  const author = meta.get('author')
  const authors = isSeq(author)
    ? author.items.flatMap((item: unknown) => (isScalar(item) && typeof item.value === 'string' ? [item.value] : []))
    : typeof author === 'string'
      ? [author]
      : []
  result.title = typeof title === 'string' ? title.trim().slice(0, 512) || null : null
  result.author =
    authors
      .map((a) => a.trim())
      .filter(Boolean)
      .join('、')
      .slice(0, 512) || null
  return result.title || result.author ? text.slice(head[0].length) : text
}

function parseMarkup(job: Extract<MarkupJob, { format: 'html' | 'markdown' }>, result: DocumentText): void {
  const { text, encoding } = decodeLocalText(readFileSync(job.file), iconv)
  assertReadableDecodedText(text)
  result.encoding = encoding
  const html =
    job.format === 'markdown' ? marked.parse(markdownBody(text, result), { async: false, breaks: true }) : text
  const $ = load(html)
  const body = $('body').first().get(0)
  if (!body) throw new Error('HTML 缺少正文')
  result.title ??= $('head title').first().text().trim().slice(0, 512) || null
  result.author ??= $('head meta[name="author"]').first().attr('content')?.trim().slice(0, 512) || null
  let parts: string[] = []
  let heading = false
  let preformatted = false
  const flush = (): void => {
    const raw = parts.join('')
    const line = preformatted ? raw : raw.replace(/\s+/g, ' ').trim()
    if (heading) result.heading(line)
    else result.line(line)
    parts = []
  }
  let nodes = 0
  const visit = (node: AnyNode, depth: number): void => {
    if (++nodes > job.nodes || depth > job.depth) throw new Error('文档层级或节点数超过导入预算')
    if (isTextNode(node)) {
      parts.push(node.data)
      return
    }
    if (!('attribs' in node)) return
    const tag = node.name.toLowerCase()
    const attrs = node.attribs
    if (
      OMIT.has(tag) ||
      Object.hasOwn(attrs, 'hidden') ||
      attrs['aria-hidden'] === 'true' ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attrs.style ?? '')
    ) {
      if (!['head', 'script', 'style', 'template', 'noscript'].includes(tag))
        result.loss('markup-skipped', '已略过隐藏内容或不支持的嵌入内容')
      return
    }
    if (tag === 'img') {
      if (attrs.alt) parts.push(attrs.alt)
      result.loss('markup-image', '图片只保留替代文字，未加载图片')
      return
    }
    if (tag === 'br') {
      flush()
      return
    }
    const isHeading = /^h[1-6]$/.test(tag)
    if (
      (isHeading || tag === 'p') &&
      (attrs.class === 'title' || attrs.class === 'author') &&
      result.isTitlePageField(attrs.class, $(node).text())
    )
      return
    const block = isHeading || BLOCKS.has(tag)
    if (block) flush()
    if (tag === 'pre') preformatted = true
    if (isHeading) heading = true
    if (tag === 'td' || tag === 'th') parts.push(' ')
    for (const child of node.children) visit(child, depth + 1)
    if (block) flush()
    if (tag === 'pre') preformatted = false
    if (isHeading) heading = false
  }
  visit(body, 0)
  flush()
}

const job = workerData as MarkupJob
try {
  const result = new DocumentText()
  if (job.format === 'docx') parseDocx(job, result)
  else parseMarkup(job, result)
  parentPort?.postMessage(result.finish(job))
} catch (error) {
  // 不把底层文件系统错误与绝对路径回显给客户端。
  if (error instanceof Error && 'code' in error) throw error
  const reason = error instanceof Error ? error.message.slice(0, 300) : '文档无法解析'
  parentPort?.postMessage({ error: `${job.format.toUpperCase()} 导入失败，${reason}` } satisfies MarkupReply)
}
