/** 真上传、真渲染、真写盘。DOM 只取阅读语义和几何，进度取 HTTP 请求。 */
import type { Browser, Page, Locator } from 'playwright'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bodies, CORDIS_TTS_ENGINE_ID, NOVEL_API_PREFIX, paramOps, ROUTES } from '@dsh-novel/shared/wire.js'
import { multiColumnPdf, richDocx, samplePdf } from '../fixtures/local-documents.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { contrastRatio } from './panel-theme.js'
import { legacyReadService } from '../support/fake-speech-service.js'
import {
  apiJson,
  launchBrowser,
  openPage,
  settle,
  startEpubHost,
  uploadBytes,
  type EpubHost,
  type PageSession,
} from './epub-host.js'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const viewport = (page: Page) => page.getByRole('region', { name: 'PDF 原版' })
const prefs = (page: Page) => page.getByRole('dialog', { name: '阅读设置' })
/** 用指针点击视口内的按钮，避免浏览器自动化的 scrollIntoView 顺带滚动 sticky 顶条的祖先。 */
async function tap(page: Page, target: Locator): Promise<void> {
  await target.waitFor()
  const rect = await target.boundingBox()
  if (!rect) throw new Error('按钮未出现')
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2)
}
async function change(page: Page, name: string): Promise<void> {
  await tap(page, button(page, '阅读设置'))
  await settle(160)
  await tap(page, prefs(page).getByRole('button', { name, exact: true }))
  if (await prefs(page).isVisible()) await tap(page, prefs(page).getByRole('button', { name: '关闭', exact: true }))
  await settle(180)
}

async function upload(s: PageSession, bytes: Buffer, name: string, mime: string): Promise<void> {
  if ((await uploadBytes(s, bytes, name, mime)) === 'receipt')
    await s.page.getByRole('button', { name: /^阅读 / }).click()
  await s.page.locator('[data-novel-layout]').waitFor()
}

describe.skipIf(!BROWSER_GATE_ENABLED)('本地书的原生阅读', () => {
  let browser: Browser
  beforeAll(async () => {
    browser = await launchBrowser()
  })
  afterAll(async () => {
    await browser.close()
  })

  async function withReader(width: number, run: (s: PageSession, host: EpubHost) => Promise<void>): Promise<void> {
    const host = await startEpubHost()
    try {
      const s = await openPage(host, browser, { width, height: 800 })
      try {
        s.page.setDefaultTimeout(5000)
        await run(s, host)
        expect(s.errors).toEqual([])
      } finally {
        await s.close()
      }
    } finally {
      await host.stop()
    }
  }

  it('无章节的本地 TXT 一次点击取回原文件，保留空行和换行编码', async () => {
    await withReader(360, async (s) => {
      const { page } = s
      const file = Buffer.from('  沿着堤岸走了很远。\r\n\r\n天色渐暗。\r\n')
      await upload(s, file, '手记.txt', 'text/plain')
      const [download] = await Promise.all([page.waitForEvent('download'), button(page, '下载').click()])
      expect(download.suggestedFilename()).toBe('手记.txt')
      expect(await readFile(await download.path())).toEqual(file)
    })
  }, 30_000)

  it('窄栏下载 PDF 原件和整本 TXT，保留无文字页提示', async () => {
    await withReader(360, async (s) => {
      const { page } = s
      const file = samplePdf()
      await upload(s, file, '航海图.pdf', 'application/pdf')
      const panel = page.getByRole('dialog', { name: '整本下载' })
      const download = async (label: string) => {
        if (!(await panel.isVisible())) await button(page, '下载').click()
        const save = panel.getByRole('button', { name: label })
        expect(await contrastRatio(save)).toBeGreaterThanOrEqual(4.5)
        const [attachment] = await Promise.all([page.waitForEvent('download'), save.click()])
        return { name: attachment.suggestedFilename(), bytes: await readFile(await attachment.path()) }
      }
      expect(await download('原文件（PDF）')).toEqual({ name: '航海图.pdf', bytes: file })
      const text = await download('纯文本（TXT）')
      expect(text.name).toBe('Paper Trails.txt')
      expect(text.bytes.toString()).toContain('Readable first page')
      expect(text.bytes.toString()).toContain('第 2 页')
      expect(text.bytes.toString()).toContain('[本页无文字层]')
    })
  }, 30_000)

  it('Markdown 折叠区可开合，原件保留折叠，内链能定位到收起的正文', async () => {
    await withReader(560, async (s) => {
      const { page } = s
      const file = Buffer.from(
        [
          '# 航行日志',
          '',
          '[跳到记录](#log)',
          '',
          '<details>',
          '<summary>航线</summary>',
          '<details><summary>查看记录</summary>',
          '<pre id="log"><code>第一行&#10;&#10;  &lt;航速&gt; 12 &amp; 13</code></pre>',
          '</details>',
          '</details>',
          '',
          '接下来的正文。',
        ].join('\r\n'),
      )
      await upload(s, file, '日志.md', 'text/markdown')
      const chapter = page.locator('[data-chapter="0"]')
      const summary = chapter.getByText('航线', { exact: true })
      const inner = chapter.getByText('查看记录', { exact: true })
      const code = chapter.locator('pre')
      await summary.waitFor()
      expect(await inner.isVisible()).toBe(false)
      await summary.click()
      await inner.click()
      expect(await code.innerText()).toBe('第一行\n\n  <航速> 12 & 13')
      await inner.click()
      await summary.click()
      expect(await code.isVisible()).toBe(false)
      expect(await chapter.getByText('接下来的正文。').isVisible()).toBe(true)
      await button(page, '下载').click()
      const [download] = await Promise.all([page.waitForEvent('download'), button(page, '原文件（Markdown）').click()])
      expect(download.suggestedFilename()).toBe('日志.md')
      expect(await readFile(await download.path())).toEqual(file)
      await chapter.getByRole('button', { name: '跳到记录' }).click()
      await expect.poll(() => code.isVisible()).toBe(true)
    })
  }, 30_000)

  it('Markdown 折叠区开合重算页数，翻页阅读能直接跳到收起的末段', async () => {
    await withReader(920, async (s) => {
      const { page } = s
      const file = Buffer.from(
        [
          '# 航行日志',
          '',
          '[去末段](#last)',
          '',
          '<details><summary>查看航线</summary>',
          '<p>港口和灯塔的距离越来越远。</p>'.repeat(90),
          '<p id="last">抵达目的地。</p></details>',
        ].join('\n'),
      )
      await upload(s, file, '航线.md', 'text/markdown')
      await change(page, '小说排版')
      await change(page, '翻页阅读')
      const chapter = page.locator('[data-novel-book-stage] [data-chapter="0"]')
      const summary = chapter.getByText('查看航线', { exact: true })
      const next = button(page, '下一页')
      await summary.waitFor()
      expect(await next.isEnabled()).toBe(false)
      await summary.click({ position: { x: 6, y: 10 } })
      await expect.poll(() => next.isEnabled()).toBe(true)
      await summary.press('Space')
      await expect.poll(() => next.isEnabled()).toBe(false)
      await chapter.getByRole('button', { name: '去末段' }).click()
      const last = chapter.getByText('抵达目的地。', { exact: true })
      await expect
        .poll(() =>
          last.evaluate((el) => {
            const r = el.getBoundingClientRect()
            return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
          }),
        )
        .toBe(true)
      expect(await next.isEnabled()).toBe(false)
    })
  }, 30_000)

  it('窄栏里的 Markdown 保留表格、引用、缩进，长代码可折行，切换版式不写进度', async () => {
    await withReader(360, async (s, host) => {
      const { page } = s
      const code = '    ' + 'return_value'.repeat(18)
      const source = [
        '# 渡口',
        '> **风向**偏南',
        '1. 甲船\n2. 乙船',
        '|渡次|时刻|' + '里程'.repeat(18) + '|\n|---|---|---|\n|甲|06:15|15|',
        '~~~\n' + code + '\n~~~',
      ].join('\n\n')
      await upload(s, Buffer.from(source), '清晨.md', 'text/markdown')
      const chapter = page.locator('[data-chapter="0"]')
      await chapter.getByRole('table').waitFor()
      expect(await chapter.getByRole('heading', { name: '渡口', exact: true }).count()).toBe(1)
      expect(await chapter.getByRole('cell').allTextContents()).toEqual(['甲', '06:15', '15'])
      expect(await chapter.getByRole('listitem').count()).toBe(2)
      expect(await chapter.locator('blockquote strong').textContent()).toBe('风向')
      const pre = chapter.locator('pre')
      expect(await pre.textContent()).toContain(code)
      expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
      expect(await chapter.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await button(page, '阅读设置').click()
      await prefs(page).getByText('代码自动换行', { exact: true }).click()
      await prefs(page).getByRole('button', { name: '关闭', exact: true }).click()
      await settle()
      expect(await pre.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      await change(page, '小说排版')
      await page.locator('[data-novel-layout="novel"]').waitFor()
      expect(await chapter.getByRole('row').count()).toBe(2)
      await change(page, '文档排版')
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts()).toEqual([])
    })
  }, 30000)

  it('长 HTML 保留篇内链接，改字号与切回同树的小说排版仍在原段，阅读点不被重排覆盖', async () => {
    await withReader(560, async (s, host) => {
      const { page } = s
      const rows = Array.from(
        { length: 120 },
        (_, i) => `<p id="n${i}">航线 ${i}，江面很宽，远处的船还在等风。今天能开几班，谁也说不准。</p>`,
      )
      const html = `<!doctype html><meta charset=utf-8><title>白沙</title><article><h1>江畔</h1>
        <p hidden>内部草稿</p><script>throw new Error("不应执行")</script>
        <p><a href="#n58">转到渡船</a></p>${rows.join('')}</article>`
      await upload(s, Buffer.from(html), '江畔.html', 'text/html')
      const chapter = page.locator('[data-chapter="0"]')
      const heading = chapter.getByRole('heading', { name: '江畔', exact: true })
      const top = () => heading.evaluate((el) => el.getBoundingClientRect().top)
      const start = await top()
      await change(page, '增大字号')
      expect(Math.abs((await top()) - start)).toBeLessThan(2)
      await change(page, '减小字号')
      expect(Math.abs((await top()) - start)).toBeLessThan(2)
      expect(host.progressPuts()).toEqual([])
      await chapter.getByText('转到渡船', { exact: true }).click()
      await settle()
      expect(await chapter.textContent()).not.toContain('内部草稿')
      const marker = chapter.getByText(/^航线 58，/)
      const y = () => marker.evaluate((el) => el.getBoundingClientRect().top)
      const at = await y()
      expect(at).toBeGreaterThan(20)
      expect(at).toBeLessThan(90)
      await expect.poll(() => host.progressPuts().length).toBeGreaterThan(0)
      expect(host.progressPuts().at(-1)?.offsetRatio).toBeGreaterThan(0.3)
      host.clearRequests()
      const height = () => marker.evaluate((el) => el.getBoundingClientRect().height)
      const prev = await height()
      await change(page, '增大字号')
      expect(await height()).toBeGreaterThan(prev)
      expect(Math.abs((await y()) - at)).toBeLessThan(4)
      await change(page, '小说排版')
      expect(Math.abs((await y()) - at)).toBeLessThan(4)
      await change(page, '文档排版')
      expect(Math.abs((await y()) - at)).toBeLessThan(4)
      await change(page, '摸鱼模式')
      const active = page.locator('[data-novel-layout="moyu"]').getByText(/^航线 58，/)
      await active.waitFor({ timeout: 1800 })
      expect(
        await active.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.left + 10, r.top + r.height / 2))
        }),
      ).toBe(true)
      await page.keyboard.press('Escape')
      await marker.waitFor()
      await settle()
      expect(Math.abs((await y()) - at)).toBeLessThan(8)
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts()).toEqual([])
      await button(page, '阅读 白沙').click()
      await marker.waitFor()
      await settle()
      expect(Math.abs((await y()) - at)).toBeLessThan(110)
      expect(host.progressPuts()).toEqual([])
    })
  }, 30000)

  it('在小说翻页下按篇内锚点翻到目标所在页，返回时回到引用页', async () => {
    await withReader(920, async (s) => {
      const { page } = s
      const rows = Array.from({ length: 90 }, (_, i) => {
        if (i === 58) return '<h2 id="n58">航线 58，江面很宽。</h2>'
        if (i === 59) return '<p><a href="#front">回书首</a></p>'
        return `<p>航线 ${i}，江面很宽。</p>`
      }).join('')
      await upload(
        s,
        Buffer.from(`<h1 id="front">渡口</h1><p><a href="#n58">去五十八</a></p>${rows}`),
        '渡口.html',
        'text/html',
      )
      await change(page, '小说排版')
      await change(page, '翻页阅读')
      const chapter = page.locator('[data-novel-book-stage] [data-chapter="0"]')
      const link = chapter.getByRole('button', { name: '去五十八' })
      const note = chapter.getByText(/^航线 58，/)
      const checkActive = async (name: string) => {
        await tap(page, button(page, '目录'))
        const toc = page.getByRole('dialog', { name: '目录' })
        await expect.poll(() => toc.locator('[aria-current="true"]').innerText()).toContain(name)
        await toc.getByRole('button', { name: '关闭', exact: true }).click()
      }
      await link.waitFor()
      const centerVisible = (item: typeof note) =>
        item.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        })
      expect(await centerVisible(link)).toBe(true)
      expect(await centerVisible(note)).toBe(false)
      await checkActive('渡口')
      await link.click()
      await expect.poll(() => centerVisible(note), { timeout: 2200 }).toBe(true)
      await checkActive('航线 58')
      await button(page, '返回原处').click()
      await expect.poll(() => centerVisible(link), { timeout: 2200 }).toBe(true)
      await link.click()
      const toHead = chapter.getByRole('button', { name: '回书首' })
      await expect.poll(() => centerVisible(toHead), { timeout: 2200 }).toBe(true)
      await tap(page, toHead)
      await expect.poll(() => centerVisible(link), { timeout: 2200 }).toBe(true)
      await checkActive('渡口')
    })
  }, 30000)

  it('跨屏长段末尾的内链返回到引用所在屏', async () => {
    await withReader(920, async (s) => {
      const { page } = s
      const body = '江面很宽，渡船驶向对岸。'.repeat(480)
      await upload(
        s,
        Buffer.from(
          `<h1 id="front">渡口</h1><p><a href="#source">去段尾</a></p><p>${body}<a id="source" href="#front">回书首</a></p>`,
        ),
        '渡口.html',
        'text/html',
      )
      await change(page, '小说排版')
      await change(page, '翻页阅读')
      const visible = (name: string) =>
        button(page, name).evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        })
      await tap(page, button(page, '去段尾'))
      await expect.poll(() => visible('回书首')).toBe(true)
      await tap(page, button(page, '回书首'))
      await expect.poll(() => visible('去段尾')).toBe(true)
      await tap(page, button(page, '返回原处'))
      await expect.poll(() => visible('回书首')).toBe(true)
    })
  }, 30000)

  it('摸鱼流式阅读中点内链，直接揭示并停在目标段，退出仍能回到引用位置', async () => {
    await withReader(1050, async (s) => {
      const { page } = s
      const rows = Array.from({ length: 94 }, (_, i) => `<p>航线 ${i}，<span id="n${i}">江面很宽。</span></p>`).join('')
      await upload(s, Buffer.from(`<h1>渡口</h1><p><a href="#n58">去五十八</a></p>${rows}`), '读图.html', 'text/html')
      await change(page, '摸鱼模式')
      const chat = page.locator('[data-novel-layout="moyu"]')
      await chat.getByRole('button', { name: '去五十八', exact: true }).click()
      const note = chat.getByText(/^航线 58，/)
      await note.waitFor({ timeout: 1800 })
      await expect
        .poll(() =>
          note.evaluate((el) => {
            const r = el.getBoundingClientRect()
            return el.contains(document.elementFromPoint(r.left + 10, r.top + r.height / 2))
          }),
        )
        .toBe(true)
      await page.keyboard.press('Escape')
      await button(page, '返回原处').click()
      const link = page.locator('[data-chapter="0"]').getByRole('button', { name: '去五十八' })
      await expect.poll(() => link.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(300)
    })
  }, 30000)

  it('重开短文档的中间章，首屏没有滚动事件也能继续加载前后章', async () => {
    await withReader(690, async (s, host) => {
      const { page } = s
      const rows = Array.from({ length: 8 }, (_, i) => `# 航线${i}\n\n今天发船。`).join('\n\n')
      await upload(s, Buffer.from(rows), '手册.md', 'text/markdown')
      await page.locator('[data-chapter="0"]').waitFor()
      await button(page, '书架').click()
      const book = page.getByRole('button', { name: /^阅读 / })
      await book.waitFor()
      const [first] = await apiJson<Array<{ bookKey: string }>>(host, '/novel-api/shelf')
      if (!first) throw new Error('手册未上架')
      await apiJson(host, '/novel-api/shelf/' + encodeURIComponent(first.bookKey), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ progress: { chapterIndex: 2, offsetRatio: 0.42 } }),
      })
      await s.reload()
      host.clearRequests()
      await book.click()
      await page.locator('[data-chapter="2"]').waitFor()
      await settle()
      expect(await page.locator('[data-chapter="3"]').count()).toBe(1)
      expect(await page.locator('[data-chapter="1"]').count()).toBe(1)
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts()).toEqual([])
    })
  }, 30000)

  it('书尾内链在缩放窗口后仍指向同一小节，读者向上滚动才改记上一章', async () => {
    await withReader(700, async (s, host) => {
      const { page } = s
      const rows = '<p>渡船向北开去。</p>'.repeat(40)
      const html = `<h1>第一章 潮声</h1><p><a href="#lamp">去灯塔</a></p>${rows}
        <h1>第二章 海岸</h1><p>船已靠岸。</p><h2 id="lamp">白色灯塔</h2><p>渔火还在闪烁。</p>`
      await upload(s, Buffer.from(html), '航迹.html', 'text/html')
      await button(page, '去灯塔').click()
      await expect.poll(() => host.progressPuts().at(-1)?.offsetRatio ?? 0).toBeGreaterThan(0.1)
      expect(host.progressPuts().at(-1)?.chapterIndex).toBe(1)
      host.clearRequests()
      await page.setViewportSize({ width: 700, height: 1080 })
      await settle()
      await tap(page, button(page, '目录'))
      const toc = page.getByRole('dialog', { name: '目录' })
      await expect.poll(() => toc.locator('[aria-current="true"]').innerText()).toContain('白色灯塔')
      await tap(page, toc.getByRole('button', { name: '关闭', exact: true }))
      await page.setViewportSize({ width: 700, height: 520 })
      await settle()
      const heading = page.getByRole('heading', { name: '白色灯塔' })
      const rect = await heading.evaluate((el) => {
        const { top, bottom } = el.getBoundingClientRect()
        return { top, bottom }
      })
      expect(rect.top).toBeGreaterThan(24)
      expect(rect.bottom).toBeLessThan(520)
      expect(host.progressPuts()).toEqual([])
      await page.mouse.move(340, 250)
      await page.mouse.wheel(0, -220)
      await expect.poll(() => host.progressPuts().at(-1)?.chapterIndex).toBe(0)
    })
  }, 30000)

  it('DOCX 还原文稿、合并单元格和包内插图，坏图与外链不打断阅读', async () => {
    await withReader(900, async (s) => {
      const { page } = s
      await upload(
        s,
        richDocx(),
        '行记.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      )
      const body = page.locator('[data-novel-layout="document"] [data-chapter="0"]')
      const image = body.getByRole('img', { name: '航线', exact: true })
      await image.evaluate(async (el: HTMLImageElement) => el.decode())
      expect(await body.getByRole('heading', { name: '渡口' }).count()).toBe(1)
      expect(await body.getByRole('listitem').count()).toBe(3)
      expect(await body.getByRole('cell', { name: '甲', exact: true }).getAttribute('rowspan')).toBe('2')
      expect(await body.getByRole('cell', { name: '雨天停航' }).getAttribute('colspan')).toBe('2')
      expect(await body.textContent()).not.toMatch(/草稿|旧字|移除|仅脚注可见/)
      await body.locator('[data-novel-role="noteref"]').click()
      const notes = page.getByRole('dialog', { name: '注释' })
      await notes.getByText('仅脚注可见').waitFor()
      await notes.getByRole('button', { name: '关闭', exact: true }).click()
      expect(await notes.isVisible()).toBe(false)
    })
  }, 30000)

  it('PDF 从原页打开，适宽、放大、平移及同页重排不写进度，跨页后只存物理页', async () => {
    await withReader(960, async (s, host) => {
      const { page } = s
      await upload(s, samplePdf(), '旅行.pdf', 'application/pdf')
      const image = page.getByRole('img', { name: '第 1 页原版' })
      await image.evaluate(async (el: HTMLImageElement) => el.decode())
      const bounds = await viewport(page).evaluate((el) => ({ height: el.clientHeight, width: el.clientWidth }))
      const fit = await image.evaluate((el) => el.getBoundingClientRect().height)
      expect(fit).toBeGreaterThan(400)
      expect(fit).toBeLessThanOrEqual(bounds.height)
      await button(page, '适宽').click()
      await settle(120)
      expect(await image.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(bounds.width - 50)
      await button(page, '放大').click()
      await settle(120)
      const left = await viewport(page).evaluate((el) => el.scrollLeft)
      await page.mouse.move(550, 480)
      await page.mouse.down()
      await page.mouse.move(480, 390, { steps: 5 })
      await page.mouse.up()
      expect(await viewport(page).evaluate((el) => el.scrollLeft)).toBeGreaterThan(left)
      await button(page, '切换到文字重排').click()
      await page.getByText('Readable first page', { exact: true }).waitFor()
      await button(page, '查看 PDF 原版').click()
      await image.waitFor()
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts()).toEqual([])
      await button(page, '阅读 Paper Trails').click()
      await button(page, '下一页').click()
      await page.getByRole('img', { name: '第 2 页原版' }).waitFor()
      expect(await button(page, '听书').isDisabled()).toBe(true)
      expect(await button(page, '本页没有文字层，显示原版').isDisabled()).toBe(true)
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts().at(-1)).toMatchObject({ chapterIndex: 1, offsetRatio: 0 })
      await button(page, '阅读 Paper Trails').click()
      await page.getByRole('img', { name: '第 2 页原版' }).waitFor()
    })
  }, 30000)

  it('连续阅读中拖动越过一页后，后续小幅拖动不会连跳', async () => {
    await withReader(900, async (s, host) => {
      const { page } = s
      await upload(s, samplePdf(8), '航线.pdf', 'application/pdf')
      await change(page, '连续')
      const field = page.getByRole('spinbutton', { name: '跳到页码' })
      await field.fill('2')
      await field.press('Enter')
      await page.getByRole('img', { name: '第 3 页原版' }).waitFor()
      await settle(250)
      host.clearRequests()
      await page.mouse.move(450, 685)
      await page.mouse.down()
      try {
        await page.mouse.move(450, 240, { steps: 2 })
        await settle(250)
        expect(await field.inputValue()).toBe('3')
        await page.mouse.move(450, 236)
        await settle(250)
        expect(await field.inputValue()).toBe('3')
      } finally {
        await page.mouse.up()
      }
      expect(host.progressPuts().map((p) => p.chapterIndex)).toEqual([2])
    })
  }, 30000)

  it('高窄视口下的连续扫描页能直接滚动前进和返回，旋转前后保留页码', async () => {
    await withReader(320, async (s, host) => {
      const { page } = s
      await upload(s, samplePdf(8), '手记.pdf', 'application/pdf')
      await change(page, '连续')
      const port = viewport(page)
      await page.getByRole('img', { name: '第 2 页原版' }).waitFor()
      expect(await port.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100)
      const field = page.getByRole('spinbutton', { name: '跳到页码' })
      expect(await field.inputValue()).toBe('1')
      await port.hover()
      await page.mouse.wheel(0, 260)
      await settle()
      expect(Number(await field.inputValue())).toBeGreaterThan(1)
      const current = Number(await field.inputValue())
      await page.setViewportSize({ width: 800, height: 440 })
      await settle()
      expect(Number(await field.inputValue())).toBe(current)
      await port.hover()
      await page.mouse.wheel(0, -330)
      await settle()
      expect(Number(await field.inputValue())).toBeLessThan(current)
      await button(page, '书架').click()
      await settle()
      expect(host.progressPuts().every((p) => p.offsetRatio === 0)).toBe(true)
    })
  }, 30000)

  it('多栏 PDF 原版与重排切换顺畅，重排文字按栏序展示', async () => {
    await withReader(880, async (s) => {
      const { page } = s
      await upload(s, multiColumnPdf(), '双栏.pdf', 'application/pdf')
      await page.getByRole('img', { name: '第 1 页原版' }).waitFor()
      await button(page, '切换到文字重排').click()
      const body = page.locator('[data-chapter="0"]')
      await body.getByText('Left column opening line for harbor').waitFor()
      const text = (await body.textContent()) ?? ''
      expect(text.indexOf('Left column second paragraph after break')).toBeLessThan(
        text.indexOf('Right column opening line for ocean'),
      )
      await button(page, '查看 PDF 原版').click()
      await page.getByRole('img', { name: '第 1 页原版' }).waitFor()
    })
  }, 30000)

  it('真实音频跨章续听、弱网连败停机恢复，以及听书期间连续切换版式不中断播放', async () => {
    // 构造一段 120ms 的合法 16-bit PCM WAV 静音音频，让 Chromium 真实 <audio> 解码、播放并触发 ended。
    const wav = (() => {
      const sampleRate = 8000
      const samples = Math.floor((sampleRate * 120) / 1000)
      const dataBytes = samples * 2
      const buf = Buffer.alloc(44 + dataBytes)
      buf.write('RIFF', 0, 'ascii')
      buf.writeUInt32LE(36 + dataBytes, 4)
      buf.write('WAVEfmt ', 8, 'ascii')
      buf.writeUInt32LE(16, 16)
      buf.writeUInt16LE(1, 20)
      buf.writeUInt16LE(1, 22)
      buf.writeUInt32LE(sampleRate, 24)
      buf.writeUInt32LE(sampleRate * 2, 28)
      buf.writeUInt16LE(2, 32)
      buf.writeUInt16LE(16, 34)
      buf.write('data', 36, 'ascii')
      buf.writeUInt32LE(dataBytes, 40)
      return buf
    })()
    let failSynth = false
    const speech = {
      ready: true,
      voices: [{ id: 'v1', name: '朗读员' }],
      provider: 'test-tts',
      model: 'test-model',
      synthesize: async () => {
        if (failSynth) throw new Error('upstream 503')
        return { data: wav, contentType: 'audio/wav', appliedRate: 1 }
      },
    }
    const host = await startEpubHost({
      tts: { readService: legacyReadService(() => speech) },
    })
    try {
      const s = await openPage(host, browser, { width: 920, height: 800 })
      try {
        s.page.setDefaultTimeout(10_000)
        const { page } = s
        const md = [
          '# 第一章 起航',
          '海风拂过甲板[^note1]。',
          '船尾划开白浪。',
          '# 第二章 过峡',
          ...Array.from({ length: 120 }, (_, i) => `海峡第 ${i + 1} 段航程稳步推进。`),
          '# 第三章 雾海',
          '雾气笼罩前甲板。',
          '汽笛低声长鸣。',
          '罗盘指针微微晃动。',
          '雷达屏幕亮起绿点。',
          '守望员报告前方清空。',
          '薄雾渐渐散开。',
          '# 第四章 入港',
          '码头灯火通明。',
          '缆绳稳稳系牢。',
          '舷梯缓缓放下。',
          '[^note1]: 第一章脚注说明。',
        ].join('\n\n')
        await upload(s, Buffer.from(md), '远航.md', 'text/markdown')
        await page.locator('[data-chapter="0"]').waitFor()
        // 从首段起就走宿主模拟服务，避免起播与手动换引擎竞速。
        const [book] = await apiJson<Array<{ bookKey: string }>>(host, `${NOVEL_API_PREFIX}/${ROUTES.shelf.path}`)
        if (!book) throw new Error('远航未上架')
        await apiJson(host, `${NOVEL_API_PREFIX}/${paramOps.shelfPut.at(book.bookKey).path}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            bodies.shelfListen({
              chapterIndex: 0,
              paragraphIndex: 0,
              engineId: CORDIS_TTS_ENGINE_ID,
              voice: null,
              rate: 1,
              volume: 1,
            }),
          ),
        })
        await s.reload()
        await page.getByRole('button', { name: /^阅读 / }).click()
        await button(page, '听书').click()
        const seek = page.getByRole('slider', { name: '章内进度' })
        await expect.poll(() => seek.getAttribute('max')).toBe('1')
        // 第一章两段播完自动推进到第二章，切换版式前后核对实际播放位置。
        await expect.poll(() => seek.getAttribute('max'), { timeout: 10_000 }).toBe('119')
        const before = Number(await seek.inputValue())
        for (const step of [
          '小说排版',
          '翻页阅读',
          '增大字号',
          '摸鱼模式 beta',
          '文档排版',
          '减小字号',
          '小说排版',
          '上下滚动',
          '文档排版',
          '摸鱼模式',
          '小说排版',
          '文档排版',
        ]) {
          await change(page, step)
          if (step.startsWith('摸鱼模式')) {
            const moyu = page.locator('[data-novel-layout="moyu"]')
            await moyu.waitFor()
            await button(page, '更多操作').click()
            await page.getByRole('menuitem', { name: /^返回阅读/ }).click()
            await moyu.waitFor({ state: 'detached' })
          }
          await button(page, '暂停').waitFor()
        }
        expect(Number(await seek.inputValue())).toBeGreaterThan(before)
        await button(page, '听书设置').click()
        const chapter = page.getByRole('combobox', { name: '起播章' })
        expect(await chapter.inputValue()).toBe('1')
        failSynth = true
        await chapter.selectOption('2')
        await page.keyboard.press('Escape')
        await page.getByRole('status').filter({ hasText: '连续 5 段播放失败' }).waitFor()
        failSynth = false
        await button(page, '继续播放').click()
        await expect.poll(() => seek.getAttribute('max'), { timeout: 10_000 }).toBe('2')
        await button(page, '停止听书').click()
        expect(host.refusedOutbound).toEqual([])
        const failed = host.requests.filter((r) => r.status >= 400)
        expect(failed.length).toBeGreaterThanOrEqual(5)
        expect(
          failed.every((r) => r.status === 502 && r.path === `${NOVEL_API_PREFIX}/${ROUTES.ttsSynthesize.path}`),
        ).toBe(true)
        // 只允许故意断网产生的 Chromium 502 报告，保留其余控制台错误与页面异常。
        expect(
          s.errors.filter(
            (e) => !e.startsWith('error: Failed to load resource: the server responded with a status of 502'),
          ),
        ).toEqual([])
      } finally {
        await s.close()
      }
    } finally {
      await host.stop()
    }
  }, 60_000)
})
