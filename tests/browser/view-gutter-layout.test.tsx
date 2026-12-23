// @vitest-environment node
/**
 * 顶层视图左缘对齐门（`DSH_BROWSER_GATE=1` 打开，默认跳过）。
 *
 * 书架与书源管理、设置页并列 tab，页头左缘必须落在同一条线上：书架内容走 `.novel-wrap`，
 * 书源管理走视图根的左内边距，两者分别在宽档用 sp-6、窄档用 sp-5。jsdom 量不到排版，
 * 这里用真浏览器量页面标题的左缘，逐档比对。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { ShelfView } from '../../packages/client/src/shelf/views/ShelfView.js'
import { panelShelf } from '../../packages/client/src/shelf/panel-shelf.js'
import { SettingsSection } from '../../packages/client/src/sources/views/SettingsSection.js'
import { NovelStyles } from '../../packages/client/src/styles.js'
import { makeCoreDeps, makeDeps } from '../client/fake-deps.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'

const ENABLED = BROWSER_GATE_ENABLED

function shelfMarkup(width: number): string {
  panelShelf.set({ books: [], error: null, filter: 'all', keyword: '' })
  return renderToStaticMarkup(
    <div className="novel-root" data-novel-root data-novel-scope style={{ width }}>
      <NovelStyles />
      <ShelfView deps={makeCoreDeps()} />
    </div>,
  )
}

function sourcesMarkup(width: number): string {
  return renderToStaticMarkup(
    <div className="novel-root" data-novel-root data-novel-scope style={{ width }}>
      <NovelStyles />
      <SettingsSection withStyles={false} deps={makeDeps()} />
    </div>,
  )
}

function settingsMarkup(width: number): string {
  return renderToStaticMarkup(
    <div className="novel-root" data-novel-root data-novel-scope style={{ width }}>
      <NovelStyles />
      <div className="novel-view" data-novel-view="settings">
        <div className="novel-cfg">
          <header className="novel-cfg-head">
            <div className="novel-cfg-title">
              <h3>设置</h3>
            </div>
          </header>
        </div>
      </div>
    </div>,
  )
}

describe.skipIf(!ENABLED)('浏览器几何：书架、书源管理与设置页的左缘对齐', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  async function leftOf(markup: string, selector: string): Promise<number> {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 800 } })).newPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style></head>` +
          `<body>${markup}</body></html>`,
      )
      return await page.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (!(el instanceof HTMLElement)) throw new Error(`缺元素：${sel}`)
        return el.getBoundingClientRect().left
      }, selector)
    } finally {
      await page.context().close()
    }
  }

  it.each([1680, 1280, 700, 621, 620, 500])('%ipx：书架、书源管理与设置页标题左缘对齐', async (width) => {
    const shelf = await leftOf(shelfMarkup(width), '.novel-shelf-title')
    const sources = await leftOf(sourcesMarkup(width), '[data-novel-source-list] strong')
    const settings = await leftOf(settingsMarkup(width), '.novel-cfg-head h3')
    expect(Math.abs(shelf - sources), `书架左缘 ${shelf}px，书源管理左缘 ${sources}px`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(shelf - settings), `书架左缘 ${shelf}px，设置页左缘 ${settings}px`).toBeLessThanOrEqual(0.5)
  })
})
