import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { PDFiumLibrary, PDFiumModule, type PDFiumDocument, type PDFiumPage } from '@hyzyla/pdfium'
import { PNG } from 'pngjs'
import type { PdfSpan } from './local-meta.js'
import { orderPdfText, type PdfCharBox } from '@dsh-novel/server/services/local/pdf-text.js'
import type { PdfIndex, PdfRequest, PdfResponse } from './pdf.js'

/** PDFium WASM 的窄文本几何接口：仅在索引阶段按字符框重排多栏与检查字形映射。 */
interface PdfiumTextModule {
  _FPDF_LoadMemDocument(documentPtr: number, documentSize: number, passwordPtr: number): number
  _FPDF_CloseDocument(document: number): void
  _FPDF_LoadPage(document: number, pageIndex: number): number
  _FPDF_ClosePage(page: number): void
  _FPDF_GetPageWidth(page: number): number
  _FPDF_GetPageHeight(page: number): number
  _FPDFPage_GetMediaBox(page: number, left: number, bottom: number, right: number, top: number): number
  _FPDFText_LoadPage(page: number): number
  _FPDFText_ClosePage(textPage: number): void
  _FPDFText_CountChars(textPage: number): number
  _FPDFText_GetUnicode(textPage: number, index: number): number
  _FPDFText_GetCharBox(
    textPage: number,
    index: number,
    left: number,
    right: number,
    bottom: number,
    top: number,
  ): number
  _FPDFText_IsGenerated(textPage: number, index: number): number
  _FPDFText_HasUnicodeMapError(textPage: number, index: number): number
  wasmExports: { malloc(size: number): number; free(ptr: number): void }
  HEAPU8: Uint8Array
}

function isTextModule(mod: object): mod is PdfiumTextModule {
  const m = mod as Record<string, unknown>
  const exports = m.wasmExports
  return (
    typeof m._FPDF_LoadMemDocument === 'function' &&
    typeof m._FPDF_CloseDocument === 'function' &&
    typeof m._FPDF_LoadPage === 'function' &&
    typeof m._FPDF_ClosePage === 'function' &&
    typeof m._FPDF_GetPageWidth === 'function' &&
    typeof m._FPDF_GetPageHeight === 'function' &&
    typeof m._FPDFPage_GetMediaBox === 'function' &&
    typeof m._FPDFText_LoadPage === 'function' &&
    typeof m._FPDFText_ClosePage === 'function' &&
    typeof m._FPDFText_CountChars === 'function' &&
    typeof m._FPDFText_GetUnicode === 'function' &&
    typeof m._FPDFText_GetCharBox === 'function' &&
    typeof m._FPDFText_IsGenerated === 'function' &&
    typeof m._FPDFText_HasUnicodeMapError === 'function' &&
    typeof exports === 'object' &&
    exports !== null &&
    typeof (exports as Record<string, unknown>).malloc === 'function' &&
    typeof (exports as Record<string, unknown>).free === 'function' &&
    m.HEAPU8 instanceof Uint8Array
  )
}

/** 独立 Node 入口。一次只打开一份 PDF，一页用完立即释放，WASM 与 PNG 压缩都不占用宿主事件循环。
 *  只读本地文件，禁用表单操作。原版与文字面共享页序，扫描页保留字节长度为零的章节。 */
const port = parentPort
if (!port) throw new Error('PDF 解析只能在工作线程中运行')
let rawModule: PdfiumTextModule | null = null
const library = await PDFiumLibrary.initBase({
  vendor: async (options) => {
    const mod = await PDFiumModule(options)
    rawModule = isTextModule(mod) ? mod : null
    return mod
  },
})
let current: { file: string; document: PDFiumDocument } | null = null

const MAX_LAYOUT_CHARS = 80_000

function extractGeometryText(
  raw: PdfiumTextModule,
  rawDoc: number,
  index: number,
  fallback: PDFiumPage,
): { text: string; multiColumn: boolean; unicodeError: boolean } {
  const page = raw._FPDF_LoadPage(rawDoc, index)
  if (!page) return { text: fallback.getText(), multiColumn: false, unicodeError: false }
  try {
    const textPage = raw._FPDFText_LoadPage(page)
    if (!textPage) return { text: fallback.getText(), multiColumn: false, unicodeError: false }
    try {
      const count = raw._FPDFText_CountChars(textPage)
      if (count <= 0) return { text: '', multiColumn: false, unicodeError: false }
      if (count > MAX_LAYOUT_CHARS) return { text: fallback.getText(), multiColumn: false, unicodeError: false }
      // 单块 32 字节暂存：先读未旋转 MediaBox（4×float32），再循环复用读 4×float64 字符框。
      // 字符框本身位于未旋转页面坐标系，横排旋转页（/Rotate 90）保持横向行序不被拆成竖列。
      const scratch = raw.wasmExports.malloc(32)
      if (!scratch) return { text: fallback.getText(), multiColumn: false, unicodeError: false }
      const chars: PdfCharBox[] = []
      let unicodeError = false
      let boxLeft = 0
      let boxTop = raw._FPDF_GetPageHeight(page)
      let boxWidth = raw._FPDF_GetPageWidth(page)
      let boxHeight = boxTop
      try {
        if (raw._FPDFPage_GetMediaBox(page, scratch, scratch + 4, scratch + 8, scratch + 12) === 1) {
          const mb = new DataView(raw.HEAPU8.buffer, scratch, 16)
          const ml = mb.getFloat32(0, true)
          const mbBot = mb.getFloat32(4, true)
          const mr = mb.getFloat32(8, true)
          const mt = mb.getFloat32(12, true)
          if (mr > ml && mt > mbBot) {
            boxLeft = ml
            boxTop = mt
            boxWidth = mr - ml
            boxHeight = mt - mbBot
          }
        }
        for (let i = 0; i < count; i++) {
          const codePoint = raw._FPDFText_GetUnicode(textPage, i)
          if (raw._FPDFText_HasUnicodeMapError(textPage, i) === 1) unicodeError = true
          if (!codePoint) continue
          const ok = raw._FPDFText_GetCharBox(textPage, i, scratch, scratch + 8, scratch + 16, scratch + 24)
          // 只要有字缺少几何信息，整页沿用原文字层，不能让其余字符的重排结果覆盖残缺的正文。
          if (!ok) return { text: fallback.getText(), multiColumn: false, unicodeError }
          const view = new DataView(raw.HEAPU8.buffer, scratch, 32)
          const left = view.getFloat64(0, true)
          const right = view.getFloat64(8, true)
          const bottom = view.getFloat64(16, true)
          const top = view.getFloat64(24, true)
          chars.push({
            codePoint,
            x0: Math.min(left, right) - boxLeft,
            y0: boxTop - Math.max(bottom, top),
            x1: Math.max(left, right) - boxLeft,
            y1: boxTop - Math.min(bottom, top),
            generated: raw._FPDFText_IsGenerated(textPage, i) === 1,
          })
        }
      } finally {
        raw.wasmExports.free(scratch)
      }
      const ordered = orderPdfText(chars, boxWidth, boxHeight)
      if (ordered.text) return { ...ordered, unicodeError }
      return { text: fallback.getText(), multiColumn: false, unicodeError }
    } finally {
      raw._FPDFText_ClosePage(textPage)
    }
  } finally {
    raw._FPDF_ClosePage(page)
  }
}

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

function indexPages(doc: PDFiumDocument, bytes: Buffer, job: Extract<PdfRequest, { kind: 'index' }>): PdfIndex {
  const count = doc.getPageCount()
  if (count < 1 || count > job.maxPages) throw new Error(`PDF 页数须在 1 到 ${job.maxPages} 之间`)
  const chapters: PdfSpan[] = []
  const missing = new PageIssues()
  const broken = new PageIssues()
  const multiCol = new PageIssues()
  const unicodeBad = new PageIssues()
  let hasReadablePage = false
  let offset = 0
  let rawPtr = 0
  let rawDoc = 0
  const raw = rawModule
  const fd = openSync(job.output, 'wx')
  try {
    if (raw) {
      rawPtr = raw.wasmExports.malloc(bytes.length)
      if (rawPtr) {
        raw.HEAPU8.set(bytes, rawPtr)
        rawDoc = raw._FPDF_LoadMemDocument(rawPtr, bytes.length, 0)
      }
    }
    for (let index = 0; index < count; index++) {
      let text = ''
      let size = { width: 0, height: 0 }
      try {
        const page = doc.getPage(index)
        try {
          size = pageSize(page)
          hasReadablePage = true
          const extracted =
            raw && rawDoc
              ? extractGeometryText(raw, rawDoc, index, page)
              : { text: page.getText(), multiColumn: false, unicodeError: false }
          text = extracted.text.replace(/\r\n?/g, '\n').replaceAll('\u0000', '').trim()
          if (extracted.multiColumn) multiCol.add(index + 1)
          if (extracted.unicodeError) unicodeBad.add(index + 1)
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
    if (raw) {
      if (rawDoc) raw._FPDF_CloseDocument(rawDoc)
      if (rawPtr) raw.wasmExports.free(rawPtr)
    }
  }
  if (!hasReadablePage) throw new Error('PDF 没有可读的页面')
  const warnings: PdfIndex['warnings'] = []
  missing.report(warnings, 'pdf-no-text', '没有文字层，按原版显示，无法朗读或导出该页文字')
  multiCol.report(warnings, 'pdf-layout', '检测到多栏排版，文字重排已按栏重排顺序；若版面复杂请切换原版阅读')
  unicodeBad.report(warnings, 'pdf-unicode-error', '存在字体编码映射缺失，文字重排可能出现乱码，建议查看原版')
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
  let loadedBytes: Buffer | null = null
  if (current?.file !== job.file) {
    current?.document.destroy()
    current = null
    loadedBytes = readFileSync(job.file)
    try {
      current = { file: job.file, document: await library.loadDocument(loadedBytes) }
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
    return { kind: 'index', data: indexPages(current.document, loadedBytes ?? readFileSync(job.file), job) }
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
