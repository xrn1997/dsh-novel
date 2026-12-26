import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { PDFiumLibrary, type PDFiumDocument, type PDFiumPage } from '@hyzyla/pdfium'
import { PNG } from 'pngjs'
import type { DocumentSpan } from './local-meta.js'
import type { PdfIndex, PdfRequest, PdfResponse } from './pdf.js'

/** 独立 Node 入口。一次只打开一份 PDF，一页用完立即释放，WASM 与 PNG 压缩都不占用宿主事件循环。
 *  只读本地文件，禁用表单操作。原版与文字面共享页序，扫描页保留字节长度为零的章节。 */
const port = parentPort
if (!port) throw new Error('PDF 解析只能在工作线程中运行')
const library = await PDFiumLibrary.init()
let current: { file: string; document: PDFiumDocument } | null = null

/** 约束极端长宽比与超大画布，给浏览器的占位与渲染尺寸使用同一计算。 */
function pageSize(page: PDFiumPage): { width: number; height: number } {
  const { originalWidth: w, originalHeight: h } = page.getOriginalSize()
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error('无效的 PDF 页尺寸')
  const longest = Math.max(w, h)
  return { width: Math.max(1, Math.round(2000 * (w / longest))), height: Math.max(1, Math.round(2000 * (h / longest))) }
}

async function render(doc: PDFiumDocument, index: number): Promise<Uint8Array> {
  const page = doc.getPage(index)
  try {
    const size = pageSize(page)
    const bitmap = await page.render({ ...size, colorSpace: 'RGBA', render: 'bitmap', renderFormFields: false })
    const png = new PNG()
    png.width = bitmap.width
    png.height = bitmap.height
    png.data = Buffer.from(bitmap.data.buffer, bitmap.data.byteOffset, bitmap.data.byteLength)
    const bytes = PNG.sync.write(png, { deflateLevel: 2 })
    // 小图可能借用了 Buffer 池，整块池不可转移，也不能把相邻分配的内容送出线程。
    return bytes.buffer.byteLength === bytes.length ? bytes : Uint8Array.from(bytes)
  } finally {
    page.close()
  }
}

/** 一整本扫描书也只保留计数与有限的例子。 */
class PageIssues {
  private count = 0
  private readonly examples: number[] = []

  add(page: number): void {
    this.count++
    if (this.examples.length < 12) this.examples.push(page)
  }

  report(warnings: PdfIndex['warnings'], code: string, message: string): void {
    if (!this.count) return
    const numbers = this.examples.join('、') + (this.examples.length < this.count ? '…' : '')
    warnings.push({ code, resource: null, message: `${this.count} 页${message}（页码 ${numbers}）` })
  }
}

function indexPages(doc: PDFiumDocument, job: Extract<PdfRequest, { kind: 'index' }>): PdfIndex {
  const count = doc.getPageCount()
  if (count < 1 || count > job.maxPages) throw new Error(`PDF 页数须在 1 到 ${job.maxPages} 之间`)
  const chapters: DocumentSpan[] = []
  const missing = new PageIssues()
  const broken = new PageIssues()
  let hasReadablePage = false
  let offset = 0
  const fd = openSync(job.output, 'wx')
  try {
    for (let index = 0; index < count; index++) {
      let text = ''
      let size = { width: 0, height: 0 }
      try {
        const page = doc.getPage(index)
        try {
          size = pageSize(page)
          hasReadablePage = true
          text = page.getText().replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim()
          if (!text) missing.add(index + 1)
        } finally {
          page.close()
        }
      } catch {
        // 文字解析失败但有尺寸的页面仍能按需尝试渲染。完全无法打开的页保留原页号。
        broken.add(index + 1)
      }
      const end = offset + Buffer.byteLength(text)
      if (end > job.maxBytes) throw new Error('PDF 文字层超过导入预算')
      if (text) writeFileSync(fd, text)
      chapters.push({
        name: `第 ${index + 1} 页`,
        start: offset,
        end,
        page: size.width ? size : { width: 1, height: 1 },
      })
      offset = end
    }
  } finally {
    closeSync(fd)
  }
  if (!hasReadablePage) throw new Error('PDF 没有可读的页面')
  const warnings: PdfIndex['warnings'] = []
  missing.report(warnings, 'pdf-no-text', '没有文字层，按原版显示，无法朗读或导出该页文字')
  broken.report(warnings, 'pdf-page-error', '页面解析失败，保留页码，可尝试查看原版')
  const field = (name: 'Title' | 'Author'): string | null => {
    try {
      return doc.getMetaText(name)?.trim().slice(0, 512) || null
    } catch {
      warnings.push({
        code: 'pdf-metadata',
        resource: name,
        message: `无法读取 PDF ${name === 'Title' ? '书名' : '作者'}`,
      })
      return null
    }
  }
  const title = field('Title')
  const author = field('Author')
  return { chapters, warnings, title, author }
}

async function processJob(job: PdfRequest): Promise<PdfResponse> {
  if (current?.file !== job.file) {
    current?.document.destroy()
    current = null
    const bytes = readFileSync(job.file)
    try {
      current = { file: job.file, document: await library.loadDocument(bytes) }
    } catch (error) {
      return {
        kind: 'error',
        message:
          error instanceof Error && /password/i.test(error.message)
            ? 'PDF 需要密码，请导入可直接打开的副本'
            : 'PDF 文件无法打开，请检查文件是否损坏',
      }
    }
  }
  if (job.kind === 'render') return { kind: 'image', bytes: await render(current.document, job.index) }
  try {
    return { kind: 'index', data: indexPages(current.document, job) }
  } finally {
    // 导入完成前文件还在 staging，发布后路径会改变，不能作为阅读缓存。
    current.document.destroy()
    current = null
  }
}

port.on('message', (job: PdfRequest) => {
  void processJob(job).then(
    (response) => {
      if (response.kind === 'image' && response.bytes.buffer instanceof ArrayBuffer) {
        port.postMessage(response, [response.bytes.buffer])
      } else port.postMessage(response)
    },
    (error: unknown) => {
      // 系统 I/O 错误保留原始异常与错误码，服务端按存储故障处理，不误报为用户输入损坏。
      if (error instanceof Error && 'code' in error) throw error
      const message = error instanceof Error && error.message.startsWith('PDF ') ? error.message : 'PDF 页面处理失败'
      port.postMessage({ kind: 'error', message } satisfies PdfResponse)
    },
  )
})
