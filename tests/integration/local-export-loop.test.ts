import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { LOCAL_SOURCE_ID, queries, type BookNavigation, type LocalImportResponse } from '@dsh-novel/shared/wire.js'
import { makeEpubFixture } from '../fixtures/epub.js'
import { sampleDocx, samplePdf } from '../fixtures/local-documents.js'
import { errorOf, startServer, valueOf } from '../server/api/helpers.js'
import { makeTempDir, trackService } from '../temp-dir.js'

let server: Awaited<ReturnType<typeof startServer>>
beforeAll(async () => {
  const svc = trackService(await ReadingService.create({ dir: await makeTempDir('novel-local-export-') }))
  server = await startServer(svc)
})
afterAll(async () => server.close())

const api = (route: string, init?: RequestInit) => fetch(server.base + '/novel-api/' + route, init)
async function upload(name: string, file: Buffer) {
  const res = await api(queries.localImport({ name }), { method: 'POST', body: new Uint8Array(file) })
  if (!res.ok) throw new Error(await res.text())
  return (await valueOf<LocalImportResponse>(res)).bookKey
}

describe('本地书按导入格式下载原件，按文字覆盖导出 TXT', () => {
  it.each([
    ['旧文.txt', Buffer.from('第一章\r\n原来的换行\r\n'), '旧文.txt'],
    ['图文.epub', makeEpubFixture('epub3-rich'), '图文.epub'],
    ['文稿.markdown', Buffer.from('# 开头\n\n**内容**'), '文稿.markdown'],
    ['../网页.htm', Buffer.from('<p>内容</p><script>hidden()</script>'), '网页.htm'],
    ['改名.txt', sampleDocx(), '改名.docx'],
    ['扫描.pdf', samplePdf(1), '扫描.pdf'],
  ] as const)('%s 原样下载，按识别格式校正后缀，删除后不可读', async (name, file, expected) => {
    const id = await upload(name, file)
    const route = queries.localOriginal({ id })
    const res = await api(route)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(expected)}`)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toContain('no-store')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(file)
    expect((await api(route + '&from=2')).status).toBe(400)
    expect((await api(queries.localDelete({ id }), { method: 'DELETE' })).ok).toBe(true)
    expect((await api(route)).status).toBe(404)
  })

  it('原件只按本地书标识查找', async () => {
    for (const id of ['local:../secrets.json', 'https://example.org/test.pdf'])
      expect((await api(queries.localOriginal({ id }))).status).toBe(404)
  })

  it.each([
    ['手记.txt', Buffer.from('今天起雾了。')],
    ['手记.md', Buffer.from('今天**起雾**了。')],
    ['手记.html', Buffer.from('<p>今天起雾了。</p>')],
    [
      '手记.docx',
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body><w:p><w:r><w:t>今天起雾了。</w:t></w:r></w:p></w:body></w:document>`),
    ],
  ] as const)('%s 没有标题，整本转 TXT 不添加书名和虚构章名', async (name, file) => {
    const url = await upload(name, file)
    const res = await api(queries.exportBook({ sourceId: LOCAL_SOURCE_ID, url, title: '手记' }))
    expect(res.status).toBe(200)
    expect((await res.text()).trim()).toBe('今天起雾了。')
  })

  it('超长标题在目录里截短到完整字符，导出时只保留一次完整标题', async () => {
    const heading = '风'.repeat(511) + '📚归途'
    const url = await upload('手记.html', Buffer.from(`<h1>${heading}</h1><p>靠岸。</p>`))
    const book = { sourceId: LOCAL_SOURCE_ID, url, title: '手记' }
    const nav = await valueOf<BookNavigation>(await api(queries.navigation(book)))
    const raw = await (await api(queries.exportBook(book))).text()
    expect(raw).toContain(heading)
    expect(raw.match(/风/g)).toHaveLength(511)
    expect(nav.chapters[0]?.name).toBe('风'.repeat(511))
  })

  it('作者自己写的「正文」标题要保留', async () => {
    const url = await upload('手记.md', Buffer.from('# 正文\n\n今天起雾了。'))
    const res = await api(queries.exportBook({ sourceId: LOCAL_SOURCE_ID, url, title: '手记' }))
    expect((await res.text()).trim()).toBe('《手记》· 正文\n\n今天起雾了。')
  })

  it.each([
    ['扫描本', samplePdf(2)],
    ['混合本', samplePdf()],
  ] as const)('%s 的无文字区间在写出 TXT 之前拒绝', async (name, file) => {
    const url = await upload(name + '.pdf', file)
    const book = { sourceId: LOCAL_SOURCE_ID, url }
    const nav = await valueOf<BookNavigation>(await api(queries.navigation(book)))
    const mixed = name === '混合本'
    expect(nav.chapters.map((c) => c.pdfHasText)).toEqual([mixed, false])
    const res = await api(queries.exportBook({ ...book, from: mixed ? 2 : 1, to: 2 }))
    expect(res.status).toBe(422)
    expect((await errorOf(res)).code).toBe('NoTextLayer')
    if (!mixed) return
    const full = await api(queries.exportBook(book))
    expect(full.status).toBe(200)
    expect(await full.text()).toMatch(/Readable first page[\s\S]*第 2 页\s+\[本页无文字层\]/)
    const first = await api(queries.exportBook({ ...book, from: 1, to: 1 }))
    expect(await first.text()).not.toContain('第 2 页')
  })
})
