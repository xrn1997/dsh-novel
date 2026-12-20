// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react'
import type { Browser } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { coreDeps, hit, installWiringLifecycle, mountSearch, readsOf, snap } from '../client/wiring-harness.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { panelDocument } from './panel-theme.js'

describe.skipIf(!BROWSER_GATE_ENABLED)('搜索列表在不同面板宽度下的可读性', () => {
  let browser: Browser
  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)
  installWiringLifecycle()

  it.each([320, 375, 900])('%i px 下书名、来源数和条数可见，展开后阅读与加架可独立点击', async (width) => {
    const title = '星海夜航：从一间旧书店开始的漫长旅程'
    const sourceName = '云上书院·连载小说'
    const job = snap({
      keyword: '夜航',
      next: 1,
      added: [
        {
          sourceId: 's1',
          sourceName,
          status: 'verified',
          hits: [title, `《${title}》`].map((name, i) =>
            hit({
              title: name,
              author: '非常长的作者名字'.repeat(4),
              lastChapterName: i === 0 ? '第一百二十章 船灯如星' : '第一百一十九章 回港',
              url: `https://books.invalid/${i}`,
            }),
          ),
        },
      ],
    })
    const { container } = mountSearch(coreDeps({ apiGet: readsOf(job) }))
    const toggle = await screen.findByRole('button', { expanded: false, name: /展开 2 条/ })
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    try {
      await page.setContent(panelDocument(container.innerHTML, 'light'))
      const books = page.locator('[data-novel-books]')
      const main = books.getByRole('button', { expanded: false, name: /1 家源.*展开 2 条/ })
      expect(await main.isVisible()).toBe(true)
      for (const text of [title, /1 家源/, '展开 2 条']) {
        const label = main.getByText(text, { exact: true })
        expect(await label.isVisible(), String(text)).toBe(true)
        expect(
          await label.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight),
          String(text),
        ).toBe(true)
      }

      fireEvent.click(toggle)
      await page.setContent(panelDocument(container.innerHTML, 'dark'))
      expect(await books.getByRole('button', { expanded: true, name: /收起 2 条/ }).isVisible()).toBe(true)
      // 有最新章时省去与主行相同的书目，书源提供的不同写法仍然可见。
      expect(await books.getByText(title, { exact: true }).count()).toBe(1)
      const first = books.getByRole('button', { name: `阅读 ${title}`, exact: true })
      const second = books.getByRole('button', { name: `阅读 《${title}》`, exact: true })
      expect(await first.getByText('第一百二十章 船灯如星').isVisible()).toBe(true)
      expect(await second.getByText(`《${title}》`, { exact: true }).isVisible()).toBe(true)
      expect(await second.getByText('第一百一十九章 回港').isVisible()).toBe(true)
      expect(await books.getByRole('button', { name: /加书架/ }).count()).toBe(2)
      expect(await books.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      for (const button of await books.getByRole('button').all()) {
        await button.click({ trial: true, timeout: 2000 })
      }
    } finally {
      await page.close()
    }
  })

  it('书源误采长段文本时，窄屏展开第一本后仍看得见下一本', async () => {
    const title = '夜航'.repeat(300)
    const job = snap({
      keyword: '夜航',
      next: 1,
      added: [
        {
          sourceId: 's1',
          sourceName: '书院'.repeat(300),
          status: 'verified',
          hits: [
            hit({ title, lastChapterName: '章节'.repeat(300), url: 'https://books.invalid/1' }),
            hit({ title: '夜航归来', url: 'https://books.invalid/2' }),
          ],
        },
      ],
    })
    const { container } = mountSearch(coreDeps({ apiGet: readsOf(job) }))
    fireEvent.click(await screen.findByRole('button', { expanded: false, name: /^夜航夜航/ }))
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } })
    try {
      await page.setContent(panelDocument(container.innerHTML, 'light'))
      const books = page.locator('[data-novel-books]')
      expect(await books.getByRole('button', { expanded: true, name: new RegExp(title) }).isVisible()).toBe(true)
      const next = books.getByRole('button', { expanded: false, name: /夜航归来/ })
      expect(await next.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(640)
    } finally {
      await page.close()
    }
  })
})
