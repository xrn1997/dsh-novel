// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { NovelView } from '../../packages/client/src/app/views/NovelView.js'
import { routeStore } from '../../packages/client/src/app/store.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { must } from '../support/fixture.js'
import { launchBrowser } from './epub-host.js'

/**
 * 顶部 tab 行「问题反馈」入口的几何门（`DSH_BROWSER_GATE=1` 打开，默认跳过）。
 *
 * 「最右」是用户可见的对齐后果：入口右缘要贴住 tab 行的内容右缘（扣除行内边距），
 * 不能只靠它是最后一个 DOM 子节点来近似。窄屏收起文字后同样要贴内容右缘、不与 tab 重叠、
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
    const page = await (await browser.newContext({ viewport: { width: width + 40, height: 400 } })).newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0} body{width:${width}px;font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
      </style></head><body>${html}</body></html>`,
    )
    const out = await page.evaluate(() => {
      const rect = (el: Element) => {
        const b = el.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }
      }
      const row = document.querySelector('[role="group"][aria-label="小说视图导航"]')
      const link = row?.querySelector('a')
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

  it.each([320, 360, 451, 581, 685])('%ipx：入口与全部页签同排，靠右且不重叠', async (width) => {
    const r = await measure(width)
    expect(r.buttons).toHaveLength(4)
    expect(r.link.right, '入口仍应贴内容右缘').toBeCloseTo(r.row.right - r.paddingRight, 0)
    expect(r.link.left, '入口不得越过内容左缘').toBeGreaterThanOrEqual(r.row.left + r.paddingLeft - 0.5)
    for (const button of r.buttons) {
      const overlapX = Math.min(r.link.right, button.right) - Math.max(r.link.left, button.left)
      const overlapY = Math.min(r.link.bottom, button.bottom) - Math.max(r.link.top, button.top)
      expect(overlapY, '反馈入口与页签须在同一行').toBeGreaterThan(0)
      expect(overlapX, '入口不得与 tab 按钮重叠').toBeLessThanOrEqual(0)
    }
    expect(r.rowScroll, '整行不得横向溢出').toBeLessThanOrEqual(r.rowClient)
  })
})
