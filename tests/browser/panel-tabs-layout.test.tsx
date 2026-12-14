// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { NovelView } from '../../packages/client/src/app/views/NovelView.js'
import { routeStore } from '../../packages/client/src/app/store.js'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { must } from '../support/fixture.js'
import { launchBrowser } from './epub-host.js'

/**
 * 顶部 tab 行「问题反馈」入口的几何门（`DSH_BROWSER_GATE=1` 打开，默认跳过）。
 *
 * 「最右」是用户可见的对齐后果：入口右缘要贴住 tab 行的内容右缘（扣除行内边距），
 * 不能只靠它是最后一个 DOM 子节点来近似。窄屏折行后同样要贴内容右缘、不与 tab 重叠、
 * 不把整行撑出横向溢出。
 */

const ENABLED = BROWSER_GATE_ENABLED

interface Box {
  left: number
  right: number
  top: number
  bottom: number
}
interface Read {
  row: Box
  paddingRight: number
  paddingLeft: number
  link: Box
  buttons: Box[]
  rowScroll: number
  rowClient: number
}

describe.skipIf(!ENABLED)('浏览器几何：面板顶部 tab 行', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  async function measure(width: number): Promise<Read> {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToStaticMarkup(<NovelView />)
    const tabs = html.match(/<div class="novel-tabs"[\s\S]*?<\/div>/)?.[0]
    if (tabs === undefined) throw new Error('未找到顶部 tab 行')
    const page = await (await browser.newContext({ viewport: { width: width + 40, height: 400 } })).newPage()
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"><style>' +
        'html,body{margin:0}body{font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}' +
        NOVEL_CSS +
        '</style></head><body>' +
        `<div class="novel-root" data-novel data-novel-root data-novel-scope style="width:${width}px">${tabs}</div>` +
        '</body></html>',
    )
    const out = await page.evaluate(() => {
      const rect = (el: Element) => {
        const b = el.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }
      }
      const row = document.querySelector('.novel-tabs')
      const link = document.querySelector('.novel-tabs-issue')
      if (!(row instanceof HTMLElement) || !(link instanceof HTMLElement)) throw new Error('缺 tab 行或入口')
      const style = getComputedStyle(row)
      return {
        row: rect(row),
        paddingRight: Number.parseFloat(style.paddingRight),
        paddingLeft: Number.parseFloat(style.paddingLeft),
        link: rect(link),
        buttons: [...row.querySelectorAll('button')].map(rect),
        rowScroll: row.scrollWidth,
        rowClient: row.clientWidth,
      }
    })
    await page.context().close()
    return out
  }

  it('宽屏：入口右缘贴住 tab 行内容右缘，不与最后一枚 tab 重叠', async () => {
    const r = await measure(1280)
    expect(r.link.right, '最右入口应贴近内容右缘').toBeCloseTo(r.row.right - r.paddingRight, 0)
    const lastTab = must(r.buttons.at(-1), '最后一枚 tab')
    expect(r.link.left, '入口应排在最后一枚 tab 的右边').toBeGreaterThanOrEqual(lastTab.right)
    expect(r.link.top, '宽屏下入口与 tab 同一行').toBeLessThanOrEqual(lastTab.bottom)
  })

  it('窄屏折行：入口仍贴内容右缘，不重叠也不横向溢出', async () => {
    const r = await measure(360)
    expect(r.link.right, '折行后入口仍应贴内容右缘').toBeCloseTo(r.row.right - r.paddingRight, 0)
    expect(r.link.left, '入口不得越过内容左缘').toBeGreaterThanOrEqual(r.row.left + r.paddingLeft - 0.5)
    for (const button of r.buttons) {
      const overlapX = Math.min(r.link.right, button.right) - Math.max(r.link.left, button.left)
      const overlapY = Math.min(r.link.bottom, button.bottom) - Math.max(r.link.top, button.top)
      expect(overlapX <= 0 || overlapY <= 0, '入口不得与 tab 按钮重叠').toBe(true)
    }
    expect(r.rowScroll, '整行不得横向溢出').toBeLessThanOrEqual(r.rowClient)
  })
})
