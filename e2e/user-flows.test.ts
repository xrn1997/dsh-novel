/**
 * 真浏览器端到端主流程（`DSH_BROWSER_GATE=1` 打开；默认整门跳过）。
 *
 * 两条用户真实路径，全部过真路由与真 bundle：
 * ① 书架搜索 → 点结果即加架并开始阅读 → 返回书架看到架位；
 * ② 书架开书 → 目录跳到第 3 章 → 返回书架看到「读至第 3 章」。
 *
 * 底座同 `tests/browser/epub-host.ts`（真服务 + 真 `lib/client.js` + 已装浏览器）；
 * 假站点只答注入的 fetchImpl，任何真实出站都会以 599 暴露。断言只读屏幕可见结果与真请求记录，
 * 不 import 客户端私有函数代替 UI。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Browser } from 'playwright'
import { BROWSER_GATE_ENABLED } from '../tests/support/browser-gate.js'
import {
  ONLINE_BOOK,
  ONLINE_CHAPTERS,
  installOnlineSource,
  launchBrowser,
  openPage,
  seedShelf,
  settle,
  startEpubHost,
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

      // 进度回写是异步的：等一拍再回书架，读的是面板重新投影后的架位。
      await settle(800)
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
