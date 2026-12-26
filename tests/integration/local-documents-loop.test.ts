import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { resourceUrl } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  ChapterEntry,
  LocalImportResponse,
  LocalImportWarning,
  ShelfEntry,
} from '@dsh-novel/shared/wire.js'
import { breakCrc, cutEndOfCentralDirectory } from '../fixtures/epub.js'
import { sampleDocx, samplePdf } from '../fixtures/local-documents.js'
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
  it.each([
    {
      name: '山海.MARKDOWN',
      format: 'markdown',
      title: '山海',
      file: Buffer.from('# 启程\n\n山川**入眼**\n\n[日落](https://invalid.test/)\n\n## 归来\n\n- 灯火'),
    },
    {
      name: '旅行.htm',
      format: 'html',
      title: '山海',
      file: Buffer.from(`<!doctype html><title>山海</title><body><h1>启程</h1><p>山川<em>入眼</em><br>日落</p>
       <script>脚本</script><style>样式</style><span hidden>密文</span><h2>归来</h2><p>灯火</p>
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
    expect(await chapter(key, 0)).toEqual({ kind: 'text', text: '山川入眼\n日落' })
    const second = await chapter(key, 1)
    if (second.kind !== 'text') throw new Error('期望文档文字面')
    expect(second.text).toContain('灯火')
    if (format === 'html') expect(second.text).toContain('夜景')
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
    expect(book).toMatchObject({ chapterCount: 2, warnings: [] })
    const toc = await valueOf<ChapterEntry[]>(
      await api(`toc?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}`),
    )
    expect(toc.map((entry) => entry.name)).toEqual(['海边', '山里'])
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '江上\n续页' })
    expect(await chapter(book.bookKey, 1)).toEqual({ kind: 'text', text: '远山' })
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
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '山川入眼\n日落' })
    await remove(book.bookKey)
  })

  it('DOCX 隐藏属性尊重显式关闭，跳过真正隐藏的文字', async () => {
    const file =
      sampleDocx(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>
      <w:r><w:rPr><w:vanish/></w:rPr><w:t>不显示</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>看</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>得</w:t></w:r>
      <w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t>见</w:t></w:r>
    </w:p></w:body></w:document>`)
    const book = await importAndReload('可见.docx', file)
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '看得见' })
    await remove(book.bookKey)
  })

  it('DOCX 的字符和段落样式可继承隐藏属性，直接取消隐藏的文字仍可导出', async () => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    const file = sampleDocx(
      `<w:document xmlns:w="${word}"><w:body>
        <w:p><w:r><w:rPr><w:rStyle w:val="draft"/></w:rPr><w:t>草稿</w:t></w:r>
          <w:r><w:rPr><w:rStyle w:val="draft"/><w:vanish w:val="off"/></w:rPr><w:t>公开</w:t></w:r>
          <w:r><w:t>正文</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="hiddenParagraph"/></w:pPr><w:r><w:t>内部备注</w:t></w:r></w:p>
      </w:body></w:document>`,
      undefined,
      `<w:styles xmlns:w="${word}">
        <w:style w:type="character" w:styleId="draft"><w:basedOn w:val="hidden"/></w:style>
        <w:style w:type="character" w:styleId="hidden"><w:rPr><w:vanish/></w:rPr></w:style>
        <w:style w:type="paragraph" w:styleId="hiddenParagraph"><w:rPr><w:vanish/></w:rPr></w:style>
      </w:styles>`,
    )
    const book = await importAndReload('批注.docx', file)
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '公开正文' })
    const exported = await (
      await api(`export?sourceId=__local__&url=${encodeURIComponent(book.bookKey)}&title=Book`)
    ).text()
    expect(exported).toContain('公开正文')
    expect(exported).not.toMatch(/草稿|内部备注/)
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
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '山海\t落日\n潮声 & 夜色' })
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
      <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>行记</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Author"/></w:pPr><w:r><w:t>微风</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>启程</w:t></w:r></w:p>
      <w:p><w:r><w:t>山川入眼</w:t></w:r></w:p></w:body></w:document>`),
      '微风',
    ],
  ] as const)('%s 保留书目信息且不把扉页重复列为章节', async (name, file, author) => {
    const book = await importAndReload(name, file)
    expect(book).toMatchObject({ title: '行记', author, chapterCount: 1 })
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '山川入眼' })
    await remove(book.bookKey)
  })

  it('Markdown 普通分隔线之间的正文不能当书目移除', async () => {
    const book = await importAndReload('夜色.md', Buffer.from('---\n\n海潮落下\n\n---\n\n海潮又起'))
    expect(book.title).toBe('夜色')
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '海潮落下\n海潮又起' })
    await remove(book.bookKey)
  })

  it('卷名紧接章名时保留两级标题，目录里没有只含重复标题的空章', async () => {
    const book = await importAndReload(
      '行记.html',
      Buffer.from('<title>行记</title><h1>卷一</h1><h2>山间</h2><p>日出</p><h1>卷二</h1><h2>海边</h2><p>潮落</p>'),
    )
    const params = `sourceId=__local__&url=${encodeURIComponent(book.bookKey)}`
    const toc = await valueOf<ChapterEntry[]>(await api(`toc?${params}`))
    expect(toc.map((c) => c.name)).toEqual([expect.stringMatching(/卷一.*山间/), expect.stringMatching(/卷二.*海边/)])
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '日出' })
    expect(await chapter(book.bookKey, 1)).toEqual({ kind: 'text', text: '潮落' })
    await remove(book.bookKey)
  })

  it('预格式正文保留硬换行，超长的章名候选不吞掉正文', async () => {
    const long = '第三章' + '字'.repeat(600)
    const book = await importAndReload(
      '预格式.html',
      Buffer.from(`<pre>第一章\n正文\n第二章\n归途的片段\n${long}</pre>`),
    )
    expect(book.chapterCount).toBe(2)
    expect(await chapter(book.bookKey, 0)).toEqual({ kind: 'text', text: '正文' })
    expect(await chapter(book.bookKey, 1)).toEqual({ kind: 'text', text: `归途的片段\n${long}` })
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
