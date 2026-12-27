import { promises as fs } from 'node:fs'
import path from 'node:path'
import { strToU8, unzipSync, zipSync } from 'fflate'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import {
  chapterContentLines,
  chapterContentToText,
  playUnitStartsByNode,
  splitParagraphs,
} from '@dsh-novel/shared/chapter-text.js'
import { queries, resourceUrl } from '@dsh-novel/shared/wire.js'
import type {
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  ContentNode,
  LocalImportResponse,
  LocalImportWarning,
  ShelfEntry,
} from '@dsh-novel/shared/wire.js'
import { breakCrc, cutEndOfCentralDirectory, IMAGE_SAMPLES, makeEpubFixture } from '../fixtures/epub.js'
import { complexDocx, multiColumnPdf, richDocx, sampleDocx, samplePdf } from '../fixtures/local-documents.js'
import { errorOf, startServer, valueOf } from '../server/api/helpers.js'
import { makeTempDir, trackService } from '../temp-dir.js'

let dir: string
let svc: ReadingService
let server: Awaited<ReturnType<typeof startServer>>

async function open(): Promise<void> {
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async () => {
        throw new Error('导入本地文档不应出站')
      },
    }),
  )
  server = await startServer(svc)
}
async function close(): Promise<void> {
  await server.close()
  await svc.shutdown()
}
beforeEach(async () => {
  dir = await makeTempDir('novel-local-documents-')
  await open()
})
afterEach(close)

const api = (segment: string, init?: RequestInit) => fetch(`${server.base}/novel-api/${segment}`, init)
const upload = (name: string, file: Buffer) =>
  api(`local/import?name=${encodeURIComponent(name)}`, { method: 'POST', body: new Uint8Array(file) })
const chapter = async (key: string, index: number) =>
  valueOf<ChapterContent>(await api(`chapter?sourceId=__local__&url=${encodeURIComponent(key)}&index=${index}`))
const warnings = async (key: string) =>
  valueOf<LocalImportWarning[]>(await api(`local/warnings?id=${encodeURIComponent(key)}`))
const navigation = async (key: string) =>
  valueOf<BookNavigation>(await api(`navigation?sourceId=__local__&url=${encodeURIComponent(key)}`))
async function richChapter(key: string, index = 0) {
  const content = await chapter(key, index)
  if (content.kind !== 'rich') throw new Error('期望持久化图文正文')
  return content
}
const richText = async (key: string, index: number) => chapterContentToText(await richChapter(key, index))
function allNodes(nodes: ContentNode[]): ContentNode[] {
  return nodes.flatMap((n): ContentNode[] => ('children' in n ? [n, ...allNodes(n.children)] : [n]))
}

async function importAndReload(name: string, file: Buffer): Promise<LocalImportResponse> {
  const res = await upload(name, file)
  if (!res.ok) throw new Error(await res.text())
  const book = await valueOf<LocalImportResponse>(res)
  await close()
  await open()
  const shelf = await valueOf<ShelfEntry[]>(await api('shelf'))
  expect(shelf).toMatchObject([{ bookKey: book.bookKey, title: book.title, totalChapters: book.chapterCount }])
  expect(await warnings(book.bookKey)).toEqual(book.warnings)
  return book
}

async function remove(key: string): Promise<void> {
  const res = await api(`local?id=${encodeURIComponent(key)}`, { method: 'DELETE' })
  expect(await valueOf(res)).toEqual({ removed: true })
  expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  expect(await valueOf(await api('shelf'))).toEqual([])
}

describe('本地文档从上传、重启到删除', () => {
  it('Markdown 折叠区保留开合与段落边界，原件逐字节下载，TXT 包含完整正文', async () => {
    const file = Buffer.from(
      [
        '<details>',
        '<summary>工具记录</summary>',
        '<pre><code>第一行&#10;&#10;  &lt;结果&gt; &amp; 42</code></pre>',
        '</details>',
        '',
        '<details open><summary>补充说明</summary>仅作参考。</details>',
        '',
        '后续**回答**。',
      ].join('\r\n'),
    )
    const { bookKey } = await importAndReload('记录.md', file)
    const original = await api(queries.localOriginal({ id: bookKey }))
    expect(Buffer.from(await original.arrayBuffer())).toEqual(file)
    const content = await richChapter(bookKey)
    const text = '工具记录\n第一行\n\n  <结果> & 42\n补充说明\n仅作参考。\n后续回答。'
    expect(chapterContentToText(content)).toBe(text)
    expect([...playUnitStartsByNode(chapterContentLines(content)).values()]).toEqual([0, 1, 3, 4, 5])
    const exported = await api(queries.exportBook({ sourceId: '__local__', url: bookKey, title: '记录' }))
    expect((await exported.text()).trimEnd()).toBe(text)
    const elements = allNodes(content.nodes).filter((node) => node.kind === 'element')
    expect(elements.filter((node) => node.tag === 'summary')).toHaveLength(2)
    const folds = elements.filter((node) => node.tag === 'details')
    expect(folds).toHaveLength(2)
    expect(folds[0]).not.toHaveProperty('open')
    expect(folds[1]).toMatchObject({ open: true })
  })

  it('Markdown 的小标题可定位，图文与朗读、导出都取同一章正文', async () => {
    const file = Buffer.from(
      [
        '# 渡口',
        '',
        '> 风向 **偏南**',
        '',
        '3. 甲船',
        '4. 乙船',
        '',
        '[去时刻表](#西岸)',
        '',
        '## 西岸',
        '',
        '| 渡次 | 时刻 |',
        '|---|---|',
        '|甲|06:15|',
        '',
        '```ts',
        '    let tide = 1',
        '```',
        '',
        '![航线](route.png)',
        '',
        '# 回程',
        '',
        '[返航](#渡口)',
      ].join('\n'),
    )
    const book = await importAndReload('渡船.md', file)
    expect(book.chapterCount).toBe(2)
    const nav = await navigation(book.bookKey)
    expect(nav.local).toEqual({ format: 'markdown', content: 'rich' })
    expect(nav.chapters.map((c) => c.name)).toEqual(['渡口', '回程'])
    const first = await richChapter(book.bookKey)
    const nodes = allNodes(first.nodes)
    expect(nodes.filter((n) => n.kind === 'element').map((n) => n.tag)).toEqual(
      expect.arrayContaining(['blockquote', 'strong', 'ol', 'li', 'table', 'th', 'td', 'pre', 'code']),
    )
    expect(nodes.find((n) => n.kind === 'element' && n.tag === 'ol')).toMatchObject({ start: 3 })
    const west = nodes.find((n) => n.kind === 'element' && n.tag === 'h2')
    if (west?.kind !== 'element') throw new Error('小标题丢失')
    const target = { kind: 'chapter', index: 0, anchorId: west.id }
    expect(nav.items[0]?.children).toMatchObject([{ label: '西岸', target }])
    expect(nodes.find((n) => n.kind === 'link')).toMatchObject({ target })
    const second = await richChapter(book.bookKey, 1)
    expect(allNodes(second.nodes).find((n) => n.kind === 'link')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: null },
    })
    const text = chapterContentToText(first)
    expect(text).toContain('渡次\t时刻\n甲\t06:15\n    let tide = 1')
    expect(splitParagraphs(text)).toEqual([
      '风向 偏南',
      '甲船',
      '乙船',
      '去时刻表',
      '西岸',
      '渡次\t时刻',
      '甲\t06:15',
      'let tide = 1',
      '航线',
    ])
    expect(book.warnings).toMatchObject([{ code: 'markup-image' }])
    const exported = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
    ).text()
    expect(exported.match(/甲\t06:15/g)).toHaveLength(1)
    expect(exported).not.toContain('route.png')
    const lower = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book&from=2&to=2`)
    ).text()
    expect(lower).toContain('返航')
    expect(lower).not.toMatch(/西岸|06:15/)
    const progress = { chapterIndex: 0, offsetRatio: 0.42 }
    const listen = { chapterIndex: 0, paragraphIndex: 6, engineId: null, voice: null, rate: 1, volume: 1 }
    for (const update of [{ progress }, { listen }]) {
      const saved = await api(`shelf/${encodeURIComponent(book.bookKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(update),
      })
      expect(await valueOf(saved)).toMatchObject(update)
    }
    await close()
    await open()
    expect(await valueOf(await api('shelf'))).toMatchObject([{ progress, listen }])
    expect(splitParagraphs(await richText(book.bookKey, 0))[listen.paragraphIndex]).toBe('甲\t06:15')
    await remove(book.bookKey)
  }, 20_000)

  it.each(['XHTML', 'html', 'epub'])('%s 的字面正文与脚本后的段落在重启和导出后仍在', async (ext) => {
    const literal = ext === 'html' ? '沿江 &amp; &lt;往事&gt;' : '<![CDATA[沿江 & <往事>]]>'
    const script = ext === 'html' ? '<script src="notes.js"></script>' : '<script src="notes.js"/>'
    const markup = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>手记</title></head><body><p>开篇</p><pre>${literal}</pre>${script}<p>尾声。</p></body></html>`
    const file =
      ext === 'epub'
        ? Buffer.from(
            zipSync(
              {
                ...unzipSync(makeEpubFixture('zip-baseline')),
                'OEBPS/ch1.xhtml': strToU8(markup),
              },
              { level: 0 },
            ),
          )
        : Buffer.from(markup)
    const book = await importAndReload(`手记.${ext}`, file)
    expect(book.warnings.map((w) => w.code)).toContain(
      ext === 'epub' ? 'epub-removed-active-content' : 'markup-skipped',
    )
    const expected = '开篇\n沿江 & <往事>\n尾声。'
    expect(await richText(book.bookKey, 0)).toBe(expected)
    const exported = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
    ).text()
    expect(exported).toContain(expected)
    await remove(book.bookKey)
  })

  it.each([
    ['繁体.html', '<!--<meta charset="utf-8">--><meta charset="Big5">', '臺灣繁體中文小說', 'big5', false],
    [
      '旧网页.htm',
      '<meta content="text/html; charset=windows-1252" http-equiv="Content-Type">',
      'résumé coût été',
      'windows-1252',
      false,
    ],
    ['同字节.html', '<meta charset=gbk>', '漏', 'gbk', false],
    ['同字节.html', '<meta charset=utf-8>', '©', 'utf-8', false],
    ['声明.xhtml', '<?xml version="1.0" encoding="GBK"?>', '漏', 'gbk', false],
    ['未知.html', '<meta charset=unlisted>', '文字', 'utf-8', true],
    ['冲突.html', '<meta charset=gbk>', '©', 'utf-8-bom', true],
  ] as const)(
    '%s 使用声明与 BOM 解码为 %s 对应的正文 %s，无法采信的声明留痕',
    async (name, declaration, text, encoding, warning) => {
      const html = name.endsWith('.xhtml')
        ? `${declaration}<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${text}</p></body></html>`
        : `<html><head>${declaration}</head><body><p>${text}</p></body></html>`
      const bytes = encoding === 'utf-8-bom' ? Buffer.from('\uFEFF' + html) : iconv.encode(html, encoding)
      const book = await importAndReload(name, bytes)
      expect(book.encoding).toBe(encoding)
      expect(await richText(book.bookKey, 0)).toBe(text)
      expect(book.warnings.map((w) => w.code)).toEqual(warning ? ['markup-encoding'] : [])
      const exported = await (
        await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
      ).text()
      expect(exported.trim()).toBe(text)
      await remove(book.bookKey)
    },
  )

  it('HTML 在过滤隐藏内容后绑定跨章锚点，仅发布校验通过的内嵌图片', async () => {
    const png = IMAGE_SAMPLES.png.toString('base64')
    const file = Buffer.from(`<title>山河</title><article><section id="intro"><h1>渡口</h1>
      <p><a href="#%E5%B2%B8">到岸</a> <a href="#secret">找不到</a></p>
      <p hidden id="secret">藏文</p><aside aria-hidden="TRUE">私密</aside><strong style="visibility:hidden">未定稿</strong>
      <script>run()</script><form><button>提交</button></form><iframe src="https://invalid.test/">远端</iframe>
      <figure><img src="data:image/png;base64,${png}" alt="航线" onload="attack()"><figcaption>图注</figcaption></figure>
      <p><img src="data:image/png;base64,${IMAGE_SAMPLES.pngTruncated.toString('base64')}" alt="缺图">
      <img src="data:image/jpeg;base64,${png}" alt="错型"><img src="file:///private/test" alt="相邻">
      <img src="https://invalid.test/map.png" alt="外图"><a href="javascript:run()">不可点击</a></p></section>
      <section><h1><a href="#intro">返航</a></h1><h2 id="岸">靠岸</h2><p>潮落</p></section></article>`)
    const book = await importAndReload('山河.html', file)
    const nav = await navigation(book.bookKey)
    expect(nav.local).toEqual({ format: 'html', content: 'rich' })
    expect(book.chapterCount).toBe(2)
    const first = await richChapter(book.bookKey)
    expect(first.titleInBody).toBeUndefined()
    const tree = allNodes(first.nodes)
    expect(
      first.nodes.some(
        (n) =>
          n.kind === 'element' &&
          n.tag === 'div' &&
          chapterContentToText({ ...first, nodes: [n] }) === '[图片：航线]\n图注',
      ),
    ).toBe(true)
    const images = tree.filter((n) => n.kind === 'image')
    expect(images).toMatchObject([{ width: 2, height: 3, alt: '航线' }])
    const image = images[0]
    if (!image) throw new Error('缺少图片')
    const url = server.base + resourceUrl(book.bookKey, image.resourceId)
    const response = await fetch(url)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(IMAGE_SAMPLES.png)
    for (const id of ['constructor', '../original.html', 'original.html', 'page-0'])
      expect((await fetch(server.base + resourceUrl(book.bookKey, id))).status).toBe(404)
    const second = await richChapter(book.bookKey, 1)
    expect(second.titleInBody).toBe(true)
    expect(allNodes(second.nodes).find((n) => n.kind === 'link')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: null },
    })
    expect(tree.filter((n) => n.kind === 'link')).toMatchObject([{ target: nav.items[1]?.children[0]?.target }])
    expect(chapterContentToText(second)).toBe('返航\n靠岸\n潮落')
    const single = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book&from=2&to=2`)
    ).text()
    expect(single.trim()).toBe('《Book》· 返航\n\n靠岸\n潮落')
    expect(chapterContentToText(first)).toMatch(/图注\n缺图\s*错型\s*相邻\s*外图\s*不可点击/)
    expect(JSON.stringify([first, second, nav, book.warnings])).not.toMatch(
      /藏文|私密|未定稿|提交|远端|invalid\.test|private|base64|attack|javascript|secret/,
    )
    expect(book.warnings.map((w) => w.code)).toContain('markup-image')
    await remove(book.bookKey)
    expect((await fetch(url)).status).toBe(404)
  })

  it.each([
    {
      name: '山海.MARKDOWN',
      format: 'markdown',
      title: '山海',
      file: Buffer.from('# 启程\n\n山川**入眼**\n\n[日落](https://invalid.test/)\n\n# 归来\n\n- 灯火'),
    },
    {
      name: '旅行.htm',
      format: 'html',
      title: '山海',
      file: Buffer.from(`<!doctype html><title>山海</title><body><h1>启程</h1><p>山川<em>入眼</em><br>日落</p>
       <script>脚本</script><style>样式</style><span hidden>密文</span><h1>归来</h1><p>灯火</p>
       <img src="file:///private.png" alt="夜景"><iframe src="https://invalid.test/">远端</iframe></body>`),
    },
    { name: '改过后缀.txt', format: 'docx', title: '行记', file: sampleDocx() },
  ])('$format 提取标题、段落和目录，文字可导出', async ({ name, format, title, file }) => {
    const book = await importAndReload(name, file)
    expect(book).toMatchObject({ format, title, chapterCount: 2 })
    if (format === 'docx') expect(book.author).toBe('微风')
    if (format === 'html') expect(book.warnings.length).toBeGreaterThan(0)
    const key = book.bookKey
    const params = `sourceId=__local__&url=${encodeURIComponent(key)}`
    const toc = await valueOf<ChapterEntry[]>(await api(`toc?${params}`))
    expect(toc.map((c) => c.name)).toEqual(['启程', '归来'])
    expect(await richText(key, 0)).toBe('山川入眼\n日落')
    expect((await navigation(key)).local).toEqual({ format, content: 'rich' })
    const second = await richText(key, 1)
    expect(second).toContain('灯火')
    if (format === 'html') expect(second).toContain('夜景')
    const exported = await (await api(`export?${params}&title=Book`)).text()
    expect(exported).toContain('山川入眼')
    expect(exported).toContain('灯火')
    expect(exported).not.toMatch(/脚本|样式|删除线索|密文|file:|https:|远端|<em>|\*\*/)
    await remove(key)
  })

  it('PDF 内容优先，文字层和扫描图共享页序，无文字页可读，资源只返回经渲染的图片', async () => {
    const book = await importAndReload('散页.txt', samplePdf())
    expect(book).toMatchObject({
      format: 'pdf',
      title: 'Paper Trails',
      author: 'Reader',
      chapterCount: 2,
      encoding: null,
    })
    expect(book.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'pdf-no-text' })]))
    expect((await navigation(book.bookKey)).local).toEqual({ format: 'pdf', content: 'pages', textLayer: 'some' })
    const first = await chapter(book.bookKey, 0)
    const scan = await chapter(book.bookKey, 1)
    expect(first).toMatchObject({ kind: 'text', text: 'Readable first page' })
    expect(scan).toMatchObject({ kind: 'text', text: '' })
    const urls: string[] = []
    for (const page of [first, scan]) {
      if (page.kind !== 'text' || !page.pdfPage) throw new Error('缺页图')
      const { width, height, resourceId } = page.pdfPage
      expect(width / height).toBeCloseTo(page === first ? 3 / 4 : 4 / 3)
      const url = server.base + resourceUrl(book.bookKey, resourceId)
      urls.push(url)
      const image = await fetch(url)
      if (!image.ok) throw new Error(await image.text())
      expect(image.headers.get('content-type')).toBe('image/png')
      expect(image.headers.get('x-content-type-options')).toBe('nosniff')
      const bytes = Buffer.from(await image.arrayBuffer())
      expect(bytes.length).toBe(Number(image.headers.get('content-length')))
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(bytes.readUInt32BE(16) / bytes.readUInt32BE(20)).toBeCloseTo(width / height)
    }
    expect(new Set(urls).size).toBe(2)
    for (const invalid of ['original.pdf', '../original.pdf', 'page-2', 'constructor']) {
      expect((await fetch(server.base + resourceUrl(book.bookKey, invalid))).status).toBe(404)
    }
    await remove(book.bookKey)
    for (const url of urls) expect((await fetch(url)).status).toBe(404)
  })

  it('纯扫描 PDF 不丢页，导入说明合并计数，末页在重载后能直接查看原图', async () => {
    const book = await importAndReload('扫描本.pdf', samplePdf(24))
    expect((await navigation(book.bookKey)).local).toEqual({ format: 'pdf', content: 'pages', textLayer: 'none' })
    expect(book.chapterCount).toBe(24)
    expect(book.warnings).toMatchObject([{ code: 'pdf-no-text' }])
    expect(book.warnings[0]?.message).toContain('24 页')
    const last = await chapter(book.bookKey, 23)
    if (last.kind !== 'text' || !last.pdfPage) throw new Error('扫描本缺末页')
    expect(last.text).toBe('')
    const url = server.base + resourceUrl(book.bookKey, last.pdfPage.resourceId)
    const image = await fetch(url)
    expect(image.status).toBe(200)
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(0)
    await remove(book.bookKey)
  })

  it.each([
    ['目录截断', cutEndOfCentralDirectory(sampleDocx()), /ZIP 归档/],
    ['正文损坏', breakCrc(sampleDocx(), 'word/document.xml'), /word\/document\.xml.*CRC/],
  ] as const)('DOCX %s时报告真正的归档问题，不误报为 EPUB', async (_, file, reason) => {
    const res = await upload('文档.docx', file)
    expect(res.status).toBe(400)
    const { message } = await errorOf(res)
    expect(message).toMatch(reason)
    expect(message).not.toContain('EPUB')
    expect(await valueOf(await api('shelf'))).toEqual([])
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })

  it('DOCX 保留强调、编号、表格、图片、书签和脚注，主序列只投影可见文字', async () => {
    const book = await importAndReload('渡船.docx', richDocx())
    const key = book.bookKey
    expect(book.chapterCount).toBe(1)
    const nav = await navigation(key)
    expect(nav.local).toEqual({ format: 'docx', content: 'rich' })
    expect(nav.chapters.map((c) => c.name)).toEqual(['渡口'])
    const content = await richChapter(key)
    const nodes = allNodes(content.nodes)
    const elements = nodes.filter((n) => n.kind === 'element')
    expect(elements.map((n) => n.tag)).toEqual(
      expect.arrayContaining(['strong', 'em', 'ol', 'ul', 'li', 'table', 'th', 'td']),
    )
    expect(elements.find((n) => n.tag === 'ol')).toMatchObject({ start: 3, children: [{ tag: 'li' }, { tag: 'li' }] })
    expect(elements.filter((n) => n.tag === 'td').some((n) => n.colSpan === 2)).toBe(true)
    expect(elements.filter((n) => n.tag === 'td').some((n) => n.rowSpan === 2)).toBe(true)
    const links = nodes.filter((n) => n.kind === 'link')
    expect(links.find((n) => n.role === 'normal')?.target).toEqual({ kind: 'chapter', index: 0, anchorId: null })
    const note = links.find((n) => n.role === 'noteref')
    if (note?.target.kind !== 'supplement') throw new Error('缺少补充文档引用')
    const supplement = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: key, documentId: note.target.documentId })),
    )
    if (supplement.kind !== 'rich') throw new Error('脚注应保留图文')
    expect(chapterContentToText(supplement)).toContain('仅脚注可见')
    expect(chapterContentToText(supplement)).not.toMatch(/分隔符|未引用/)
    expect(allNodes(supplement.nodes).find((n) => n.kind === 'link' && n.role === 'backlink')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: note.id },
    })
    for (const documentId of ['constructor', '../word/document.xml', content.documentId]) {
      expect((await api(queries.localDocument({ id: key, documentId }))).status).toBe(404)
    }
    const images = nodes.filter((n) => n.kind === 'image')
    expect(images).toMatchObject([{ alt: '航线', width: 2, height: 3 }])
    const image = images[0]
    if (!image) throw new Error('缺少内嵌图片')
    expect(Buffer.from(await (await fetch(server.base + resourceUrl(key, image.resourceId))).arrayBuffer())).toEqual(
      IMAGE_SAMPLES.png,
    )
    expect(book.warnings.map((w) => w.code)).toContain('docx-media')
    expect(JSON.stringify([content, book.warnings])).not.toMatch(/invalid\.test|media\/map|外部地址|旧字|移除|草稿/)
    const text = chapterContentToText(content)
    expect(splitParagraphs(text)).toEqual(
      expect.arrayContaining([
        '风向偏南。',
        '甲船',
        '救生圈',
        '乙船',
        '渡次\t时刻',
        '甲\t06:15',
        '06:30',
        '雨天停航',
        '损坏外图',
        '外链',
      ]),
    )
    const exported = await (await api(`export?sourceId=__local__&url=${encodeURIComponent(key)}&title=Book`)).text()
    expect(exported.match(/甲\t06:15/g)).toHaveLength(1)
    expect(exported).not.toMatch(/旧字|移除|草稿|仅脚注可见|未引用|https:/)
    await remove(key)
  })

  it.each([
    ['图片 CRC 损坏', breakCrc(richDocx(), 'word/media/map.png'), 'docx-media', false, true],
    ['脚注 XML 损坏', richDocx({ 'word/footnotes.xml': '<broken/>' }), 'docx-note', true, false],
    ['样式 CRC 损坏', breakCrc(richDocx(), 'word/styles.xml'), 'docx-styles', true, true],
    ['关系文件损坏', richDocx({ 'word/_rels/document.xml.rels': '<broken/>' }), 'docx-relationships', false, true],
    ['编号损坏', richDocx({ 'word/numbering.xml': '<broken/>' }), 'docx-numbering', true, true],
    [
      '关系越出包根',
      richDocx({
        'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="main" Target="../../outside.png" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/></Relationships>`,
      }),
      'docx-relationships',
      false,
      true,
    ],
  ] as const)('DOCX 的%s只影响对应部分，其他内容重启后仍可读', async (_case, data, issue, image, note) => {
    const book = await importAndReload('行程.docx', data)
    expect(book.warnings.map((w) => w.code)).toContain(issue)
    const first = await richChapter(book.bookKey)
    expect(chapterContentToText(first)).toContain('甲\t06:15')
    const nodes = allNodes(first.nodes)
    expect(nodes.some((n) => n.kind === 'image')).toBe(image)
    expect(nodes.some((n) => n.kind === 'link' && n.role === 'noteref')).toBe(note)
    expect(JSON.stringify([nodes, book.warnings])).not.toMatch(/outside\.png|invalid\.test/)
    await remove(book.bookKey)
  })

  it('DOCX 题名与书目重复时仍保留同段的无替代文字插图', async () => {
    const book = await importAndReload(
      '封面.docx',
      richDocx({
        'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>
          <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>
          <w:r><w:t>行记</w:t><w:drawing><a:blip r:embed="main"/></w:drawing></w:r></w:p>
          <w:p><w:r><w:t>出发</w:t></w:r></w:p></w:body></w:document>`,
      }),
    )
    const body = await richChapter(book.bookKey)
    expect(allNodes(body.nodes).filter((n) => n.kind === 'image')).toMatchObject([{ alt: '', width: 2, height: 3 }])
    expect(chapterContentToText(body)).toContain('出发')
  })

  it('DOCX 合并续格内无替代文字的图片在解析关系后仍可显示', async () => {
    const book = await importAndReload(
      '航线.docx',
      richDocx({
        'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>
          <w:tbl><w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>
          <w:p><w:r><w:t>渡口</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr>
          <w:p><w:r><w:drawing><a:blip r:embed="main"/></w:drawing></w:r></w:p>
          </w:tc></w:tr></w:tbl></w:body></w:document>`,
      }),
    )
    const content = await richChapter(book.bookKey)
    expect(allNodes(content.nodes).filter((n) => n.kind === 'image')).toMatchObject([{ alt: '', width: 2, height: 3 }])
    expect(chapterContentToText(content)).toBe('渡口\n[图片]')
    expect(book.warnings.map((w) => w.code)).toContain('docx-table')
  })

  it('DOCX 无法合并的单元格逐格保留，前后段落不受影响', async () => {
    const book = await importAndReload(
      '坏表格.docx',
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>表前</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="-1"/></w:tcPr><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      <w:p><w:r><w:t>表后</w:t></w:r></w:p></w:body></w:document>`),
    )
    expect(book.warnings.map((w) => w.code)).toContain('docx-table')
    expect(await richText(book.bookKey, 0)).toBe('表前\n甲\t乙\n表后')
    await remove(book.bookKey)
  })

  it('DOCX 可选书目信息损坏只影响书名与作者，并有导入说明', async () => {
    const book = await importAndReload('无元数据.docx', sampleDocx(undefined, '<broken/>'))
    expect(book).toMatchObject({ format: 'docx', title: '无元数据', chapterCount: 2 })
    expect(book.warnings).toHaveLength(1)
    await remove(book.bookKey)
  })

  it('DOCX 从样式表的名称、继承关系和大纲级别识别标题，段落显式正文级别优先', async () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const file = sampleDocx(
      `<w:document xmlns:w="${word}"><w:body>
        <w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>海边</w:t></w:r></w:p>
        <w:p><w:r><w:t>江上</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="1"/><w:outlineLvl w:val="9"/></w:pPr><w:r><w:t>续页</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="sub"/></w:pPr><w:r><w:t>山里</w:t></w:r></w:p>
        <w:p><w:r><w:t>远山</w:t></w:r></w:p>
      </w:body></w:document>`,
      undefined,
      `<w:styles xmlns:w="${word}">
        <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="sub"><w:basedOn w:val="base"/></w:style>
        <w:style w:type="paragraph" w:styleId="base"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
      </w:styles>`,
    )
    const book = await importAndReload('样式.docx', file)
    expect(book).toMatchObject({ chapterCount: 1, warnings: [] })
    const toc = await valueOf<ChapterEntry[]>(
      await api(`toc?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}`),
    )
    expect(toc.map((entry) => entry.name)).toEqual(['海边'])
    expect((await navigation(book.bookKey)).items).toMatchObject([{ label: '海边', children: [{ label: '山里' }] }])
    expect(await richText(book.bookKey, 0)).toBe('江上\n续页\n山里\n远山')
    await remove(book.bookKey)
  })

  it.each([
    ['损坏', '<broken/>'],
    [
      '循环继承',
      `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:styleId="a"><w:basedOn w:val="b"/></w:style>
      <w:style w:type="paragraph" w:styleId="b"><w:basedOn w:val="a"/></w:style>
    </w:styles>`,
    ],
  ])('DOCX 的%s样式只记导入说明，直接标注的标题和正文仍可读', async (_, styles) => {
    const book = await importAndReload('样式.docx', sampleDocx(undefined, undefined, styles))
    expect(book.chapterCount).toBe(2)
    expect(book.warnings).toMatchObject([{ code: 'docx-styles' }])
    expect(await richText(book.bookKey, 0)).toBe('山川入眼\n日落')
    await remove(book.bookKey)
  })

  it.each(['默认段落样式', '显式引用默认样式', '文档默认值', '默认字符样式'])(
    'DOCX %s 控制可见性，显式取消隐藏与不换行连字符可导出',
    async (mode) => {
      const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
      const type = mode === '默认字符样式' ? 'character' : 'paragraph'
      const hide = '<w:rPr><w:vanish/></w:rPr>'
      const styles =
        mode === '文档默认值'
          ? `<w:docDefaults><w:rPrDefault>${hide}</w:rPrDefault></w:docDefaults>`
          : `<w:style w:type="${type}" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>${hide}</w:style>`
      const pStyle = mode === '显式引用默认样式' ? '<w:pPr><w:pStyle w:val="Normal"/></w:pPr>' : ''
      const file = sampleDocx(
        `<w:document xmlns:w="${word}"><w:body>
        <w:p>${pStyle}<w:r><w:t>隐藏草稿</w:t></w:r></w:p>
        <w:p>${pStyle}<w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>编号</w:t><w:noBreakHyphen/><w:t>123</w:t></w:r></w:p>
      </w:body></w:document>`,
        undefined,
        `<w:styles xmlns:w="${word}">${styles}</w:styles>`,
      )
      const book = await importAndReload('文稿.docx', file)
      expect(await richText(book.bookKey, 0)).toBe('编号\u2011123')
      const exported = await (
        await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
      ).text()
      expect(exported.trim()).toBe('编号\u2011123')
      await remove(book.bookKey)
    },
  )

  it('DOCX 隐藏属性尊重显式关闭，跳过真正隐藏的文字', async () => {
    const file =
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>
      <w:r><w:rPr><w:vanish/></w:rPr><w:t>不显示</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>看</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>得</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t>见</w:t></w:r>
    </w:p></w:body></w:document>`)
    const book = await importAndReload('可见.docx', file)
    expect(await richText(book.bookKey, 0)).toBe('看得见')
    await remove(book.bookKey)
  })

  it('DOCX 的字符和段落样式可继承隐藏属性，直接取消隐藏的文字仍可导出', async () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const file = sampleDocx(
      `<w:document xmlns:w="${word}"><w:body>
        <w:p><w:r><w:rPr><w:rStyle w:val="draft"/></w:rPr><w:t>草稿</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="draft"/><w:vanish w:val="off"/></w:rPr><w:t>公开</w:t></w:r>
          <w:r><w:t>正文</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="hiddenParagraph"/></w:pPr><w:r><w:t>内部备注</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="revealChar"/></w:rPr><w:t>露面</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="visibleChild"/></w:pPr><w:r><w:t>解禁段</w:t></w:r></w:p>
        <w:p><w:r><w:drawing><w:txbxContent>
          <w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>框内草稿</w:t></w:r>
            <w:r><w:rPr><w:rStyle w:val="draft"/></w:rPr><w:t>框内备注</w:t></w:r>
            <w:r><w:t>旁注</w:t></w:r></w:p>
          <w:p><w:pPr><w:pStyle w:val="hiddenParagraph"/></w:pPr><w:r><w:t>内部备注</w:t></w:r>
            <w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t>可见</w:t></w:r></w:p>
        </w:txbxContent></w:drawing><w:t>接正文</w:t></w:r></w:p>
      </w:body></w:document>`,
      undefined,
      `<w:styles xmlns:w="${word}">
        <w:style w:type="character" w:styleId="draft"><w:basedOn w:val="hidden"/></w:style>
        <w:style w:type="character" w:styleId="hidden"><w:rPr><w:vanish/></w:rPr></w:style>
        <w:style w:type="character" w:styleId="revealChar"><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>
        <w:style w:type="paragraph" w:styleId="hiddenParagraph"><w:rPr><w:vanish/><w:b/></w:rPr></w:style>
        <w:style w:type="paragraph" w:styleId="visibleChild"><w:basedOn w:val="hiddenParagraph"/><w:rPr><w:vanish w:val="0"/><w:b w:val="0"/></w:rPr></w:style>
      </w:styles>`,
    )
    const book = await importAndReload('批注.docx', file)
    expect(await richText(book.bookKey, 0)).toBe('公开正文\n露面\n解禁段\n接正文\n旁注\n可见')
    const ch = await richChapter(book.bookKey, 0)
    const boldTexts = allNodes(ch.nodes)
      .filter((n) => n.kind === 'element' && n.tag === 'strong')
      .map((n) => chapterContentToText({ kind: 'rich', documentId: '', nodes: [n] }))
    expect(boldTexts).toEqual(['露面'])
    const exported = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
    ).text()
    expect(exported).toContain('公开正文')
    expect(exported).toContain('露面')
    expect(exported).toContain('解禁段')
    expect(exported).not.toMatch(/草稿|内部备注|框内备注/)
    await remove(book.bookKey)
  })

  it('DOCX 识别不同前缀的严格命名空间，绘图只取替代文字，修订前的文字与样式不生效', async () => {
    const file = sampleDocx(`<m:document xmlns:m="http://purl.oclc.org/ooxml/wordprocessingml/main"
      xmlns:wp="http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing"><m:body>
      <m:p><m:pPr><m:pStyle m:val="Heading1"/></m:pPr><m:r><m:t>远方</m:t></m:r></m:p>
      <m:p><m:pPr><m:pPrChange><m:pPr><m:pStyle m:val="Heading2"/></m:pPr></m:pPrChange></m:pPr>
        <m:del><m:r><m:t>旧稿</m:t></m:r></m:del>
        <m:r><m:t>山海</m:t><m:tab/><m:drawing><wp:inline><wp:docPr id="1" name="图" descr="落日"/></wp:inline></m:drawing>
        <m:br/><m:t><![CDATA[潮声 & 夜色]]></m:t></m:r></m:p>
      </m:body></m:document>`)
    const book = await importAndReload('远方.docx', file)
    expect(book.chapterCount).toBe(1)
    expect(book.warnings).toMatchObject([{ code: 'docx-media' }])
    expect(await richText(book.bookKey, 0)).toBe('山海 落日\n潮声 & 夜色')
    await remove(book.bookKey)
  })

  it.each([
    [
      '书稿.md',
      Buffer.from('---\r\ntitle: "行记"\r\nauthor: [微风, 晴空]\r\nlang: zh-CN\r\n---\r\n# 启程\n\n山川入眼'),
      '微风、晴空',
    ],
    [
      '书稿.htm',
      Buffer.from(
        '<title>行记</title><meta name="author" content="微风"><header><h1 class="title">行记</h1><p class="author">微风</p></header><h1>启程</h1><p>山川入眼</p>',
      ),
      '微风',
    ],
    [
      '书稿.docx',
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>行记</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Author"/></w:pPr><w:r><w:rPr><w:i/></w:rPr><w:t>微风</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>启程</w:t></w:r></w:p>
      <w:p><w:r><w:t>山川入眼</w:t></w:r></w:p></w:body></w:document>`),
      '微风',
    ],
  ] as const)('%s 保留书目信息且不把扉页重复列为章节', async (name, file, author) => {
    const book = await importAndReload(name, file)
    expect(book).toMatchObject({ title: '行记', author, chapterCount: 1 })
    expect(await richText(book.bookKey, 0)).toBe('山川入眼')
    await remove(book.bookKey)
  })

  it.each([
    ['渡口.md', '第一章 夏日\n第一班。\n第二班。\n第二章 秋日\n晚班。'],
    ['渡口.html', '<p>第一章 夏日<br>第一班。<br><strong>第二班。</strong><br>第二章 秋日<br>晚班。</p>'],
  ])('%s 的硬换行既能分章也能从行首起听', async (name, source) => {
    const book = await importAndReload(name, Buffer.from(source))
    const toc = (await navigation(book.bookKey)).chapters
    expect(toc.map((c) => c.name)).toEqual(['第一章 夏日', '第二章 秋日'])
    const first = await richChapter(book.bookKey)
    expect(chapterContentToText(first)).toBe('第一班。\n第二班。')
    expect([...playUnitStartsByNode(chapterContentLines(first)).values()]).toEqual([0, 1])
    expect(await richText(book.bookKey, 1)).toBe('晚班。')
    await remove(book.bookKey)
  })

  it.each([
    [
      '回扉页.html',
      Buffer.from(
        '<title>行记</title><h1 id="front" class="title">行记</h1><p>渡口</p><p><a href="#front">回书首</a></p>',
      ),
    ],
    [
      '回扉页.docx',
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:bookmarkStart w:name="front"/><w:r><w:t>行记</w:t></w:r></w:p>
      <w:p><w:r><w:t>渡口</w:t></w:r></w:p><w:p><w:hyperlink w:anchor="front"><w:r><w:t>回书首</w:t></w:r></w:hyperlink></w:p>
      </w:body></w:document>`),
    ],
  ] as const)('%s 省略重复扉页后仍可跳回书首', async (name, file) => {
    const book = await importAndReload(name, file)
    const content = await richChapter(book.bookKey)
    expect(chapterContentToText(content)).toBe('渡口\n回书首')
    expect(allNodes(content.nodes).find((node) => node.kind === 'link')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: null },
    })
    expect(book.warnings.map((w) => w.code)).not.toContain('document-link')
  })

  it('同一类导入说明保留不同原因和各自真实的处数', async () => {
    const book = await importAndReload(
      '图注.html',
      Buffer.from('<p>渡口<img alt="北"/><img alt="南"/><img src="missing.png" alt="东"/></p>'),
    )
    const images = book.warnings.filter((w) => w.code === 'markup-image')
    expect(images).toHaveLength(2)
    expect(images.map((w) => w.message)).toEqual(
      expect.arrayContaining([expect.stringMatching(/缺少内容.*2 处/), expect.stringMatching(/未随原件提供/)]),
    )
  })

  it('引用、列表和单元格中的硬换行各有可定位听书段，保留外层结构', async () => {
    const book = await importAndReload(
      '层次.html',
      Buffer.from(`<blockquote><p>甲板<br>海面</p></blockquote>
      <ol><li><em>南岸<br>北岸</em></li></ol>
      <table><tr><td>早班<br>晚班</td><td>渡船</td></tr></table><p>回家</p>`),
    )
    const content = await richChapter(book.bookKey)
    const lines = chapterContentLines(content)
    expect(lines.map((l) => l.text)).toEqual(['甲板', '海面', '南岸', '北岸', '早班', '晚班\t渡船', '回家'])
    expect([...playUnitStartsByNode(lines).values()]).toEqual([0, 1, 2, 3, 4, 5, 6])
    const nodes = allNodes(content.nodes)
    for (const tag of ['blockquote', 'li', 'tr']) {
      expect(nodes.filter((n) => n.kind === 'element' && n.tag === tag)).toHaveLength(1)
    }
    expect(nodes.filter((n) => n.kind === 'element' && n.tag === 'em')).toHaveLength(2)
    const ids = nodes.flatMap((n) => (n.kind === 'text' ? [] : [n.id]))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each([
    ['强调.md', Buffer.from('**甲板。  \n海面。**\n\n岸边。')],
    ['内链.html', Buffer.from('<p><a href="#port"><strong>甲板。<br>海面。</strong></a></p><p id="port">岸边。</p>')],
    [
      '加粗.docx',
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>甲板。</w:t><w:br/><w:t>海面。</w:t></w:r></w:p>
      <w:p><w:r><w:t>岸边。</w:t></w:r></w:p></w:body></w:document>`),
    ],
  ] as const)('%s 在行内样式中换行，保留起听位置、强调和内链目标', async (name, bytes) => {
    const book = await importAndReload(name, bytes)
    const first = await richChapter(book.bookKey)
    const lines = chapterContentLines(first)
    expect(lines.map((l) => l.text)).toEqual(['甲板。', '海面。', '岸边。'])
    expect([...playUnitStartsByNode(lines).values()]).toEqual([0, 1, 2])
    const nodes = allNodes(first.nodes)
    const ids = nodes.flatMap((n) => (n.kind === 'text' ? [] : [n.id]))
    expect(new Set(ids).size).toBe(ids.length)
    expect(nodes.filter((n) => n.kind === 'element' && n.tag === 'strong')).toHaveLength(2)
    if (name.endsWith('.html')) {
      const targets = nodes.flatMap((n) => (n.kind === 'link' ? [n.target] : []))
      const target = { kind: 'chapter', index: 0, anchorId: lines[2]?.nodeId }
      expect(targets).toEqual([target, target])
    }
    await remove(book.bookKey)
  })

  it.each([
    ['<hr><h1>启程</h1><p>风停</p>', '启程'],
    ['<h1>江面</h1><hr><h1>启程</h1><p>风停</p>', '江面 · 启程'],
  ])('前导或相邻标题间的分隔线不单独占章 %s', async (source, title) => {
    const book = await importAndReload('船.html', Buffer.from(source))
    expect((await navigation(book.bookKey)).chapters.map((c) => c.name)).toEqual([title])
    expect(await richText(book.bookKey, 0)).toBe('风停')
    await remove(book.bookKey)
  })

  it('HTML 术语与释义分行，空容器锚点落在后续正文', async () => {
    const book = await importAndReload(
      '船.html',
      Buffer.from(
        '<h1>船</h1><p><a href="#main">跳转</a></p><div id="main"></div><h1>班次</h1><dl><dt>时间</dt><dd>上午</dd><dt>场次</dt><dd>第一场</dd></dl>',
      ),
    )
    const first = await richChapter(book.bookKey)
    expect(allNodes(first.nodes).find((n) => n.kind === 'link')).toMatchObject({
      target: { kind: 'chapter', index: 1, anchorId: null },
    })
    expect(await richText(book.bookKey, 1)).toBe('时间\n上午\n场次\n第一场')
    await remove(book.bookKey)
  })

  it('加粗的 DOCX 总标题仍可认书名并按下一级分章，标题内强调保留', async () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const p = (label: string, style = 'Normal') =>
      `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${label}</w:t></w:r></w:p>`
    const doc = sampleDocx(
      `<w:document xmlns:w="${word}"><w:body>${p('江海', 'Heading1')}${p('上篇', 'Heading2')}${p('潮起')}${p('下篇', 'Heading2')}${p('潮落')}</w:body></w:document>`,
      '<properties/>',
      `<w:styles xmlns:w="${word}">${['Heading1', 'Heading2'].map((id) => `<w:style w:type="paragraph" w:styleId="${id}"><w:rPr><w:b/></w:rPr></w:style>`).join('')}</w:styles>`,
    )
    const book = await importAndReload('笔记.docx', doc)
    expect(book.title).toBe('江海')
    expect((await navigation(book.bookKey)).chapters.map((c) => c.name)).toEqual(['上篇', '下篇'])
    const first = await richChapter(book.bookKey)
    expect(first.titleInBody).toBe(true)
    expect(allNodes(first.nodes).some((n) => n.kind === 'element' && n.tag === 'strong')).toBe(true)
    await remove(book.bookKey)
  })

  it('DOCX 续列表编号越出安全整数后可读，损坏只影响编号', async () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="7"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
    const book = await importAndReload(
      '列表.docx',
      richDocx({
        'word/document.xml': `<w:document xmlns:w="${word}"><w:body>${item('第一项')}<w:p><w:r><w:t>说明</w:t></w:r></w:p>${item('第二项')}</w:body></w:document>`,
        'word/numbering.xml': `<w:numbering xmlns:w="${word}"><w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="9007199254740991"/><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="7"><w:abstractNumId w:val="3"/></w:num></w:numbering>`,
      }),
    )
    expect(await richText(book.bookKey, 0)).toBe('第一项\n说明\n第二项')
    expect(book.warnings.map((w) => w.code)).toContain('docx-numbering')
    await remove(book.bookKey)
  })

  it('Markdown 普通分隔线之间的正文不能当书目移除', async () => {
    const book = await importAndReload('夜色.md', Buffer.from('---\n\n海潮落下\n\n---\n\n海潮又起'))
    expect(book.title).toBe('夜色')
    expect(await richText(book.bookKey, 0)).toBe('海潮落下\n海潮又起')
    await remove(book.bookKey)
  })

  it('卷名紧接章名时保留两级标题，目录里没有只含重复标题的空章', async () => {
    const book = await importAndReload(
      '行记.html',
      Buffer.from('<title>行记</title><h1>卷一</h1><h2>山间</h2><p>日出</p><h1>卷二</h1><h2>海边</h2><p>潮落</p>'),
    )
    const params = `sourceId=__local__&url=${encodeURIComponent(book.bookKey)}`
    const toc = await valueOf<ChapterEntry[]>(await api(`toc?${params}`))
    expect(toc.map((c) => c.name)).toEqual(['卷一', '卷二'])
    expect((await navigation(book.bookKey)).items).toMatchObject([
      { label: '卷一', children: [{ label: '山间' }] },
      { label: '卷二', children: [{ label: '海边' }] },
    ])
    expect(await richText(book.bookKey, 0)).toBe('山间\n日出')
    expect(await richText(book.bookKey, 1)).toBe('海边\n潮落')
    await remove(book.bookKey)
  })

  it('总标题下探一级分章，嵌套标题与锚点归属对应章，表格和代码中的章名不切章', async () => {
    const file =
      Buffer.from(`<h1>江海</h1><h2>上篇</h2><blockquote>第一章<code>代码</code></blockquote><h3>内港</h3><h4>闸门</h4>
      <a name="bottom"></a><h2>下篇</h2><pre><code>第二章\n  代码</code></pre><p><a href="#bottom">下篇开头</a></p>`)
    const book = await importAndReload('章节.html', file)
    expect(book).toMatchObject({ chapterCount: 2, title: '江海' })
    const nav = await navigation(book.bookKey)
    expect(nav.items).toMatchObject([
      { label: '上篇', children: [{ label: '内港', children: [{ label: '闸门' }] }] },
      { label: '下篇', children: [] },
    ])
    const lower = await richChapter(book.bookKey, 1)
    expect(allNodes(lower.nodes).find((n) => n.kind === 'link')).toMatchObject({
      target: { kind: 'chapter', index: 1, anchorId: null },
    })
    expect(chapterContentToText(lower)).toContain('第二章\n  代码')
    await remove(book.bookKey)
  })

  it('超大单块分段留痕，重启后逐章可读且不截断代理对', async () => {
    const text = '风📚'.repeat(320000)
    const book = await importAndReload('大段.html', Buffer.from(`<p>${text}</p>`))
    expect(book.chapterCount).toBeGreaterThan(1)
    expect(book.warnings.map((w) => w.code)).toContain('document-block-size')
    const parts = []
    for (let i = 0; i < book.chapterCount; i++) parts.push(await richText(book.bookKey, i))
    expect(parts.every((s) => s.isWellFormed())).toBe(true)
    expect(parts.join('') === text).toBe(true)
    await remove(book.bookKey)
  })

  it('相邻章名和文末孤标题不生成空白章', async () => {
    const book = await importAndReload(
      '上篇.html',
      Buffer.from('<h1>卷一</h1><h1>启程</h1><p>初晴</p><h1>未完待续</h1>'),
    )
    expect(book.chapterCount).toBe(1)
    const nav = await navigation(book.bookKey)
    expect(nav.chapters[0]?.name).toMatch(/卷一.*启程/)
    expect(await richText(book.bookKey, 0)).toBe('初晴\n未完待续')
    await remove(book.bookKey)
  })

  it('整篇只有标题时仍有正文', async () => {
    const only = await importAndReload('题目.md', Buffer.from('# 山\n\n# 海'))
    expect(only.chapterCount).toBe(1)
    expect(await richText(only.bookKey, 0)).toBe('山\n海')
    await remove(only.bookKey)
  })

  it('预格式正文保留硬换行，超长的章名候选不吞掉正文', async () => {
    const long = '第三章' + '字'.repeat(600)
    const book = await importAndReload(
      '预格式.html',
      Buffer.from(`<pre>第一章\n正文\n第二章\n归途的片段\n${long}</pre>`),
    )
    expect(book.chapterCount).toBe(2)
    expect(await richText(book.bookKey, 0)).toBe('正文')
    expect(await richText(book.bookKey, 1)).toBe(`归途的片段\n${long}`)
    await remove(book.bookKey)
  })

  it('多栏 PDF 按栏重排正文并保留页眉页脚与紧凑表格，导入说明点名多栏页码', async () => {
    const book = await importAndReload('双栏报.pdf', multiColumnPdf())
    expect(book).toMatchObject({ format: 'pdf', title: 'Multi Column Gazette', author: 'Editor', chapterCount: 3 })
    const layoutWarn = book.warnings.find((w) => w.code === 'pdf-layout')
    expect(layoutWarn?.message).toMatch(/1 页.*页码 1/)
    const page1 = await chapter(book.bookKey, 0)
    if (page1.kind !== 'text') throw new Error('期望文字层')
    expect(page1.text.split('\n')).toEqual([
      'Harbor Chronicle Full Width Annual Overview Report',
      'Left column opening line for harbor',
      'Left column second line continues text',
      'Left column second paragraph after break',
      'Right column opening line for ocean',
      'Right column second line continues text',
      'Right column second paragraph after break',
      'Published across full width footer by Harbor Press Office',
    ])
    const page2 = await chapter(book.bookKey, 1)
    if (page2.kind !== 'text') throw new Error('期望文字层')
    expect(page2.text).toBe('Item\tCost\nTea\t12\nMap\t20')
    const page3 = await chapter(book.bookKey, 2)
    if (page3.kind !== 'text') throw new Error('期望文字层')
    expect(page3.text).toContain('Rotated page first line')
    expect(page3.text).toContain('Rotated page second line')
    await remove(book.bookKey)
  })

  it('Markdown 只改写正文引用，缩进代码、引用中的围栏、转义与跨行代码保持原文', async () => {
    const file = Buffer.from(
      [
        '实注[^a]',
        '',
        '    缩进[^a]',
        '',
        '> ```',
        '> 围栏[^a]',
        '> ```',
        '',
        '转义\\[^a]',
        '[^a]: 注释',
        '',
        '`跨行',
        '示例[^a]`',
      ].join('\n'),
    )
    const book = await importAndReload('代码.md', file)
    const body = await richChapter(book.bookKey)
    expect(chapterContentToText(body).split('\n').filter(Boolean)).toEqual([
      '实注[1]',
      '缩进[^a]',
      '围栏[^a]',
      '转义[^a]',
      '跨行 示例[^a]',
    ])
    expect(allNodes(body.nodes).filter((n) => n.kind === 'link')).toHaveLength(1)
    await remove(book.bookKey)
  })

  it('Markdown 单条脚注过深只降级该引用，正文和另一条脚注仍然可读', async () => {
    const deep = '<span>'.repeat(130) + '过深' + '</span>'.repeat(130)
    const file = Buffer.from(`正文[^a]和后文[^b]\n\n[^a]: ${deep}\n\n[^b]: 完好`)
    const book = await importAndReload('注释.md', file)
    expect(book.warnings.map((w) => w.code)).toContain('markup-note')
    const body = await richChapter(book.bookKey)
    expect(chapterContentToText(body)).toBe('正文[1]和后文[2]')
    const notes = allNodes(body.nodes).filter((n) => n.kind === 'link')
    expect(notes).toHaveLength(1)
    const ref = notes[0]
    if (ref?.kind !== 'link' || ref.target.kind !== 'supplement') throw new Error('缺少脚注')
    const note = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: book.bookKey, documentId: ref.target.documentId })),
    )
    expect(chapterContentToText(note)).toContain('完好')
    await remove(book.bookKey)
  })

  it('Markdown 支持多段脚注与跨章回链，代码内标记不误改，空脚注降级留痕并兼容带参内嵌图', async () => {
    const png = IMAGE_SAMPLES.png.toString('base64')
    const file = Buffer.from(
      [
        '# 航行日志',
        '',
        '风起时起锚[^wind]，代码里写 `[^wind]` 不应替换，未定义标记[^missing]原样保留。',
        '',
        '```md',
        '[^wind]: 代码块里的定义不应抽走',
        '```',
        '',
        '```inline``` 后面的脚注[^after]仍可解析。',
        '',
        '空脚注测试[^empty]。',
        '',
        '| 项目 | 说明 |',
        '| --- | --- |',
        '| **主帆** | 第一行<br>第二行 |',
        '| `锚链` | [回章首](#航行日志) |',
        '',
        `![海图](data:image/png;charset=utf-8;base64,${png})`,
        '',
        '# 靠岸',
        '',
        '再次引用同一条脚注[^wind]。',
        '',
        '[^wind]: 东北风三级，适合出港。',
        '',
        '    续段说明：夜间转弱，参见[靠岸](#靠岸)。',
        '',
        '[^after]: 行首内联反引号不锁死后续脚注<img alt="缺源图">。',
        '',
        '[^empty]:   ',
        '',
        '[^unused]: 未被引用的脚注不进入正文导出。',
      ].join('\n'),
    )
    const book = await importAndReload('日志.md', file)
    expect(book.chapterCount).toBe(2)
    expect(book.warnings.map((w) => w.code)).toContain('markup-note')
    expect(book.warnings.map((w) => w.code)).toContain('markup-image')
    const ch0 = await richChapter(book.bookKey, 0)
    const ch1 = await richChapter(book.bookKey, 1)
    const ch0Text = chapterContentToText(ch0)
    expect(ch0Text).toContain('代码里写 [^wind] 不应替换')
    expect(ch0Text).toContain('未定义标记[^missing]原样保留')
    expect(ch0Text).toContain('[^wind]: 代码块里的定义不应抽走')
    expect(ch0Text).not.toContain('东北风三级')
    expect(ch0Text).not.toContain('行首内联反引号不锁死后续脚注')
    expect(ch0Text).not.toContain('未被引用的脚注')
    expect(allNodes(ch0.nodes).filter((n) => n.kind === 'image')).toMatchObject([{ alt: '海图', width: 2, height: 3 }])
    const ch0Noterefs = allNodes(ch0.nodes).filter((n) => n.kind === 'link' && n.role === 'noteref')
    expect(ch0Noterefs).toHaveLength(2)
    const ref0 = ch0Noterefs[0]
    if (ref0?.kind !== 'link' || ref0.target.kind !== 'supplement') throw new Error('缺少脚注补充文档链接')
    const ref1 = ch0Noterefs[1]
    if (ref1?.kind !== 'link' || ref1.target.kind !== 'supplement') throw new Error('缺少行首内联代码后的脚注链接')
    const afterSupplement = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: book.bookKey, documentId: ref1.target.documentId })),
    )
    if (afterSupplement.kind !== 'rich') throw new Error('脚注应保留图文')
    expect(chapterContentToText(afterSupplement)).toContain('行首内联反引号不锁死后续脚注')
    const ch1Noteref = allNodes(ch1.nodes).find((n) => n.kind === 'link' && n.role === 'noteref')
    expect(ch1Noteref).toMatchObject({ target: ref0.target })
    const supplement = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: book.bookKey, documentId: ref0.target.documentId })),
    )
    if (supplement.kind !== 'rich') throw new Error('脚注应保留图文')
    expect(chapterContentToText(supplement)).toContain('东北风三级，适合出港。')
    expect(chapterContentToText(supplement)).toContain('续段说明：夜间转弱，参见靠岸。')
    const backlink = allNodes(supplement.nodes).find((n) => n.kind === 'link' && n.role === 'backlink')
    expect(backlink).toMatchObject({ target: { kind: 'chapter', index: 0, anchorId: ref0.id } })
    const toCh1 = allNodes(supplement.nodes).find((n) => n.kind === 'link' && n.role === 'normal')
    expect(toCh1).toMatchObject({ target: { kind: 'chapter', index: 1, anchorId: null } })
    const exported = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
    ).text()
    expect(exported).not.toContain('东北风三级')
    expect(exported).not.toContain('未被引用的脚注')
    await remove(book.bookKey)
  })

  it('HTML 复杂表格、DPUB-ARIA/GFM 脚注与 picture 响应式图不误报活动内容', async () => {
    const png = IMAGE_SAMPLES.png.toString('base64')
    const file = Buffer.from(`<!doctype html><title>海港年鉴</title><body>
      <h1>总览</h1>
      <p>参见<a id="r1" role="doc-noteref" href="#fn1">[1]</a>与<a id="r2" data-footnote-ref href="#fn2">[2]</a></p>
      <picture>
        <source srcset="harbor.webp" type="image/webp">
        <img src="data:image/png;charset=utf-8;base64,${png}" alt="港区图">
      </picture>
      <table>
        <caption>年度班次表</caption>
        <thead><tr><th colspan="2">航线</th><th>备注</th></tr></thead>
        <tbody>
          <tr><td rowspan="2">北线</td><td>早班</td><td><table><tr><td>甲</td><td>乙</td></tr></table></td></tr>
          <tr><td colspan="99999">晚班</td><td>准点</td></tr>
        </tbody>
        <tfoot><tr><td colspan="3">统计截止年底</td></tr></tfoot>
      </table>
      <p id="fn1">第一条说明 <a role="doc-backlink" href="#r1">↩</a></p>
      <p id="fn2">第二条说明 <a data-footnote-backref href="#r2">↩</a></p>
    </body>`)
    const book = await importAndReload('年鉴.html', file)
    expect(book.warnings).toEqual([])
    const content = await richChapter(book.bookKey, 0)
    const nodes = allNodes(content.nodes)
    expect(nodes.filter((n) => n.kind === 'image')).toMatchObject([{ alt: '港区图', width: 2, height: 3 }])
    const links = nodes.filter((n) => n.kind === 'link')
    expect(links.filter((l) => l.role === 'noteref')).toHaveLength(2)
    expect(links.filter((l) => l.role === 'backlink')).toHaveLength(2)
    const cells = nodes.filter(
      (n): n is Extract<ContentNode, { kind: 'element' }> => n.kind === 'element' && (n.tag === 'td' || n.tag === 'th'),
    )
    expect(cells.some((c) => c.colSpan === 99999)).toBe(false)
    expect(cells.some((c) => c.rowSpan === 2)).toBe(true)
    const text = chapterContentToText(content)
    expect(text).toContain('年度班次表')
    expect(text).toContain('北线\t早班\t甲\t乙')
    expect(text).toContain('统计截止年底')
    await remove(book.bookKey)
  })

  it('DOCX 复杂表格、脚注与尾注并存、组合双图、文本框、图表与公式均按规则保留或降级留痕', async () => {
    const book = await importAndReload('海图考.docx', complexDocx())
    const codes = book.warnings.map((w) => w.code)
    expect(codes).toEqual(expect.arrayContaining(['docx-textbox', 'docx-math', 'docx-media', 'docx-table']))
    const content = await richChapter(book.bookKey, 0)
    const nodes = allNodes(content.nodes)
    const text = chapterContentToText(content)
    expect(text).toContain('航速公式 v=d/t')
    expect(text).toContain('文本框第一段')
    expect(text).toContain('文本框第二段')
    expect(text).toContain('潮汐折线图')
    expect(text).toContain('内格甲\t内格乙')
    expect(text).toContain('缩进格一\t缩进格二')
    // 组合双图都保留，且 descr="" 回退到 title
    const images = nodes.filter((n) => n.kind === 'image')
    expect(images).toMatchObject([
      { alt: '左图', width: 2, height: 3 },
      { alt: '右图', width: 2, height: 3 },
    ])
    // 二维合并格合并成 rowSpan=2 & colSpan=2
    const mergedCell = nodes.find((n) => n.kind === 'element' && n.tag === 'td' && n.rowSpan === 2 && n.colSpan === 2)
    expect(mergedCell).toBeDefined()
    // 同编号的脚注(1)与尾注(1)互不冲突，各自指向独立补充文档；脚注内跨部件书签可回正文顶
    const noterefs = nodes.filter(
      (n): n is Extract<ContentNode, { kind: 'link' }> => n.kind === 'link' && n.role === 'noteref',
    )
    expect(noterefs).toHaveLength(2)
    const [fnRef, enRef] = noterefs
    if (fnRef?.target.kind !== 'supplement' || enRef?.target.kind !== 'supplement') throw new Error('缺少注释补充文档')
    expect(fnRef.target.documentId).not.toBe(enRef.target.documentId)
    const fnDoc = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: book.bookKey, documentId: fnRef.target.documentId })),
    )
    const enDoc = await valueOf<ChapterContent>(
      await api(queries.localDocument({ id: book.bookKey, documentId: enRef.target.documentId })),
    )
    if (fnDoc.kind !== 'rich' || enDoc.kind !== 'rich') throw new Error('注释应保留图文')
    expect(chapterContentToText(fnDoc)).toContain('脚注正文')
    expect(chapterContentToText(enDoc)).toContain('尾注正文内容')
    expect(allNodes(fnDoc.nodes).find((n) => n.kind === 'link' && n.role === 'normal')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: null },
    })
    expect(allNodes(enDoc.nodes).find((n) => n.kind === 'link' && n.role === 'backlink')).toMatchObject({
      target: { kind: 'chapter', index: 0, anchorId: enRef.id },
    })
    await remove(book.bookKey)
  })

  it('DOCX 尾注 XML 损坏时仅尾注降级并留痕，脚注与正文不受影响', async () => {
    const book = await importAndReload('坏尾注.docx', complexDocx({ 'word/endnotes.xml': '<broken/>' }))
    expect(book.warnings.some((w) => w.code === 'docx-note' && w.message.includes('尾注'))).toBe(true)
    const content = await richChapter(book.bookKey, 0)
    const noterefs = allNodes(content.nodes).filter((n) => n.kind === 'link' && n.role === 'noteref')
    expect(noterefs).toHaveLength(1)
    expect(chapterContentToText(content)).toContain('[2]')
    await remove(book.bookKey)
  })

  it.each([
    ['假.pdf', Buffer.from('plain text')],
    ['残缺.pdf', Buffer.from('%PDF-1.7\ntruncated')],
    ['假.docx', Buffer.from('plain text')],
    [
      '截断.docx',
      sampleDocx(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>残篇',
      ),
    ],
    [
      '伪装.docx',
      sampleDocx('<s:document xmlns:s="urn:other"><s:body><s:p><s:r><s:t>无关</s:t></s:r></s:p></s:body></s:document>'),
    ],
    ['坏.docx', sampleDocx('<!DOCTYPE doc [<!ENTITY x SYSTEM "file:///etc/passwd">]><doc>&x;</doc>')],
    ['空白.html', Buffer.from('<script>no()</script><style>.hidden{}</style>')],
    ['空白.md', Buffer.from('  \n\n')],
  ] as const)('拒绝 %s，无残留也不回退到 TXT', async (name, file) => {
    const res = await upload(name, file)
    expect(res.status).toBe(400)
    expect((await errorOf(res)).message).toMatch(/PDF|DOCX|可读|空白|正文/)
    expect(await valueOf(await api('shelf'))).toEqual([])
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })
})
