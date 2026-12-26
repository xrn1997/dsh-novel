import { promises as fs } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { PdfPages } from '@dsh-novel/server/services/local/pdf.js'
import { EpubImportError } from '@dsh-novel/epub/errors.js'
import { samplePdf } from '../../../fixtures/local-documents.js'
import { makeTempDir } from '../../../temp-dir.js'

it('PDF 跳页取消释放队列名额，同页另一个读者仍能拿到页图', async () => {
  const source = path.join(await makeTempDir(), 'file.pdf')
  await fs.writeFile(source, samplePdf())
  const pages = new PdfPages()
  try {
    const first = new AbortController()
    const left = pages.render(source, 0, first.signal)
    const remaining = pages.render(source, 0)
    first.abort()
    const abandoned = Array.from({ length: 32 }, (_, i) => {
      const ctrl = new AbortController()
      const image = pages.render(source, 2 + i, ctrl.signal)
      ctrl.abort()
      return image
    })
    const next = pages.render(source, 1)
    const results = await Promise.allSettled([remaining, next, left, ...abandoned])
    expect(results.slice(0, 2).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
    for (const result of results.slice(2))
      expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
  } finally {
    await pages.dispose()
  }
})

it('PDF 原件可读但输出已存在时保留 I/O 错误，避免归类为文件损坏', async () => {
  const dir = await makeTempDir()
  const source = path.join(dir, 'file.pdf')
  const output = path.join(dir, 'content.utf8')
  await fs.writeFile(source, samplePdf())
  await fs.writeFile(output, '原有文件')
  const pages = new PdfPages()
  try {
    const error: unknown = await pages.index(source, output).catch((reason: unknown) => reason)
    expect(error).not.toBeInstanceOf(EpubImportError)
    expect(error).toMatchObject({ code: 'EEXIST' })
    expect(await fs.readFile(output, 'utf8')).toBe('原有文件')
    expect((await pages.render(source, 1)).byteLength).toBeGreaterThan(0)
  } finally {
    await pages.dispose()
  }
  await expect(pages.render(source, 1)).rejects.toThrow(/关闭/)
})
