/**
 * 真浏览器端到端主流程（`DSH_BROWSER_GATE=1` 打开；默认整门跳过）。
 *
 * 用户真实路径，全部过真路由与真 bundle：
 * ① 书架搜索 → 点结果即加架并开始阅读 → 返回书架看到架位；
 * ② 书架开书 → 目录跳到第 3 章 → 返回书架看到「读至第 3 章」。
 * ③ 书架导入文档 → 打开正文，PDF 覆盖重排、原版、失败重试和扫描页。
 *
 * 底座同 `tests/browser/epub-host.ts`（真服务 + 真 `lib/client.js` + 已装浏览器）；
 * 假站点只答注入的 fetchImpl，任何真实出站都会以 599 暴露。断言只读屏幕可见结果与真请求记录，
 * 不 import 客户端私有函数代替 UI。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Browser } from 'playwright'
import { BROWSER_GATE_ENABLED } from '../tests/support/browser-gate.js'
import { samplePdf, sampleDocx } from '../tests/fixtures/local-documents.js'
import {
  ONLINE_BOOK,
  ONLINE_CHAPTERS,
  installOnlineSource,
  launchBrowser,
  openPage,
  seedShelf,
  settle,
  startEpubHost,
  uploadBytes,
} from '../tests/browser/epub-host.js'
import type { PageSession } from '../tests/browser/epub-host.js'

const ENABLED = BROWSER_GATE_ENABLED

/** 应用自己的错误（React 开发告警与浏览器网络报告另算，不混进主流程断言）。 */
function appErrors(s: PageSession): string[] {
  return s.errors.filter((e) => !e.startsWith('error: Warning: ') && !e.includes('Failed to load resource'))
}

describe.skipIf(!ENABLED)('浏览器端到端：搜索→阅读、目录跳章→进度回写（真服务 / 真 bundle / 真浏览器）', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)

  afterAll(async () => {
    await browser.close()
  }, 90_000)

  it('PDF 从书架导入，窄屏默认原版可放大、连续读扫描图，回到第一页仍能重排', async () => {
    const host = await startEpubHost()
    const s = await openPage(host, browser, { width: 390, height: 780 })
    const { page } = s
    try {
      expect(await uploadBytes(s, samplePdf(), '旅途.pdf', 'application/pdf')).toBe('receipt')
      const held = host.hold({ pathIncludes: 'resourceId=page-0' }, { status: 500 })
      const first = page.locator('[data-novel-page="0"]')
      const firstPageHeight = () => first.evaluate((el) => el.getBoundingClientRect().height)
      let before: number
      try {
        await page.click('button:has-text("开始阅读")')
        await first.waitFor()
        await held.arrived
        before = await firstPageHeight()
      } finally {
        held.release()
      }
      await first.getByRole('alert').waitFor()
      expect(before).toBeGreaterThan(300)
      expect(await firstPageHeight()).toBeCloseTo(before, 0)
      await first.getByRole('button', { name: '重试' }).click()
      const waitImage = async (alt: string): Promise<void> => {
        await page.waitForFunction(
          (label) =>
            [...document.images].some(
              (img) =>
                img.alt === label && img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0,
            ),
          alt,
          { timeout: 15_000 },
        )
      }
      await waitImage('第 1 页原版')
      expect(await firstPageHeight()).toBeCloseTo(before, 0)
      expect(host.requests.filter((r) => r.path.includes('/novel-api/navigation'))).toHaveLength(1)
      expect(host.requests.filter((r) => r.path.includes('/novel-api/local/resource')).map((r) => r.status)).toEqual([
        500, 200,
      ])
      expect(host.progressPuts()).toEqual([])
      expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
      await page.click('button[aria-label="放大第 1 页"]')
      await page.waitForSelector('[role="dialog"] img')
      await page.click('[role="dialog"] button:has-text("放大")')
      await page.keyboard.press('Escape')
      await page.waitForSelector('[role="dialog"]', { state: 'detached' })
      await page.click('button[aria-label="阅读设置"]')
      await page.getByRole('button', { name: '连续', exact: true }).click()
      await page.keyboard.press('Escape')
      await page.click('button[aria-label="下一页"]')
      await waitImage('第 2 页原版')
      await expect.poll(() => page.getByRole('spinbutton', { name: '跳到页码' }).inputValue()).toBe('2')
      // 样本嵌入一幅黑白棋盘。解码成功仍可能拿到空白页，核对四个象限的实际亮度。
      const light = await page.evaluate(() => {
        const img = [...document.images].find((item) => item.alt === '第 2 页原版' && item.complete)
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 4
        const ctx = canvas.getContext('2d')
        if (!ctx || !img) throw new Error('缺少原版图像或画布')
        ctx.drawImage(img, 0, 0, 4, 4)
        const pixels = ctx.getImageData(0, 0, 4, 4).data
        return [0, 3, 12, 15].map((i) => (pixels[i * 4] ?? 0) > 128)
      })
      expect(light).toEqual([false, true, true, false])
      await page.click('button[aria-label="上一页"]')
      await waitImage('第 1 页原版')
      await page.click('button[aria-label="切换到文字重排"]')
      await page.waitForSelector('text=Readable first page')
      expect(appErrors(s)).toEqual([])
    } finally {
      await s.close()
      await host.stop()
    }
  }, 90_000)

  it.each([
    ['散记.md', 'text/markdown', Buffer.from('# 夜航\n\n归**帆**'), '归帆'],
    ['散记.html', 'text/html', Buffer.from('<h1>夜航</h1><p>归帆</p><script>throw Error("script")</script>'), '归帆'],
    ['散记.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sampleDocx(), '山川入眼'],
  ] as const)(
    '从书架上传 %s 后阅读正文',
    async (file, mime, bytes, expected) => {
      const host = await startEpubHost()
      const s = await openPage(host, browser)
      try {
        const result = await uploadBytes(s, bytes, file, mime)
        if (file.endsWith('.html')) {
          expect(result).toBe('receipt')
          await s.page.getByText(/略过隐藏内容或不支持的嵌入内容/).waitFor()
          await s.page.getByRole('button', { name: '开始阅读' }).click()
        } else expect(result).toBe('reader')
        await s.page.locator('[data-novel-layout="document"]').waitFor()
        await s.page.waitForSelector(`text=${expected}`)
        expect(appErrors(s)).toEqual([])
      } finally {
        await s.close()
        await host.stop()
      }
    },
    60_000,
  )

  it('搜索命中 → 点结果加架并阅读 → 返回书架看到架位', async () => {
    const host = await startEpubHost()
    const sourceId = await installOnlineSource(host)
    expect(sourceId).not.toBe('')
    const s = await openPage(host, browser)
    try {
      await s.page.fill('input[aria-label="搜索书籍"]', '在线')
      await s.page.click('.novel-shelf-search button[type=submit]')
      await s.page.waitForSelector('[data-novel-view="search"] [data-novel-book]', { timeout: 20_000 })

      const title = '在线·在线样本'
      // 按书视图默认收起逐源行：先展开，再点那一行的「阅读」（行内主钮不是阅读动作）。
      await s.page.click('[data-novel-book] .novel-row-main')
      await s.page.waitForSelector(`button[aria-label="阅读 ${title}"]`, { timeout: 10_000 })
      await s.page.click(`button[aria-label="阅读 ${title}"]`)
      await s.page.waitForSelector('[data-novel-view="reader"]', { timeout: 20_000 })
      await s.page.waitForFunction(() => document.body.textContent.includes('第1章 夜航'), null, {
        timeout: 20_000,
      })

      // 回到书架：加架已落盘，架位必须可见（不是只在搜索页停着）。
      await s.page.click('button[aria-label="书架"]')
      await s.page.waitForSelector('[data-novel-view="shelf"] .novel-card', { timeout: 10_000 })
      await s.page.waitForFunction(
        (t) =>
          [...document.querySelectorAll('[data-novel-view="shelf"] .novel-card')].some((el) =>
            el.textContent.includes(t),
          ),
        title,
        { timeout: 10_000 },
      )

      // 真流量：搜索、加架、取章都经过 /novel-api。
      const paths = host.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`)
      expect(paths.some((p) => p.includes('/novel-api/search'))).toBe(true)
      expect(paths.some((p) => p.startsWith('PUT /novel-api/shelf/'))).toBe(true)
      expect(paths.some((p) => p.startsWith('GET /novel-api/chapter'))).toBe(true)
      expect(appErrors(s)).toEqual([])
    } finally {
      await s.close()
      await host.stop()
    }
  }, 60_000)

  it('书架开书 → 目录跳第 3 章 → 返回书架看到进度', async () => {
    const host = await startEpubHost()
    const sourceId = await installOnlineSource(host)
    await seedShelf(host, {
      sourceId,
      bookKey: ONLINE_BOOK.bookKey,
      title: ONLINE_BOOK.title,
      totalChapters: ONLINE_CHAPTERS.length,
    })
    const s = await openPage(host, browser)
    try {
      await s.page.click(`button[aria-label="阅读 ${ONLINE_BOOK.title}"]`)
      await s.page.waitForSelector('[data-novel-view="reader"]', { timeout: 20_000 })
      await s.page.waitForFunction(() => document.body.textContent.includes('第1章 夜航'), null, {
        timeout: 20_000,
      })

      await s.page.click('button[aria-label="目录"]')
      await s.page.waitForSelector('.novel-drawer', { timeout: 10_000 })
      await s.page.click('.novel-drawer button:has-text("第3章 看剑")')
      await s.page.waitForFunction(() => document.body.textContent.includes('第3章 看剑'), null, {
        timeout: 20_000,
      })

      // 四个短章同屏。选中第三章后即使浏览器无法再向下滚动，重测也不能把进度改回第一章。
      await expect.poll(() => host.progressPuts().at(-1)?.chapterIndex).toBe(2)
      await s.page.setViewportSize({ width: 1050, height: 880 })
      await settle(800)
      expect(host.progressPuts().at(-1)?.chapterIndex).toBe(2)
      await s.page.click('button[aria-label="书架"]')
      await s.page.waitForSelector('[data-novel-view="shelf"] .novel-card', { timeout: 10_000 })
      await s.page.waitForFunction(
        () =>
          [...document.querySelectorAll('[data-novel-view="shelf"]')].some((el) => el.textContent.includes('3/4 章')),
        null,
        { timeout: 10_000 },
      )
      expect(appErrors(s)).toEqual([])
    } finally {
      await s.close()
      await host.stop()
    }
  }, 60_000)

  it('书源管理 → 单源试跑 trace → 看到命中回执', async () => {
    const host = await startEpubHost()
    const sourceId = await installOnlineSource(host)
    const s = await openPage(host, browser)
    try {
      await s.page.click('.novel-tabs button:has-text("书源管理")')
      await s.page.waitForSelector(`[data-novel-view="sources"] [data-novel-source-row="${sourceId}"]`, {
        timeout: 15_000,
      })
      await s.page.click('button[aria-label="更多动作 假书源"]')
      await s.page.click('.novel-menu [role="menuitem"]:has-text("试跑 trace")')
      await s.page.waitForFunction(() => document.body.textContent.includes('单源试跑'), null, { timeout: 15_000 })
      await s.page.waitForFunction(() => document.body.textContent.includes('命中 1 条'), null, { timeout: 20_000 })

      const paths = host.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`)
      expect(paths.some((p) => p === `POST /novel-api/sources/${sourceId}/probe`)).toBe(true)
      expect(appErrors(s)).toEqual([])
    } finally {
      await s.close()
      await host.stop()
    }
  }, 60_000)
})
