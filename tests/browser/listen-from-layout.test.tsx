// @vitest-environment node
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Browser, Page } from 'playwright'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser, REPO } from './epub-host.js'
import { contrastRatio } from './panel-theme.js'

/**
 * 「从本段听」真浏览器几何门（`DSH_BROWSER_GATE=1` 打开）。
 *
 * 加载发布用的 `NOVEL_CSS` + 用真实 hook / 组件驱动的交互夹具（esbuild 现打 IIFE）：
 * ① 双栏翻页跨栏长段在第一屏 / 第二屏的左右栏分别悬停，按钮锚定所在栏首行、不出负坐标；
 * ② 窄窗口 / 大字号降级 inset 不裁切，左翻页提示区域冲突时避让 `.novel-book-zone-hint`；
 * ③ 真实鼠标从正文移入按钮不断裂，点击内部 `<svg>/<path>` 触发起播且不触达书页点击链；
 * ④ 真实鼠标拖选不弹悬停钮、不弹选区胶囊；
 * ⑤ 摸鱼舞台（宽屏 / 窄屏、舞台有偏移）：按钮不被舞台遮挡、不偏位，且低于打开的菜单面。
 */

const ENABLED = BROWSER_GATE_ENABLED

interface FixtureConfig {
  variant: 'page' | 'scroll' | 'moyu'
  spread?: number
  narrow?: boolean
  pushDown?: number
  fontSize?: number
  stageLeft?: number
  stageTop?: number
  stageWidth?: number
  stageHeight?: number
  withTtsBar?: boolean
  decorated?: 'list' | 'blockquote'
}

const FIXTURE_ENTRY = `
import { useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { ListenFromButton, useListenFromParagraph } from './packages/client/src/reader/views/listen-from-paragraph.tsx'

const LONG =
  '这是一段用来测试多栏跨页长段落定位的正文内容，它在多栏排版中会继续换栏显示。'.repeat(140)

function record(at) {
  window.__listens = (window.__listens || []).concat([at])
}

function Pager(props) {
  const rdrRef = useRef(null)
  const trackRef = useRef(null)
  const listenFrom = useListenFromParagraph({
    containerRef: trackRef,
    mountRef: rdrRef,
    kind: 'page',
    clipSelector: '.novel-book-track-clip',
    stageSelector: '.novel-book-stage',
    liveActive: false,
    suppressed: false,
  })
  useEffect(function () {
    document.body.setAttribute('data-fixture-ready', '')
  }, [])
  const narrow = props.narrow === true
  const cols = narrow ? 1 : 2
  const columnWidth = narrow ? 250 : 300
  const gap = narrow ? 32 : 64
  const contentWidth = cols * columnWidth + (cols - 1) * gap
  const stride = (columnWidth + gap) * cols
  const pageHeight = narrow ? 420 : 520
  const trackStyle = {
    width: contentWidth,
    height: pageHeight,
    fontSize: props.fontSize || 18,
    lineHeight: 1.8,
    columnCount: cols,
    columnWidth,
    columnGap: gap,
    transform: 'translate3d(' + -(props.spread || 0) * stride + 'px, 0, 0)',
  }
  const shellStyle = { width: contentWidth + 40, '--novel-book-page-h': pageHeight + 'px' }
  return (
    <div data-novel-scope style={{ width: '100vw', height: '100vh', overflow: 'hidden' }}>
      <div
        ref={rdrRef}
        className="novel-rdr is-paged"
        style={{ height: '100vh', '--novel-paper': '#f7f3e8', '--novel-paper-ink': '#222222' }}
      >
        <div className="novel-rdr-bar" style={{ minHeight: 48, flex: 'none' }} />
        <div className="novel-rdr-main">
          <div
            className="novel-book-stage"
            data-page-layout={cols === 2 ? 'spread' : 'single'}
            data-page-anim="none"
          >
            <div className={cols === 2 ? 'novel-book-cover is-spread' : 'novel-book-cover is-single'}>
              <div
                className={cols === 2 ? 'novel-book-shell is-spread' : 'novel-book-shell is-single'}
                style={shellStyle}
                onClick={function () {
                  window.__pageClicks = (window.__pageClicks || 0) + 1
                }}
              >
                <span className="novel-book-zone-hint left" aria-hidden="true">
                  <span style={{ width: 14, height: 14 }} />
                </span>
                <span className="novel-book-zone-hint right" aria-hidden="true" />
                <div className="novel-book-viewport" style={{ width: contentWidth, height: pageHeight }}>
                  <div className="novel-book-track-clip" style={{ width: contentWidth, height: pageHeight }}>
                    <div ref={trackRef} className="novel-book-track is-settled" style={trackStyle}>
                      <div data-chapter="0" className="novel-book-chapter">
                        {props.pushDown ? <div aria-hidden="true" style={{ height: props.pushDown }} /> : null}
                        <p data-pidx="0">{LONG}</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <ListenFromButton
          at={listenFrom.at}
          variant="paper"
          buttonHandlers={listenFrom.buttonHandlers}
          onClear={listenFrom.clear}
          onListen={record}
        />
      </div>
    </div>
  )
}

function Reader(props) {
  const rdrRef = useRef(null)
  const bodyRef = useRef(null)
  const ttsBarRef = useRef(null)
  const listenFrom = useListenFromParagraph({
    containerRef: bodyRef,
    mountRef: rdrRef,
    kind: 'scroll',
    topInset: function () {
      return 48
    },
    bottomInset: function () {
      return ttsBarRef.current ? ttsBarRef.current.getBoundingClientRect().height : 0
    },
    liveActive: false,
    suppressed: false,
  })
  useEffect(function () {
    document.body.setAttribute('data-fixture-ready', '')
  }, [])
  const paras = Array.from({ length: 32 }, function (_, index) {
    return (
      <p key={index} data-pidx={index}>
        第 {index + 1} 段：这是一段用于悬停与拖选验证的连续滚动正文内容，篇幅足够长以便滚动容器真的可滚。
      </p>
    )
  })
  return (
    <div data-novel-scope style={{ width: '100vw', height: '100vh', overflow: 'hidden' }}>
      <div className="novel-main" style={{ height: '100vh' }}>
        <div
          ref={rdrRef}
          className="novel-rdr"
          style={{ minHeight: '100vh', '--novel-paper': '#f7f3e8', '--novel-paper-ink': '#222222' }}
        >
          <div
            className="novel-rdr-bar"
            style={{ position: 'sticky', top: 0, zIndex: 12, background: '#f7f3e8', minHeight: 48, flex: 'none' }}
          />
          <div className="novel-rdr-main">
            <div
              ref={bodyRef}
              className="novel-rdr-body"
              style={{ fontSize: 18, lineHeight: 1.8, '--novel-measure': '680px' }}
            >
              {props.cfg.withTtsBar ? <div data-spacer="" aria-hidden="true" /> : null}
              <div data-chapter="0">{paras}</div>
            </div>
          </div>
          <ListenFromButton
            at={listenFrom.at}
            variant="paper"
            buttonHandlers={listenFrom.buttonHandlers}
            onClear={listenFrom.clear}
            onListen={record}
          />
          {props.cfg.withTtsBar ? (
            <div ref={ttsBarRef} className="novel-tts-bar" style={{ height: 54 }}>
              <button type="button" style={{ marginLeft: 16, width: 90, height: 30 }}>
                上一段
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function Moyu(props) {
  const stageRef = useRef(null)
  const scrollRef = useRef(null)
  const listenFrom = useListenFromParagraph({
    containerRef: scrollRef,
    mountRef: stageRef,
    kind: 'moyu',
    liveActive: false,
    suppressed: false,
  })
  useEffect(function () {
    document.body.setAttribute('data-fixture-ready', '')
  }, [])
  const left = props.cfg.stageLeft || 0
  const top = props.cfg.stageTop || 0
  const stageStyle = {
    left: left + 'px',
    top: top + 'px',
    width: props.cfg.stageWidth ? props.cfg.stageWidth + 'px' : 'calc(100vw - ' + left + 'px)',
    height: props.cfg.stageHeight ? props.cfg.stageHeight + 'px' : 'calc(100vh - ' + top + 'px)',
  }
  return (
    <div data-novel-scope style={{ width: '100vw', height: '100vh' }}>
      <div ref={stageRef} className="novel-moyu-stage" data-novel-moyu role="dialog" aria-modal="true" style={stageStyle}>
        <div className="novel-moyu-shell">
          <main className="novel-moyu-main">
            <div className="novel-moyu-body">
              <div ref={scrollRef} className="novel-moyu-scroll" tabIndex={-1}>
                <div className="novel-moyu-view-area">
                  <div className="novel-moyu-flow-wrap">
                    <div className="novel-moyu-column">
                      <section className="novel-moyu-turn" data-turn-index="0">
                        {props.cfg.decorated === 'list' ? (
                          <div className="novel-moyu-assistant-body">
                            <ul>
                              <li className="novel-moyu-p" data-pidx="0">{LONG}</li>
                            </ul>
                          </div>
                        ) : props.cfg.decorated === 'blockquote' ? (
                          <div className="novel-moyu-assistant-body">
                            <blockquote>
                              <p className="novel-moyu-p" data-pidx="0">{LONG}</p>
                            </blockquote>
                          </div>
                        ) : (
                          <>
                            <p className="novel-moyu-p" data-pidx="0">{LONG}</p>
                            <div data-spacer="" aria-hidden="true" />
                            <p className="novel-moyu-p" data-pidx="1">
                              第二段用于验证摸鱼舞台下段落归属与按钮落点，不会越出舞台或偏到宿主席位。
                            </p>
                            <p className="novel-moyu-p" data-pidx="2">
                              第三段用于验证选区胶囊在舞台右下缘与吸底输入座上方完整可见。
                            </p>
                          </>
                        )}
                      </section>
                    </div>
                  </div>
                </div>
                <div className="novel-moyu-composer-seat" style={{ height: 132, flex: 'none' }} />
              </div>
            </div>
          </main>
        </div>
        <ListenFromButton
          at={listenFrom.at}
          variant="moyu"
          buttonHandlers={listenFrom.buttonHandlers}
          onClear={listenFrom.clear}
          onListen={record}
        />
      </div>
    </div>
  )
}

const cfg = window.__FIXTURE__
const root = document.getElementById('root')
function FixtureRoot() {
  return cfg.variant === 'page' ? (
    <Pager spread={cfg.spread} narrow={cfg.narrow} pushDown={cfg.pushDown} fontSize={cfg.fontSize} />
  ) : cfg.variant === 'moyu' ? (
    <Moyu cfg={cfg} />
  ) : (
    <Reader cfg={cfg} />
  )
}
createRoot(root).render(<FixtureRoot />)
`

let bundleCache: Promise<string> | null = null

function fixtureBundle(): Promise<string> {
  bundleCache ??= (async (): Promise<string> => {
    const { build } = await import('esbuild')
    const result = await build({
      stdin: {
        contents: FIXTURE_ENTRY,
        resolveDir: REPO,
        sourcefile: 'listen-from-fixture.tsx',
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [
        {
          name: 'js-specifier-to-ts',
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /\.js$/ }, (args) => {
              if (!args.path.startsWith('.')) return null
              const stem = path.resolve(args.resolveDir, args.path.slice(0, -3))
              for (const ext of ['.ts', '.tsx']) {
                const candidate = stem + ext
                if (existsSync(candidate)) return { path: candidate }
              }
              return null
            })
          },
        },
      ],
    })
    const out = result.outputFiles[0]
    if (out === undefined) throw new Error('esbuild produced no fixture bundle')
    return out.text
  })()
  return bundleCache
}

interface Box {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

function parseBox(box: { x: number; y: number; width: number; height: number }): Box {
  return {
    left: box.x,
    top: box.y,
    right: box.x + box.width,
    bottom: box.y + box.height,
    width: box.width,
    height: box.height,
  }
}

async function openFixture(
  browser: Browser,
  config: FixtureConfig,
  viewport: { width: number; height: number },
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%}${NOVEL_CSS}</style></head>` +
      `<body><div id="root"></div><script>window.__FIXTURE__=${JSON.stringify(config)}</script></body></html>`,
  )
  await page.addScriptTag({ content: await fixtureBundle() })
  await page.waitForSelector('[data-pidx="0"]')
  await page.waitForSelector('body[data-fixture-ready]')
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      }),
  )
  return {
    page,
    close: async () => {
      await context.close()
    },
  }
}

async function buttonOf(page: Page): Promise<Box | null> {
  const locator = page.locator('.novel-tts-from-here')
  if ((await locator.count()) === 0) return null
  const box = await locator.first().boundingBox()
  return box === null ? null : parseBox(box)
}

interface RectRead {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

interface PageRects {
  clip: RectRead
  visible: RectRead[]
  viewport: { width: number; height: number }
  lineHeight: number
}

async function pageRects(page: Page): Promise<PageRects> {
  return page.evaluate(() => {
    const read = (r: DOMRect): RectRead => ({
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    })
    const clipEl = document.querySelector('.novel-book-track-clip')
    const paragraph = document.querySelector('.novel-book-track [data-pidx="0"]')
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
      viewport: { width: innerWidth, height: innerHeight },
      lineHeight: Number.parseFloat(getComputedStyle(paragraph).lineHeight),
    }
  })
}

describe.skipIf(!ENABLED)('浏览器几何：从本段听（悬停微按钮 / 选区 / 三模式）', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  it('双栏翻页跨栏长段：第一屏与第二屏左右栏悬停都锚定所在栏首行，不出负坐标', async () => {
    for (const spread of [0, 1]) {
      const { page, close } = await openFixture(browser, { variant: 'page', spread }, { width: 1280, height: 900 })
      try {
        const info = await pageRects(page)
        expect(info.visible, `第 ${spread + 1} 屏应有两栏可见片段`).toHaveLength(2)
        for (const rect of info.visible) {
          const hoverX = rect.left + Math.min(rect.width / 2, 80)
          const hoverY = rect.top + 14
          await page.mouse.move(hoverX, hoverY)
          await page.waitForSelector('.novel-tts-from-here')
          await page.waitForTimeout(60)
          const box = await buttonOf(page)
          expect(box).not.toBeNull()
          if (box === null) continue
          expect(box.width).toBeCloseTo(24, 1)
          expect(box.height).toBeCloseTo(24, 1)
          expect(box.left, '贴所在栏片段左缘外侧').toBeCloseTo(rect.left - 30, 0)
          expect(box.top, '纵中线贴首可见行中线').toBeCloseTo(
            Math.max(rect.top, info.clip.top) + info.lineHeight / 2 - 12,
            0,
          )
          expect(box.left).toBeGreaterThanOrEqual(0)
          expect(box.right).toBeLessThanOrEqual(info.viewport.width)
          expect(box.top).toBeGreaterThanOrEqual(0)
          expect(box.bottom).toBeLessThanOrEqual(info.viewport.height)
          expect(await page.locator('.novel-tts-from-here').getAttribute('data-placement')).toBe('gutter')
        }
      } finally {
        await close()
      }
    }
  })

  it('窄窗口大字号：inset 降级不裁切、不与左翻页提示冲突', async () => {
    const { page, close } = await openFixture(
      browser,
      { variant: 'page', narrow: true, fontSize: 24 },
      { width: 320, height: 640 },
    )
    try {
      const info = await pageRects(page)
      const rect = info.visible[0]
      expect(rect).toBeDefined()
      if (rect === undefined) return
      await page.mouse.move(rect.left + 40, rect.top + 20)
      await page.waitForSelector('.novel-tts-from-here')
      const button = page.locator('.novel-tts-from-here')
      expect(await button.getAttribute('data-placement')).toBe('inset')
      const box = await buttonOf(page)
      expect(box).not.toBeNull()
      if (box === null) return
      expect(box.left).toBeGreaterThanOrEqual(0)
      expect(box.top).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(info.viewport.width)
      expect(box.bottom).toBeLessThanOrEqual(info.viewport.height)

      const hint = await page.evaluate(() => {
        const el = document.querySelector('.novel-book-zone-hint.left')
        if (!(el instanceof HTMLElement)) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      })
      expect(hint).not.toBeNull()
      if (hint !== null) {
        const overlapsHint =
          box.left < hint.right && box.right > hint.left && box.top < hint.bottom && box.bottom > hint.top
        expect(overlapsHint, '窄窗 inset 也不遮住左翻页提示').toBe(false)
      }
    } finally {
      await close()
    }

    // 段落推到书页中线附近（悬停段落与左翻页提示同一垂直区域）：gutter 降级 inset 并避让提示框
    const conflict = await openFixture(browser, { variant: 'page', pushDown: 220 }, { width: 1280, height: 900 })
    try {
      const info = await pageRects(conflict.page)
      const leftColumn = info.visible[0]
      expect(leftColumn).toBeDefined()
      if (leftColumn === undefined) return
      await conflict.page.mouse.move(leftColumn.left + 60, leftColumn.top + 30)
      await conflict.page.waitForSelector('.novel-tts-from-here')
      const button = conflict.page.locator('.novel-tts-from-here')
      expect(await button.getAttribute('data-placement')).toBe('inset')
      const box = await buttonOf(conflict.page)
      const hint = await conflict.page.evaluate(() => {
        const el = document.querySelector('.novel-book-zone-hint.left')
        if (!(el instanceof HTMLElement)) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
      })
      expect(box).not.toBeNull()
      expect(hint).not.toBeNull()
      if (box === null || hint === null) return
      const overlaps = box.left < hint.right && box.right > hint.left && box.top < hint.bottom && box.bottom > hint.top
      expect(overlaps, 'inset 按钮不得遮住左翻页提示').toBe(false)
      expect(box.left).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(1280)
      expect(box.top).toBeGreaterThanOrEqual(0)
      expect(box.bottom).toBeLessThanOrEqual(900)
    } finally {
      await conflict.close()
    }
  })

  it('真实鼠标从正文移入按钮不断裂；点按钮与内部 svg/path 都起播且不触达书页点击链', async () => {
    const { page, close } = await openFixture(browser, { variant: 'page', spread: 0 }, { width: 1280, height: 900 })
    try {
      const info = await pageRects(page)
      const rect = info.visible[0]
      expect(rect).toBeDefined()
      if (rect === undefined) return
      await page.mouse.move(rect.left + 80, rect.top + 14)
      await page.waitForSelector('.novel-tts-from-here')
      // 纸页模式 z 序压在阅读器遮罩（--novel-z-mask=10）之下、书页（0）之上
      expect(await page.locator('.novel-tts-from-here').evaluate((el) => getComputedStyle(el).zIndex)).toBe('9')
      // 默认色对纸底 ≥3:1 非文本对比度
      const contrast = await contrastRatio(page.locator('.novel-tts-from-here'), page.locator('.novel-rdr-main'))
      expect(contrast).toBeGreaterThanOrEqual(3)

      const before = await buttonOf(page)
      expect(before).not.toBeNull()
      if (before === null) return
      // 从正文跨过左缘缝隙平滑移到按钮：延迟收起被取消，按钮不中断
      await page.mouse.move(before.left + before.width / 2, before.top + before.height / 2, { steps: 8 })
      await page.waitForTimeout(260)
      const after = await buttonOf(page)
      expect(after, '移入按钮后不收起').not.toBeNull()
      if (after !== null) {
        expect(after.left).toBeCloseTo(before.left, 0)
        expect(after.top).toBeCloseTo(before.top, 0)
      }

      // 真实点击（图标 pointer-events:none，事件目标恒为 button）
      await page.mouse.click(before.left + before.width / 2, before.top + before.height / 2)
      await page.waitForTimeout(30)
      expect(await page.locator('.novel-tts-from-here').count()).toBe(0)
      let listens = await page.evaluate<Array<{ chapterIndex: number; paragraphIndex: number; mode: string }>>(
        () =>
          (window as unknown as { __listens?: Array<{ chapterIndex: number; paragraphIndex: number; mode: string }> })
            .__listens ?? [],
      )
      expect(listens).toHaveLength(1)
      expect(listens[0]).toMatchObject({ chapterIndex: 0, paragraphIndex: 0, mode: 'hover' })
      expect(await page.evaluate(() => (window as unknown as { __pageClicks?: number }).__pageClicks ?? 0)).toBe(0)

      // 再悬停后点击内部 svg path：同样走 button 的 onClick，不触达书页 onClick
      await page.mouse.move(rect.left + 80, rect.top + 14)
      await page.waitForSelector('.novel-tts-from-here')
      await page.evaluate(() => {
        const path = document.querySelector('.novel-tts-from-here svg path')
        if (!(path instanceof SVGPathElement)) throw new Error('missing icon path')
        path.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      await page.waitForTimeout(30)
      listens = await page.evaluate(() => (window as unknown as { __listens?: typeof listens }).__listens ?? [])
      expect(listens).toHaveLength(2)
      expect(await page.evaluate(() => (window as unknown as { __pageClicks?: number }).__pageClicks ?? 0)).toBe(0)
    } finally {
      await close()
    }
  })

  it('真实鼠标拖选正文不弹悬停钮、不弹选区胶囊', async () => {
    const { page, close } = await openFixture(browser, { variant: 'scroll' }, { width: 1280, height: 900 })
    try {
      const rect = await page.evaluate(() => {
        const p = document.querySelector('[data-pidx="2"]')
        if (!(p instanceof HTMLElement)) throw new Error('missing paragraph')
        const r = p.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      })
      const startX = rect.left + 60
      const startY = rect.top + 14
      await page.mouse.move(startX, startY)
      await page.waitForSelector('.novel-tts-from-here')
      await page.mouse.down()
      await page.mouse.move(rect.left + Math.min(rect.width - 20, 260), startY, { steps: 12 })
      await page.mouse.up()
      await page.waitForTimeout(300)
      const selected = await page.evaluate(() => window.getSelection()?.toString().trim() ?? '')
      expect(selected.length, '拖选确实选中了正文').toBeGreaterThan(0)
      expect(await page.locator('.novel-tts-from-here').count(), '鼠标拖选不弹任何钮').toBe(0)
    } finally {
      await close()
    }
  })

  it('滚动模式：宽窗贴外侧 gutter，窄窗自动降级 inset 且不裁切', async () => {
    const wide = await openFixture(browser, { variant: 'scroll' }, { width: 1280, height: 900 })
    try {
      const rect = await wide.page.evaluate(() => {
        const p = document.querySelector('[data-pidx="2"]')
        if (!(p instanceof HTMLElement)) throw new Error('missing paragraph')
        const r = p.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      })
      await wide.page.mouse.move(rect.left + Math.min(rect.width / 2, 120), rect.top + 16)
      await wide.page.waitForSelector('.novel-tts-from-here')
      expect(await wide.page.locator('.novel-tts-from-here').getAttribute('data-placement')).toBe('gutter')
      const box = await buttonOf(wide.page)
      expect(box).not.toBeNull()
      if (box !== null) {
        expect(box.left).toBeCloseTo(rect.left - 30, 0)
        expect(box.left).toBeGreaterThan(0)
        expect(box.top).toBeGreaterThanOrEqual(48 - 1)
      }
    } finally {
      await wide.close()
    }

    const narrow = await openFixture(browser, { variant: 'scroll' }, { width: 360, height: 700 })
    try {
      const rect = await narrow.page.evaluate(() => {
        const p = document.querySelector('[data-pidx="2"]')
        if (!(p instanceof HTMLElement)) throw new Error('missing paragraph')
        const r = p.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      })
      await narrow.page.mouse.move(rect.left + 60, rect.top + 16)
      await narrow.page.waitForSelector('.novel-tts-from-here')
      expect(await narrow.page.locator('.novel-tts-from-here').getAttribute('data-placement')).toBe('inset')
      const box = await buttonOf(narrow.page)
      expect(box).not.toBeNull()
      if (box !== null) {
        expect(box.left).toBeGreaterThanOrEqual(6)
        expect(box.right).toBeLessThanOrEqual(360)
        expect(box.top).toBeGreaterThanOrEqual(0)
        expect(box.bottom).toBeLessThanOrEqual(700)
      }
    } finally {
      await narrow.close()
    }
  })

  for (const shape of [
    { name: '宽屏', width: 1280, height: 900, stageLeft: 120, stageTop: 60 },
    { name: '窄屏', width: 420, height: 800, stageLeft: 20, stageTop: 40 },
  ]) {
    it(`摸鱼舞台（${shape.name}、舞台有偏移）：按钮不偏位不被遮挡，且低于打开的菜单面`, async () => {
      const { page, close } = await openFixture(
        browser,
        { variant: 'moyu', stageLeft: shape.stageLeft, stageTop: shape.stageTop },
        { width: shape.width, height: shape.height },
      )
      try {
        const read = await page.evaluate(() => {
          const p = document.querySelector('.novel-moyu-turn [data-pidx="0"]')
          const stage = document.querySelector('.novel-moyu-stage')
          if (!(p instanceof HTMLElement) || !(stage instanceof HTMLElement)) throw new Error('missing moyu nodes')
          const r = p.getBoundingClientRect()
          const s = stage.getBoundingClientRect()
          return {
            p: { left: r.left, top: r.top, width: r.width, height: r.height },
            stage: { left: s.left, top: s.top, right: s.right, bottom: s.bottom },
            lineHeight: Number.parseFloat(getComputedStyle(p).lineHeight),
          }
        })
        await page.mouse.move(read.p.left + 60, read.p.top + 12)
        await page.waitForSelector('.novel-tts-from-here')
        const button = page.locator('.novel-tts-from-here')
        expect(await button.evaluate((el) => getComputedStyle(el).zIndex)).toBe('5')
        const box = await buttonOf(page)
        expect(box).not.toBeNull()
        if (box === null) return
        expect(box.width).toBeCloseTo(24, 1)
        expect(box.height).toBeCloseTo(24, 1)
        const placement = await button.getAttribute('data-placement')
        if (shape.width <= 420) {
          // 窄屏：栏左缘只剩 padding 16px（< 24 + 6 + 4），降级 inset 贴在段落左缘；
          // 上方不足 24px 时贴首行上缘。
          expect(placement).toBe('inset')
          expect(box.left, '按舞台局部坐标落位（避开 fixed/container-type 偏位）').toBeCloseTo(read.p.left, 0)
          expect(box.top).toBeCloseTo(read.p.top, 0)
        } else {
          expect(placement).toBe('gutter')
          expect(box.left, '按舞台局部坐标落位（避开 fixed/container-type 偏位）').toBeCloseTo(read.p.left - 30, 0)
          expect(box.top).toBeCloseTo(read.p.top + read.lineHeight / 2 - 12, 0)
        }
        expect(box.left).toBeGreaterThanOrEqual(read.stage.left)
        expect(box.right).toBeLessThanOrEqual(read.stage.right)
        expect(box.top).toBeGreaterThanOrEqual(read.stage.top)
        expect(box.bottom).toBeLessThanOrEqual(read.stage.bottom)

        const hit = await page.evaluate(
          ({ x, y }) => {
            const el = document.elementFromPoint(x, y)
            return el === null ? null : el.closest('[data-novel-listen-from]') !== null
          },
          { x: box.left + box.width / 2, y: box.top + box.height / 2 },
        )
        expect(hit, '按钮未被舞台 / 滚动层遮挡').toBe(true)

        // 打开菜单面（z 1100）压在同一位置：层级上按钮在菜单之下
        const underMenu = await page.evaluate(
          ({ x, y }) => {
            const stage = document.querySelector('.novel-moyu-stage')
            if (!(stage instanceof HTMLElement)) throw new Error('missing stage')
            const menu = document.createElement('div')
            menu.className = 'novel-moyu-menu-surface'
            menu.dataset.testMenu = 'true'
            menu.style.left = `${x - 20}px`
            menu.style.top = `${y - 20}px`
            menu.style.width = '80px'
            menu.style.height = '80px'
            menu.style.background = '#222'
            stage.append(menu)
            const top = document.elementFromPoint(x, y)
            const result = top !== null && top.closest('[data-test-menu]') !== null
            menu.remove()
            return result
          },
          { x: box.left + box.width / 2, y: box.top + box.height / 2 },
        )
        expect(underMenu, '菜单面盖在按钮之上').toBe(true)

        await page.mouse.click(box.left + box.width / 2, box.top + box.height / 2)
        await page.waitForTimeout(30)
        const listens = await page.evaluate<Array<{ chapterIndex: number; paragraphIndex: number; mode: string }>>(
          async () => {
            const win = window as unknown as {
              __listens?: Array<{ chapterIndex: number; paragraphIndex: number; mode: string }>
            }
            return win.__listens ?? []
          },
        )
        expect(listens).toHaveLength(1)
        expect(listens[0]).toMatchObject({ chapterIndex: 0, paragraphIndex: 0, mode: 'hover' })
      } finally {
        await close()
      }
    })
  }

  for (const decorated of ['list', 'blockquote'] as const) {
    it(`摸鱼装饰段落（${decorated === 'list' ? '列表' : '引用'}）：gutter 落在装饰块外侧，不盖住标记或竖线`, async () => {
      const { page, close } = await openFixture(
        browser,
        { variant: 'moyu', decorated, stageLeft: 120, stageTop: 40 },
        { width: 1280, height: 900 },
      )
      try {
        const read = await page.evaluate(() => {
          const p = document.querySelector('.novel-moyu-turn [data-pidx="0"]')
          const deco = p instanceof Element ? p.closest('ul, blockquote') : null
          if (!(p instanceof HTMLElement) || !(deco instanceof HTMLElement)) {
            throw new Error('missing decorated moyu nodes')
          }
          const paragraph = p.getBoundingClientRect()
          const decoration = deco.getBoundingClientRect()
          return {
            p: { left: paragraph.left, top: paragraph.top },
            deco: { left: decoration.left },
          }
        })
        await page.mouse.move(read.p.left + 60, read.p.top + 12)
        await page.waitForSelector('.novel-tts-from-here')
        const box = await buttonOf(page)
        expect(box).not.toBeNull()
        if (box === null) return
        expect(await page.locator('.novel-tts-from-here').getAttribute('data-placement')).toBe('gutter')
        expect(box.left, 'gutter 在列表 / 引用块左缘外侧').toBeCloseTo(read.deco.left - 30, 0)
        expect(box.right, '不盖住列表标记或引用竖线').toBeLessThanOrEqual(read.deco.left)
      } finally {
        await close()
      }
    })
  }

  it('吸底遮挡避让：滚动模式悬停钮不压听书条，摸鱼悬停钮不躲进吸底输入座后面', async () => {
    const scroll = await openFixture(browser, { variant: 'scroll', withTtsBar: true }, { width: 1280, height: 900 })
    try {
      const target = await scroll.page.evaluate(() => {
        const spacer = document.querySelector('[data-spacer]')
        const p = document.querySelector('[data-pidx="2"]')
        const bar = document.querySelector('.novel-tts-bar')
        if (!(spacer instanceof HTMLElement) || !(p instanceof HTMLElement) || !(bar instanceof HTMLElement)) {
          throw new Error('missing scroll bottom fixture nodes')
        }
        const barTop = bar.getBoundingClientRect().top
        const nextHeight = (parseFloat(spacer.style.height) || 0) + (barTop - 4 - p.getBoundingClientRect().top)
        spacer.style.height = `${nextHeight}px`
        const r = p.getBoundingClientRect()
        return { left: r.left, top: r.top }
      })
      await scroll.page.mouse.move(target.left + 100, target.top + 2)
      await scroll.page.waitForSelector('.novel-tts-from-here')
      const box = await buttonOf(scroll.page)
      const bar = await scroll.page.evaluate(() => {
        const el = document.querySelector('.novel-tts-bar')
        if (!(el instanceof HTMLElement)) throw new Error('missing bar')
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
      expect(box).not.toBeNull()
      if (box === null) return
      const overlaps = box.left < bar.right && box.right > bar.left && box.top < bar.bottom && box.bottom > bar.top
      expect(overlaps, '悬停钮不得压在吸底听书条上').toBe(false)
      const hit = await scroll.page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-novel-listen-from]') != null,
        { x: box.left + box.width / 2, y: box.top + box.height / 2 },
      )
      expect(hit, '按钮中心可点击，未被听书条或其他层盖住').toBe(true)
    } finally {
      await scroll.close()
    }

    const moyu = await openFixture(
      browser,
      { variant: 'moyu', stageLeft: 120, stageTop: 40 },
      { width: 1280, height: 900 },
    )
    try {
      const target = await moyu.page.evaluate(() => {
        const p = document.querySelector('[data-pidx="1"]')
        const seat = document.querySelector('.novel-moyu-composer-seat')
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
      await moyu.page.mouse.move(target.left + 100, target.top + 2)
      await moyu.page.waitForSelector('.novel-tts-from-here')
      const box = await buttonOf(moyu.page)
      const seat = await moyu.page.evaluate(() => {
        const el = document.querySelector('.novel-moyu-composer-seat')
        if (!(el instanceof HTMLElement)) throw new Error('missing composer seat')
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
      expect(box).not.toBeNull()
      if (box === null) return
      const overlaps = box.left < seat.right && box.right > seat.left && box.top < seat.bottom && box.bottom > seat.top
      expect(overlaps, '悬停钮不得与吸底输入座重叠').toBe(false)
      const hit = await moyu.page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-novel-listen-from]') != null,
        { x: box.left + box.width / 2, y: box.top + box.height / 2 },
      )
      expect(hit, '按钮不被更高 z 的输入座盖住').toBe(true)
    } finally {
      await moyu.close()
    }
  })

  it('摸鱼键盘 / 触屏选区胶囊：舞台偏离视口原点且小于视口时完整留在可见正文带内、不被舞台裁切', async () => {
    const { page, close } = await openFixture(
      browser,
      { variant: 'moyu', stageLeft: 300, stageTop: 100, stageWidth: 420, stageHeight: 460 },
      { width: 1280, height: 900 },
    )
    try {
      const selectAt = async (rect: { left: number; top: number; width: number }) => {
        await page.evaluate((r) => {
          const p = document.querySelector('[data-pidx="2"]')
          const spacer = document.querySelector('[data-spacer]')
          if (!(p instanceof HTMLElement) || !(spacer instanceof HTMLElement)) throw new Error('missing p2')
          spacer.style.height = '0px'
          Object.assign(p.style, {
            position: 'fixed',
            left: `${r.left}px`,
            top: `${r.top}px`,
            width: `${r.width}px`,
            margin: '0',
          })
          const range = document.createRange()
          range.selectNodeContents(p)
          const selection = window.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
        }, rect)
        await page.keyboard.press('Shift+ArrowRight')
        await page.evaluate(() => document.dispatchEvent(new Event('selectionchange')))
        await page.waitForSelector('.novel-tts-from-here.is-selection')
      }

      const boxes = async () => {
        const box = await buttonOf(page)
        const bounds = await page.evaluate(() => {
          const read = (sel: string) => {
            const el = document.querySelector(sel)
            if (!(el instanceof HTMLElement)) throw new Error(`missing ${sel}`)
            const r = el.getBoundingClientRect()
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
          }
          return { stage: read('.novel-moyu-stage'), seat: read('.novel-moyu-composer-seat') }
        })
        return { box, ...bounds }
      }

      // ① 右缘贴边选区：胶囊右缘不得越出舞台右缘（舞台 overflow:hidden 会切掉越界部分）
      await selectAt({ left: 300 + 420 - 26, top: 100 + 90, width: 20 })
      const rightCase = await boxes()
      expect(rightCase.box).not.toBeNull()
      if (rightCase.box !== null) {
        expect(rightCase.box.left).toBeGreaterThanOrEqual(rightCase.stage.left)
        expect(rightCase.box.right, '胶囊右缘不被舞台 overflow 裁切').toBeLessThanOrEqual(rightCase.stage.right - 4)
      }

      // ② 底缘贴输入座上沿的选区：选区下沿再往下 8px 已落入输入座，胶囊仍完整落在输入座上方且不被裁切
      await selectAt({ left: 300 + 40, top: 0, width: 40 })
      const adjusted = await page.evaluate(() => {
        const seat = document.querySelector('.novel-moyu-composer-seat')
        const p = document.querySelector('[data-pidx="2"]')
        if (!(seat instanceof HTMLElement) || !(p instanceof HTMLElement)) throw new Error('missing seat/p2')
        const seatTop = seat.getBoundingClientRect().top
        const h = p.getBoundingClientRect().height
        p.style.top = `${seatTop - 2 - h}px`
        const range = document.createRange()
        range.selectNodeContents(p)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        return seatTop
      })
      await page.keyboard.press('Shift+ArrowRight')
      await page.evaluate(() => document.dispatchEvent(new Event('selectionchange')))
      await page.waitForSelector('.novel-tts-from-here.is-selection')
      const bottomCase = await boxes()
      expect(adjusted).toBeGreaterThan(bottomCase.stage.top)
      expect(bottomCase.box).not.toBeNull()
      if (bottomCase.box !== null) {
        expect(bottomCase.box.bottom, '胶囊底不越出舞台底').toBeLessThanOrEqual(bottomCase.stage.bottom)
        expect(bottomCase.box.bottom, '胶囊底不被吸底输入座遮住').toBeLessThanOrEqual(bottomCase.seat.top)
        expect(bottomCase.box.left).toBeGreaterThanOrEqual(bottomCase.stage.left)
        expect(bottomCase.box.right).toBeLessThanOrEqual(bottomCase.stage.right)
      }
    } finally {
      await close()
    }
  })
})
