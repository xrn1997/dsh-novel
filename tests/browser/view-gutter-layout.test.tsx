// @vitest-environment node
/**
 * 顶层视图左缘对齐门（`DSH_BROWSER_GATE=1` 打开，默认跳过）。
 *
 * 在真实视口比较三个并列页面的标题左缘。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { ShelfView } from '../../packages/client/src/shelf/views/ShelfView.js'
import { panelShelf } from '../../packages/client/src/shelf/panel-shelf.js'
import { SettingsSection } from '../../packages/client/src/sources/views/SettingsSection.js'
import { NovelStyles } from '../../packages/client/src/styles.js'
import { makeCoreDeps, makeDeps } from '../client/fake-deps.js'
import { NovelConfigPageView } from '../../packages/client/src/sources/config-page.js'
import { zhTranslate } from '../../packages/client/src/copy/index.js'
import { actions, fields } from './config-fixture.js'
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
        <NovelConfigPageView
          t={zhTranslate}
          writable
          fields={fields}
          dirty={false}
          invalid={false}
          saving={false}
          failure={null}
          {...actions}
        />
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
    const shelf = await leftOf(shelfMarkup(width), '[data-novel-view="shelf"] h1')
    const sources = await leftOf(sourcesMarkup(width), '[data-novel-source-list] [role="heading"]')
    const settings = await leftOf(settingsMarkup(width), '[data-novel-view="settings"] header h3')
    expect(Math.abs(shelf - sources), `书架左缘 ${shelf}px，书源管理左缘 ${sources}px`).toBeLessThanOrEqual(0.5)
    expect(Math.abs(shelf - settings), `书架左缘 ${shelf}px，设置页左缘 ${settings}px`).toBeLessThanOrEqual(0.5)
  })
})
