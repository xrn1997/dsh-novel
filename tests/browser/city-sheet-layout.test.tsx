// @vitest-environment jsdom
/**
 * 书城与书籍详情浮层的几何门（`DSH_BROWSER_GATE=1` 打开，旧名 `DSH_EPUB_BROWSER` 仍认；默认整门跳过，`pnpm test` 不跑它）。
 * jsdom 量不到排版，而这两组问题只在真排版下现形：
 * ① 本源那一行放不下时，被挤走的是两颗动作钮与源名；
 * ② 中宽面板下自适应网格卡片不能被压扁，且深浅宿主主题下侧栏 / 卡片 / 选中蓝须正确自适应。
 *
 * 组件与样式都是**现物**：markup 由 `CityBookSheet` / `CityView` 自身产出，CSS 用发布用的
 * `NOVEL_CSS` 那一份——不在这里手抄类名结构，抄来的形状只会绿给自己看。不起服务、不读站点。
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import type { ExploreBook } from '@dsh-novel/shared/wire.js'
import { cityStore } from '../../packages/client/src/app/store.js'
import { CityBookSheet } from '../../packages/client/src/shelf/views/CityBookSheet.js'
import { CityView } from '../../packages/client/src/shelf/views/CityView.js'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { makeCoreDeps } from '../client/fake-deps.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'

const ENABLED = BROWSER_GATE_ENABLED

/** 一条真实形状：章名带打赏尾巴，长到会顶满一行 */
const book: ExploreBook = {
  name: '我加载了武道破限面板',
  author: null,
  bookUrl: 'https://example/bk/1',
  coverUrl: null,
  kind: '玄幻小说',
  lastChapter: '第919章 不立危墙 问道天河！（谢WII2万币打赏！）',
  intro: null,
  wordCount: null,
}

/** 一次量到的读数：本源那一行的几何 + 整层浮层里「最新」被说了几次 */
interface RowRects {
  drawerRight: number
  rowScroll: number
  rowClient: number
  whoWidth: number
  whoNeed: number
  pillW: number
  pillNeed: number
  pillH: number
  pillNeedH: number
  lastCount: number
  btn: Array<{ right: number; width: number }>
}

const probe = `(() => {
  const num = (v) => (typeof v === 'number' ? v : -1)
  const row = document.querySelector('.novel-city-srclist .novel-city-srcrow')
  const who = row.querySelector('.novel-city-srcrow-who')
  const pill = document.querySelector('.novel-city-tag')
  return JSON.stringify({
    drawerRight: num(document.querySelector('.novel-city-drawer').getBoundingClientRect().right),
    rowScroll: num(row.scrollWidth), rowClient: num(row.clientWidth),
    whoWidth: num(who.getBoundingClientRect().width), whoNeed: num(who.scrollWidth),
    pillW: num(pill.getBoundingClientRect().width), pillNeed: num(pill.scrollWidth),
    pillH: num(pill.getBoundingClientRect().height), pillNeedH: num(pill.scrollHeight),
    lastCount: [...document.querySelectorAll('.novel-city-drawer *')]
      .filter((e) => e.childElementCount === 0 && /^最新/.test(e.textContent ?? '')).length,
    btn: [...row.querySelectorAll('button')].map((b) => ({
      right: num(b.getBoundingClientRect().right), width: num(b.getBoundingClientRect().width),
    })),
  })
})()`

describe.skipIf(!ENABLED)('浏览器几何：书籍详情浮层的本源那一行', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  // 四道浏览器门并行时，冷启动的 Chromium 收尾可超过缺省 10s 钩子时限：只延这一颗，判据不动
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  async function measure(b: ExploreBook): Promise<RowRects> {
    const markup = renderToStaticMarkup(
      <CityBookSheet book={b} sourceId="s9" sourceName="笔趣阁" deps={makeCoreDeps()} onClose={() => {}} />,
    )
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 800 } })).newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>${NOVEL_CSS}</style></head>` +
        `<body><div class="novel-root"><div data-novel-view="city"><div class="novel-city">${markup}</div></div></div></body></html>`,
    )
    const out = JSON.parse(await page.evaluate(probe)) as RowRects
    await page.context().close()
    return out
  }

  /** 四条一起量：行不溢出、两颗钮还在浮层里、源名整句在场、「最新」全浮层只说一次且由头部说完 */
  function expectRowFits(m: RowRects): void {
    expect(m.btn.length, '行内两颗钮都在场').toBe(2)
    expect.soft(m.rowScroll, `本源那一行横向溢出 ${m.rowScroll - m.rowClient}px`).toBeLessThanOrEqual(m.rowClient)
    for (const b of m.btn) {
      expect.soft(b.right, '钮的右缘不许越过浮层右边界（越界即被裁，点不到）').toBeLessThanOrEqual(m.drawerRight)
      expect.soft(b.width, '钮不许被压窄到字折行').toBeGreaterThan(40)
    }
    expect.soft(m.whoWidth, '「笔趣阁」是这一行的身份，一个字都不许被省略号吃掉').toBeGreaterThanOrEqual(m.whoNeed)
    expect.soft(m.lastCount, '「最新」在浮层里只说一次').toBe(1)
    expect.soft(m.pillW, '那一句改由头部那颗 tag 整句说：宽度不许缺').toBeGreaterThanOrEqual(m.pillNeed)
    expect
      .soft(m.pillH, '那一句改由头部那颗 tag 整句说：高度不许缺（换行也要量够）')
      .toBeGreaterThanOrEqual(m.pillNeedH)
  }

  it('短章名本来就放得下（对照组：长文本才是触发条件，不是这一行天生装不下）', async () => {
    expectRowFits(await measure({ ...book, lastChapter: '第919章 不立危墙' }))
  })

  it('长章名不许把两颗动作钮挤出浮层，也不许把源名挤没', async () => {
    expectRowFits(await measure(book))
  })
})

describe.skipIf(!ENABLED)('浏览器几何与主题：书城满高双栏工作台与自适应书卡', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)
  afterEach(() => {
    cleanup()
    cityStore.set({ sourceId: null, kind: null })
  })

  async function renderRealCityMarkup(): Promise<string> {
    const sources = {
      sources: [
        { id: 's1', name: '半夏小说', groups: ['通常书源'], status: 'verified', kinds: ['现代情感', '穿越重生'] },
        { id: 's2', name: '多看阅读', groups: ['快速书源'], status: 'verified', kinds: ['玄幻'] },
      ],
    }
    const snap = {
      id: 'j1',
      sourceId: 's1',
      sourceName: '半夏小说',
      kind: '现代情感',
      phase: 'done',
      cancelled: false,
      page: 1,
      hasMore: true,
      startedAt: 1,
      books: [
        {
          name: '剑起长安',
          author: '青衫客',
          kind: '现代情感',
          wordCount: '120万字',
          bookUrl: 'https://a/1',
          lastChapter: '第 412 章 踏雪入关',
          intro: '长夜未央，剑气如霜，一段横跨九州的江湖旧事由此揭开序幕。',
          coverUrl: null,
        },
        {
          name: '半城风月',
          author: '沈念',
          kind: '现代情感',
          wordCount: '86万字',
          bookUrl: 'https://a/2',
          lastChapter: '第 30 章 归途',
          intro: '旧城烟雨里的重逢故事。',
          coverUrl: null,
        },
        {
          name: '星海漫游',
          author: '林远',
          kind: '科幻',
          wordCount: '200万字',
          bookUrl: 'https://a/3',
          lastChapter: '第 88 章 跃迁',
          intro: '跨越光年的观测者手记。',
          coverUrl: null,
        },
      ],
    }
    const deps = makeCoreDeps({
      apiGet: vi.fn(async (p: string) => (p.includes('kinds') ? sources : { job: snap })),
      apiSend: vi.fn(async () => ({ jobId: 'j1' })),
      apiEventStream: vi.fn(async (_p: string, onFrame: (data: string) => void) => {
        onFrame(JSON.stringify({ job: snap }))
      }),
    })
    const { container } = render(<CityView deps={deps} />)
    await waitFor(() => expect(screen.getByText('剑起长安')).toBeTruthy())
    return container.innerHTML
  }

  it('920px 中宽面板下自适应网格卡片宽裕（≥240px）且无横向溢出', async () => {
    const cityMarkup = await renderRealCityMarkup()
    const page = await (await browser.newContext({ viewport: { width: 920, height: 860 } })).newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{height:100%;margin:0}${NOVEL_CSS}</style></head>` +
        `<body><div class="novel-root" data-novel-root data-novel-scope style="height:860px"><div class="novel-main" data-novel-main>${cityMarkup}</div></div></body></html>`,
    )
    const out = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.novel-city-card')].map((el) => ({
        width: el.getBoundingClientRect().width,
        scroll: el.scrollWidth,
        client: el.clientWidth,
      }))
      const city = document.querySelector('.novel-city')
      const view = document.querySelector('[data-novel-view="city"]')
      return {
        cards,
        cityHeight: city ? city.getBoundingClientRect().height : 0,
        viewHeight: view ? view.getBoundingClientRect().height : 0,
      }
    })
    await page.context().close()

    expect(out.cards.length).toBe(3)
    expect(out.cityHeight, '书城双栏工作台应撑满视图区').toBeGreaterThan(780)
    for (const card of out.cards) {
      expect.soft(card.width, '中宽面板下卡片不应被压扁到 <240px').toBeGreaterThanOrEqual(240)
      expect.soft(card.scroll, '卡片内容不应横向溢出').toBeLessThanOrEqual(card.client)
    }
  })

  it.each(['light', 'dark'] as const)('%s 下源、选中分类和书名均可读', async (theme) => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } })
    try {
      await page.setContent(panelDocument(await renderRealCityMarkup(), theme))
      const source = page.getByRole('button', { name: /半夏小说/, expanded: true })
      const kind = page.getByRole('button', { name: '现代情感', pressed: true })
      const book = page.getByRole('button', { name: /剑起长安/ })
      for (const locator of [source, kind, book]) {
        expect(await contrastRatio(locator)).toBeGreaterThanOrEqual(4.5)
      }
      expect(await kind.evaluate((el) => getComputedStyle(el).color)).not.toBe(
        await page.getByRole('button', { name: '穿越重生' }).evaluate((el) => getComputedStyle(el).color),
      )
    } finally {
      await page.close()
    }
  })
})
