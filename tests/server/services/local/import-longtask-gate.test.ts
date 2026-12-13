import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { zipSync, strToU8 } from 'fflate'
import { LocalBooks } from '@dsh-novel/server/services/local/localbooks.js'

/**
 * 导入长任务门（默认 skip，`DSH_IMPORT_PERF=1` 时跑）：100MB 级 TXT 与 EPUB 的导入期间，
 * 主线程最长事件循环停顿 < 50ms。读数来自 10ms 轮询的实际间隔，不是估算。
 *
 * TXT 走 `text-import` 的 worker 分支（解码/校验/切章/元数据写全在 worker）；EPUB 走既有的流式包解析。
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
    return { value, totalMs: performance.now() - started, maxLagMs }
  } finally {
    clearInterval(timer)
  }
}

describe.skipIf(!ON)('导入长任务门（DSH_IMPORT_PERF=1）', () => {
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
