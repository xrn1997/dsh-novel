// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Browser, Page } from 'playwright'
import { BROWSER_GATE_ENABLED, browserFixture, box as bounds } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'
import type { FixtureConfig } from './listen-from-fixture.js'

declare const ListenFixture: typeof import('./listen-from-fixture.js')
let script = ''
const errors: string[] = []

async function openFixture(
  browser: Browser,
  config: FixtureConfig,
  viewport: { width: number; height: number },
): Promise<Page> {
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' })
  page.setDefaultTimeout(5000)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    if (route.request().isNavigationRequest())
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: panelDocument('', 'light') })
    return route.abort()
  })
  await page.goto('https://novel-browser.invalid/')
  await page.addScriptTag({ content: script })
  await page.evaluate((opts) => ListenFixture.mount(opts), config)
  await page.locator('[data-pidx="0"]').first().waitFor()
  if (config.variant === 'page') {
    await page.locator('[data-novel-book-track][aria-busy="false"]').waitFor()
    if (config.spread) {
      const number = page.locator('[data-novel-page-num]')
      const initial = await number.textContent()
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => number.textContent()).not.toBe(initial)
    }
    if (config.alignWithHint)
      await page.evaluate(() => {
        const hint = document.querySelector('[data-novel-prev-hint]')
        const heading = document.querySelector('[data-novel-heading]')
        const p = document.querySelector('[data-pidx="0"]')
        if (!hint || !(heading instanceof HTMLElement) || !p) throw new Error('缺少翻页提示或正文')
        const first = p.getClientRects()[0]
        if (!first) throw new Error('缺少首栏正文片段')
        const offset = hint.getBoundingClientRect().top - first.top
        heading.style.paddingBottom = `${Math.max(0, offset)}px`
      })
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      }),
  )
  return page
}

const listenButton = (page: Page) => page.getByRole('button', { name: '从本段听', exact: true })

async function buttonOf(page: Page) {
  const button = listenButton(page)
  await button.waitFor()
  return bounds(button)
}

type Rect = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>
function overlaps(a: Rect, b: Rect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}
function expectWithin(button: Rect, bounds: Rect) {
  expect(button.left).toBeGreaterThanOrEqual(bounds.left)
  expect(button.right).toBeLessThanOrEqual(bounds.right)
  expect(button.top).toBeGreaterThanOrEqual(bounds.top)
  expect(button.bottom).toBeLessThanOrEqual(bounds.bottom)
}

async function pageRects(page: Page) {
  return page.evaluate(() => {
    const read = (r: DOMRect) => ({
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    })
    const clipEl = document.querySelector('[data-novel-spread]')
    const paragraph = document.querySelector('[data-novel-book-track] [data-pidx="0"]')
    if (!(clipEl instanceof HTMLElement) || !(paragraph instanceof HTMLElement)) {
      throw new Error('missing page fixture nodes')
    }
    const clip = clipEl.getBoundingClientRect()
    const visible = Array.from(paragraph.getClientRects())
      .filter(
        (r) =>
          r.width > 0 &&
          r.height > 0 &&
          r.right > clip.left + 0.5 &&
          r.left < clip.right - 0.5 &&
          r.bottom > clip.top + 0.5 &&
          r.top < clip.bottom - 0.5,
      )
      .map(read)
      .sort((a, b) => a.left - b.left)
    return {
      clip: read(clip),
      visible,
      viewport: { left: 0, top: 0, right: innerWidth, bottom: innerHeight },
      lineHeight: Number.parseFloat(getComputedStyle(paragraph).lineHeight),
    }
  })
}

describe.skipIf(!BROWSER_GATE_ENABLED)('浏览器几何：从本段听（悬停微按钮 / 选区 / 三模式）', () => {
  let browser: Browser

  beforeAll(async () => {
    script = await browserFixture(new URL('./listen-from-fixture.tsx', import.meta.url), 'ListenFixture')
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)
  afterEach(async () => {
    for (const ctx of browser.contexts()) await ctx.close()
    expect(errors.splice(0)).toEqual([])
  })

  it('双栏翻页跨栏长段：第一屏与第二屏左右栏悬停都锚定所在栏首行，不出负坐标', async () => {
    for (const spread of [0, 1]) {
      const page = await openFixture(browser, { variant: 'page', spread }, { width: 1280, height: 900 })
      const info = await pageRects(page)
      expect(info.visible, `第 ${spread + 1} 屏应有两栏可见片段`).toHaveLength(2)
      for (const rect of info.visible) {
        const hoverX = rect.left + Math.min(rect.width / 2, 80)
        const hoverY = rect.top + 14
        await page.mouse.move(hoverX, hoverY)
        // 跨栏时旧按钮可能还在，等锚点进入当前栏再测量。
        await expect
          .poll(async () => {
            const button = await buttonOf(page)
            return button.right <= rect.left && button.right > rect.left - rect.width / 2
          })
          .toBe(true)
        const box = await buttonOf(page)
        // 左侧对齐本栏，首行正中可点击。栏内小幅移动不能导致按钮跳动。
        expect(box.top + box.height / 2).toBeCloseTo(Math.max(rect.top, info.clip.top) + info.lineHeight / 2, 0)
        await page.mouse.move(hoverX + 5, hoverY + 3)
        const moved = await buttonOf(page)
        expect(moved.left).toBeCloseTo(box.left, 0)
        expect(moved.top).toBeCloseTo(box.top, 0)
        expectWithin(box, info.viewport)
        expect(await listenButton(page).getAttribute('data-placement')).toBe('gutter')
      }
    }
  })

  it('窄窗大字下按钮完整可见，与翻页提示同高时移入段内避让', async () => {
    for (const alignWithHint of [false, true]) {
      const page = await openFixture(
        browser,
        alignWithHint ? { variant: 'page', alignWithHint } : { variant: 'page', narrow: true, fontSize: 24 },
        alignWithHint ? { width: 1280, height: 900 } : { width: 320, height: 640 },
      )
      const info = await pageRects(page)
      const rect = info.visible[0]
      if (!rect) throw new Error('没有可见的第一栏')
      await page.mouse.move(rect.left + 40, rect.top + 20)
      const box = await buttonOf(page)
      expectWithin(box, info.viewport)
      const hint = await bounds(page.locator('[data-novel-prev-hint]'))
      expect(overlaps(box, hint), '不挡住左翻页提示').toBe(false)
      if (alignWithHint) expect(await listenButton(page).getAttribute('data-placement')).toBe('inset')
    }
  })

  it('鼠标从正文移入按钮仍可点击，从本段起播且不翻页', async () => {
    const page = await openFixture(browser, { variant: 'page', spread: 0 }, { width: 1280, height: 900 })
    const info = await pageRects(page)
    const rect = info.visible[0]
    if (!rect) throw new Error('没有可见的第一栏')
    await page.mouse.move(rect.left + 80, rect.top + 14)
    const before = await buttonOf(page)
    // 默认色对纸底 ≥3:1 非文本对比度
    const contrast = await contrastRatio(listenButton(page), page.locator('[data-fixture-paper]'))
    expect(contrast).toBeGreaterThanOrEqual(3)

    // 从正文跨过左缘缝隙平滑移到按钮：延迟收起被取消，按钮不中断
    await page.mouse.move(before.left + before.width / 2, before.top + before.height / 2, { steps: 8 })
    await page.waitForTimeout(260)
    const after = await buttonOf(page)
    expect(after.left).toBeCloseTo(before.left, 0)
    expect(after.top).toBeCloseTo(before.top, 0)

    const number = page.locator('[data-novel-page-num]')
    const initial = await number.textContent()
    await page.mouse.click(before.left + before.width / 2, before.top + before.height / 2)
    await expect.poll(() => page.evaluate(() => ListenFixture.starts)).toEqual([{ chapterIndex: 0, paragraphIndex: 0 }])
    await listenButton(page).waitFor({ state: 'hidden' })
    expect(await number.textContent()).toBe(initial)
  })

  it('真实鼠标拖选正文不弹悬停钮、不弹选区胶囊', async () => {
    const page = await openFixture(browser, { variant: 'scroll' }, { width: 1280, height: 900 })
    const rect = await bounds(page.locator('[data-pidx="2"]'))
    const startX = rect.left + 60
    const startY = rect.top + 14
    await page.mouse.move(startX, startY)
    await listenButton(page).waitFor()
    await page.mouse.down()
    await page.mouse.move(rect.left + Math.min(rect.width - 20, 260), startY, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(300)
    const selected = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '')
    expect(selected.length, '拖选确实选中了正文').toBeGreaterThan(0)
    expect(await listenButton(page).count(), '鼠标拖选不弹任何钮').toBe(0)
  })

  it('滚动模式宽窗靠段外放置，窄窗移入段内且不裁切', async () => {
    for (const { width, height, placement } of [
      { width: 1280, height: 900, placement: 'gutter' },
      { width: 360, height: 700, placement: 'inset' },
    ]) {
      const page = await openFixture(browser, { variant: 'scroll' }, { width, height })
      const rect = await bounds(page.locator('[data-pidx="2"]'))
      await page.mouse.move(rect.left + 60, rect.top + 16)
      const button = await buttonOf(page)
      expect(await listenButton(page).getAttribute('data-placement')).toBe(placement)
      expectWithin(button, { left: 0, top: 0, right: width, bottom: height })
      if (placement === 'gutter') expect(button.right).toBeLessThanOrEqual(rect.left)
      else expect(button.left).toBeGreaterThanOrEqual(rect.left)
    }
  })

  for (const shape of [
    { name: '宽屏', width: 1280, height: 900, stageLeft: 120, stageTop: 60 },
    { name: '窄屏', width: 420, height: 800, stageLeft: 20, stageTop: 40 },
  ]) {
    it(`摸鱼舞台（${shape.name}、舞台有偏移）：按钮不偏位不被遮挡，打开菜单时收起`, async () => {
      const page = await openFixture(
        browser,
        { variant: 'moyu', stageLeft: shape.stageLeft, stageTop: shape.stageTop },
        { width: shape.width, height: shape.height },
      )
      const p = page.locator('[data-turn-index] [data-pidx="0"]').first()
      const read = {
        p: await bounds(p),
        stage: await bounds(page.locator('[data-novel-moyu]')),
        lineHeight: await p.evaluate((el) => Number.parseFloat(getComputedStyle(el).lineHeight)),
      }
      await page.mouse.move(read.p.left + 60, read.p.top + 12)
      const button = listenButton(page)
      const box = await buttonOf(page)
      const placement = await button.getAttribute('data-placement')
      if (shape.width <= 420) {
        expect(placement).toBe('inset')
        expect(box.left).toBeCloseTo(read.p.left, 0)
      } else {
        expect(placement).toBe('gutter')
        expect(box.right).toBeLessThanOrEqual(read.p.left)
        expect(box.top + box.height / 2).toBeCloseTo(read.p.top + read.lineHeight / 2, 0)
      }
      expectWithin(box, read.stage)
      // 真正点按按钮中心，遮挡也会使起播断言失败。
      await page.mouse.click(box.left + box.width / 2, box.top + box.height / 2)
      await expect
        .poll(() => page.evaluate(() => ListenFixture.starts))
        .toEqual([{ chapterIndex: 0, paragraphIndex: 0 }])
      await page.mouse.move(read.p.left + 80, read.p.top + 15)
      await button.waitFor()
      // 让指针停在正文，用键盘打开菜单，排除移出段落导致的自动收起。
      const more = page.getByRole('button', { name: '更多操作' })
      await more.focus()
      await page.keyboard.press('Enter')
      const menu = page.getByRole('menu', { name: '更多操作' })
      await menu.waitFor()
      await button.waitFor({ state: 'hidden' })
      await menu.getByRole('menuitem').first().click({ trial: true })
    })
  }

  for (const decorated of ['list', 'blockquote'] as const) {
    it(`摸鱼装饰段落（${decorated === 'list' ? '列表' : '引用'}）：gutter 落在装饰块外侧，不盖住标记或竖线`, async () => {
      const page = await openFixture(
        browser,
        { variant: 'moyu', decorated, stageLeft: 120, stageTop: 40 },
        { width: 1280, height: 900 },
      )
      const p = await bounds(page.locator('[data-turn-index="0"] [data-pidx="1"]'))
      const decoration = await bounds(page.locator('[data-turn-index="0"]').locator('ul, blockquote').first())
      await page.mouse.move(p.left + 60, p.top + 12)
      const box = await buttonOf(page)
      expect(await listenButton(page).getAttribute('data-placement')).toBe('gutter')
      expect(box.right, '不盖住列表标记或引用竖线').toBeLessThanOrEqual(decoration.left)
    })
  }

  it('滚动模式下，靠近吸底听书条的段落仍可点按起播', async () => {
    const page = await openFixture(browser, { variant: 'scroll', withTtsBar: true }, { width: 1280, height: 900 })
    const controls = page.getByRole('group', { name: '听书', exact: true })
    const target = await controls.evaluate((bar) => {
      const spacer = document.querySelector('[data-spacer]')
      const p = document.querySelector('[data-pidx="2"]')
      if (!(spacer instanceof HTMLElement) || !(p instanceof HTMLElement)) {
        throw new Error('missing scroll bottom fixture nodes')
      }
      const barTop = bar.getBoundingClientRect().top
      const nextHeight = (parseFloat(spacer.style.height) || 0) + (barTop - 4 - p.getBoundingClientRect().top)
      spacer.style.height = `${nextHeight}px`
      const r = p.getBoundingClientRect()
      return { left: r.left, top: r.top }
    })
    await page.mouse.move(target.left + 100, target.top + 2)
    const box = await buttonOf(page)
    expect(overlaps(box, await bounds(controls)), '悬停钮不与听书条重叠').toBe(false)
    await page.mouse.click(box.center, box.top + box.height / 2)
    await expect.poll(() => page.evaluate(() => ListenFixture.starts)).toEqual([{ chapterIndex: 0, paragraphIndex: 2 }])
  })

  it('摸鱼模式下，靠近输入座的段落仍可点按起播', async () => {
    const moyu = await openFixture(
      browser,
      { variant: 'moyu', stageLeft: 120, stageTop: 40 },
      { width: 1280, height: 900 },
    )
    const target = await moyu.evaluate(() => {
      const p = document.querySelector('[data-pidx="1"]')
      const seat = document.querySelector('[data-novel-moyu-seat]')
      if (!(p instanceof HTMLElement) || !(seat instanceof HTMLElement)) {
        throw new Error('missing moyu bottom fixture nodes')
      }
      const seatRect = seat.getBoundingClientRect()
      // 段顶露在输入座上方 4px，其余藏在输入座带内：测试悬停微按钮不跟着落进输入座后面
      Object.assign(p.style, {
        position: 'fixed',
        left: `${seatRect.left + 40}px`,
        top: `${seatRect.top - 4}px`,
        width: '360px',
        margin: '0',
      })
      const r = p.getBoundingClientRect()
      return { left: r.left, top: r.top }
    })
    await moyu.mouse.move(target.left + 100, target.top + 2)
    const box = await buttonOf(moyu)
    expect(overlaps(box, await bounds(moyu.locator('[data-novel-moyu-seat]'))), '悬停钮不与输入座重叠').toBe(false)
    await moyu.mouse.click(box.center, box.top + box.height / 2)
    await expect.poll(() => moyu.evaluate(() => ListenFixture.starts)).toEqual([{ chapterIndex: 0, paragraphIndex: 1 }])
  })

  it('摸鱼键盘选区贴近舞台右侧或输入座时，朗读按钮留在可见正文内', async () => {
    const page = await openFixture(
      browser,
      { variant: 'moyu', stageLeft: 300, stageTop: 100, stageWidth: 420, stageHeight: 460 },
      { width: 1280, height: 900 },
    )
    const stage = await bounds(page.locator('[data-novel-moyu]'))
    const seat = await bounds(page.locator('[data-novel-moyu-seat]'))
    const paragraph = page.locator('[data-pidx="2"]')
    for (const edge of ['right', 'bottom'] as const) {
      await paragraph.evaluate(
        (p, { edge, stage, seat }) => {
          if (!(p instanceof HTMLElement)) throw new Error('缺少可选段落')
          Object.assign(p.style, {
            position: 'fixed',
            left: `${edge === 'right' ? stage.right - 26 : stage.left + 40}px`,
            top: `${stage.top + 90}px`,
            width: edge === 'right' ? '20px' : '40px',
            margin: '0',
          })
          if (edge === 'bottom') p.style.top = `${seat.top - 2 - p.getBoundingClientRect().height}px`
          const selection = window.getSelection()
          selection?.selectAllChildren(p)
        },
        { edge, stage, seat },
      )
      await page.keyboard.press('Shift+ArrowRight')
      const button = await buttonOf(page)
      expectWithin(button, { ...stage, bottom: seat.top })
      await page.evaluate(() => window.getSelection()?.removeAllRanges())
      await listenButton(page).waitFor({ state: 'hidden' })
    }
  })
})
