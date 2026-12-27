import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { zipSync, strToU8, unzipSync } from 'fflate'
import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import { LocalBooks } from '@dsh-novel/server/services/local/localbooks.js'
import { sampleDocx, samplePdf } from '../../../fixtures/local-documents.js'
import { makeEpubFixture } from '../../../fixtures/epub.js'

/**
 * 导入长任务门（默认 skip，`DSH_IMPORT_PERF=1` 时跑）：大 TXT、EPUB 与高章节数文档导入期间，
 * 主线程最长事件循环停顿 < 50ms。读数来自 10ms 轮询的实际间隔，不是估算。
 *
 * TXT 走 `text-import` 的 worker 分支（解码/校验/切章/元数据写全在 worker）；EPUB 共用归档预算，密集文档交给工作线程。
 * 换机器以门为准；同语料改动前后各跑一次。
 */
const ON = process.env.DSH_IMPORT_PERF === '1'

async function measure<T>(run: () => Promise<T>): Promise<{ value: T; totalMs: number; maxLagMs: number }> {
  let last = performance.now()
  let maxLagMs = 0
  const timer = setInterval(() => {
    const now = performance.now()
    maxLagMs = Math.max(maxLagMs, now - last)
    last = now
  }, 10)
  const started = performance.now()
  try {
    const value = await run()
    const end = performance.now()
    // 同步收尾可能把最后一次定时器拖到 clearInterval 之后，不能漏计。
    return { value, totalMs: end - started, maxLagMs: Math.max(maxLagMs, end - last) }
  } finally {
    clearInterval(timer)
  }
}

describe.skipIf(!ON)('导入长任务门（DSH_IMPORT_PERF=1）', () => {
  it('长篇 HTML 含两万章，解析和发布索引时主线程无 >50ms 长任务', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-html-'))
    const lb = await LocalBooks.create(dir)
    try {
      const chapters = 20_000
      const text = '归舟行到江心。'.repeat(40)
      const buf = Buffer.from(
        Array.from({ length: chapters }, (_, i) => `<h2>第${i + 1}章</h2><p>${text}</p>`).join(''),
      )
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(buf, '长篇.html'))
      console.log(
        'IMPORT_HTML',
        JSON.stringify({ bytes: buf.length, totalMs: Math.round(totalMs), maxLagMs: Math.round(maxLagMs) }),
      )
      expect(value.chapterCount).toBe(chapters)
      const firstRead = await measure(() => lb.getChapterContent(value.bookKey, chapters - 1))
      const jump = await measure(() => lb.getChapterContent(value.bookKey, 0))
      console.log(
        'READ_HTML',
        JSON.stringify({ firstReadMs: firstRead.totalMs, firstReadLagMs: firstRead.maxLagMs, jumpMs: jump.totalMs }),
      )
      for (const { value } of [firstRead, jump]) {
        expect(value).toMatchObject({ kind: 'rich', nodes: [{ kind: 'element', tag: 'p' }] })
        expect(chapterContentToText(value)).toBe(text)
      }
      expect(maxLagMs).toBeLessThan(50)
    } finally {
      await lb.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('长篇 DOCX 保留五千章和末段，主线程无 >50ms 长任务', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-docx-'))
    const lb = await LocalBooks.create(dir)
    try {
      const text = '平野尽处是群山。'.repeat(10)
      const unit =
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>晨光</w:t></w:r></w:p>' +
        `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`.repeat(3)
      const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${unit.repeat(5_000)}</w:body></w:document>`
      const buf = sampleDocx(xml)
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(buf, '山川.docx'))
      console.log(
        'IMPORT_DOCX',
        JSON.stringify({
          xmlBytes: Buffer.byteLength(xml),
          totalMs: Math.round(totalMs),
          maxLagMs: Math.round(maxLagMs),
        }),
      )
      expect(value.chapterCount).toBe(5_000)
      const last = await lb.getChapterContent(value.bookKey, 4_999)
      expect(last).toMatchObject({
        kind: 'rich',
        nodes: Array.from({ length: 3 }, () => ({ kind: 'element', tag: 'p' })),
      })
      expect(chapterContentToText(last)).toBe([text, text, text].join('\n'))
      expect(maxLagMs).toBeLessThan(50)
    } finally {
      await lb.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('五千页 PDF 只索引文字与页码，跳到末页时才渲染原版', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-pdf-'))
    const lb = await LocalBooks.create(dir)
    try {
      const buf = samplePdf(5_000)
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(buf, '长篇.pdf'))
      expect(value.chapterCount).toBe(5_000)
      const firstRead = await measure(() => lb.getChapterContent(value.bookKey, value.chapterCount - 1))
      const last = firstRead.value
      if (last.kind !== 'text' || !last.pdfPage) throw new Error('扫描书末页缺失')
      const id = last.pdfPage.resourceId
      const page = await measure(() => lb.getResource(value.bookKey, id))
      page.value.stream.destroy()
      console.log(
        'IMPORT_PDF',
        JSON.stringify({
          bytes: buf.length,
          totalMs: Math.round(totalMs),
          maxLagMs: Math.round(maxLagMs),
          firstReadMs: firstRead.totalMs,
          renderMs: page.totalMs,
          renderLagMs: page.maxLagMs,
        }),
      )
      expect(page.value.mediaType).toBe('image/png')
      expect(maxLagMs).toBeLessThan(50)
      expect(page.maxLagMs).toBeLessThan(50)
    } finally {
      await lb.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('100MB TXT：worker 解码/切章，主线程无 >50ms 长任务', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-txt-'))
    try {
      const lb = await LocalBooks.create(dir, { maxImportBytes: () => 200 * 1024 * 1024 })
      const unit = '第一章 开始\n' + '正文'.repeat(60) + '\n'
      const buf = Buffer.from(unit.repeat(Math.ceil((100 * 1024 * 1024) / Buffer.byteLength(unit))), 'utf8')
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(buf, 'big.txt'))
      console.log(
        'IMPORT_TXT',
        JSON.stringify({ bytes: buf.length, totalMs: Math.round(totalMs), maxLagMs: Math.round(maxLagMs) }),
      )
      expect(value.format).toBe('txt')
      expect(maxLagMs).toBeLessThan(50)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('密集 EPUB 单章的锚点与行内元素不阻塞主线程，正文完整', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-rich-epub-'))
    const lb = await LocalBooks.create(dir)
    try {
      const lines = Array.from(
        { length: 8192 },
        (_, i) => `沿江笔记第${i + 1}条。山间的微风穿过河谷，落叶在树下盘旋。渡口亮起了灯，客人终究赶上了末班船。`,
      )
      const body = lines
        .map(
          (line, i) =>
            `<p id="p${i}">${line.replace('微风', '<em>微风</em>').replace('渡口', '<span>渡口</span>')}</p>`,
        )
        .join('')
      const chapter = strToU8(
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>江畔</title></head><body>${body}</body></html>`,
      )
      const entries = unzipSync(makeEpubFixture('zip-baseline'))
      const bytes = Buffer.from(
        zipSync({ ...entries, mimetype: [strToU8('application/epub+zip'), { level: 0 }], 'OEBPS/ch1.xhtml': chapter }),
      )
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(bytes, '随笔.epub'))
      const opened = await measure(() => lb.getChapterContent(value.bookKey, 0))
      console.log(
        'IMPORT_RICH_EPUB',
        JSON.stringify({
          bytes: bytes.length,
          xmlBytes: chapter.length,
          totalMs,
          maxLagMs,
          firstReadMs: opened.totalMs,
          firstReadLagMs: opened.maxLagMs,
        }),
      )
      expect(value.chapterCount).toBe(1)
      expect(chapterContentToText(opened.value)).toBe(lines.join('\n'))
      expect(maxLagMs).toBeLessThan(50)
      expect(opened.maxLagMs).toBeLessThan(50)
    } finally {
      await lb.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('100MB 级 EPUB：包解析期间主线程无 >50ms 长任务', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'import-perf-epub-'))
    try {
      const count = 40
      const manifest = Array.from(
        { length: count },
        (_, i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`,
      ).join('')
      const spine = Array.from({ length: count }, (_, i) => `<itemref idref="c${i}"/>`).join('')
      const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Big</dc:title></metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`
      const container =
        '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
      const entries: Record<string, Uint8Array> = {
        mimetype: strToU8('application/epub+zip'),
        'META-INF/container.xml': strToU8(container),
        'OEBPS/content.opf': strToU8(opf),
      }
      const body = '正'.repeat(1_000_000)
      for (let i = 0; i < count; i++) {
        entries[`OEBPS/c${i}.xhtml`] = strToU8(
          `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第${i + 1}章</h1><p>${body}</p></body></html>`,
        )
      }
      const buf = Buffer.from(zipSync(entries, { level: 0 }))
      const lb = await LocalBooks.create(dir, { maxImportBytes: () => 500 * 1024 * 1024 })
      const { value, totalMs, maxLagMs } = await measure(() => lb.import(buf, 'big.epub'))
      console.log(
        'IMPORT_EPUB',
        JSON.stringify({ bytes: buf.length, totalMs: Math.round(totalMs), maxLagMs: Math.round(maxLagMs) }),
      )
      expect(value.format).toBe('epub')
      expect(maxLagMs).toBeLessThan(50)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 180_000)
})
