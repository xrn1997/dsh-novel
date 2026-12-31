// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CSSProperties } from 'react'
import type { Browser } from 'playwright'
import { NovelStyles } from '../../packages/client/src/styles.js'
import { TtsBar } from '../../packages/client/src/tts/TtsBar.js'
import { ttsPlayer } from '../../packages/client/src/tts/player.js'
import { BookStage } from '../../packages/client/src/reader/views/BookStage.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'

/**
 * 翻页阅读的真浏览器几何门（`DSH_BROWSER_GATE=1` 打开）。
 *
 * jsdom 量不到多栏是否真的溢出、页脚是否被舞台裁掉、书封/书页是否超出舞台——这三条正是
 * 翻页模式的骨架。markup 由 `renderToStaticMarkup` 出，CSS 是发布用的那一份，不起服务、不读站点。
 * SSR 不跑测量 effect，所以这里只量**静态骨架**；分页数学与交互归单测/接线用例。
 */

const ENABLED = BROWSER_GATE_ENABLED
const PAGE_VIEW = { width: 1280, height: 900 }

const TEXT: ChapterContent = {
  kind: 'text',
  text: Array.from({ length: 90 }, (_, i) => `第 ${i + 1} 段正文，用来看多栏排版在固定页高下是否继续生成溢出栏。`).join(
    '\n',
  ),
}

interface Rect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}
interface Read {
  layout: string | null
  rdr: Rect
  stage: Rect
  cover: Rect
  coverBox: { clientWidth: number; scrollWidth: number }
  shell: Rect
  viewport: Rect
  track: { clientWidth: number; scrollWidth: number; clientHeight: number }
  footer: Rect
  footerVisible: boolean
  ttsBar: (Rect & { reachable: boolean; scrollWidth: number; clientWidth: number }) | null
  pageNum: string
}

function markup(withTts = false, width = 1200, height = 800, fontSize = 18, measure = 680): string {
  const stageSize = { width, height: Math.max(240, height - 48) }
  return renderToStaticMarkup(
    <div
      data-novel-scope
      style={
        {
          position: 'relative',
          width: `${width}px`,
          height: `${height}px`,
          '--novel-paper': '#f7f3e8',
          '--novel-paper-ink': '#222222',
        } as CSSProperties
      }
    >
      <NovelStyles />
      <div
        data-novel-view="reader"
        className={withTts ? 'novel-rdr is-paged is-tts-open' : 'novel-rdr is-paged'}
        style={{ height: '100%' }}
      >
        <div className="novel-rdr-bar" style={{ minHeight: 48, flex: 'none' }} />
        <div className="novel-rdr-main" style={{ display: 'flex', flex: '1 1 0', minHeight: 0 }}>
          <BookStage
            bookKey="book-geometry"
            state={{
              currentChapter: 0,
              toc: [
                { name: '第一章', url: '1' },
                { name: '第二章', url: '2' },
              ],
              chapters: [TEXT],
              loadingIdx: null,
              error: null,
            }}
            prefs={{
              fontSize,
              lineHeight: 1.8,
              measure,
              pageColumns: 'auto',
              pageAnimation: 'none',
              paperColor: '#ffffff',
            }}
            session={{
              currentPosition: { chapterIndex: 0, offsetRatio: 0 },
              requestJump: () => {},
              reportPosition: () => {},
              pageTargetPlaced: () => {},
              takeModeAnchorFor: () => null,
            }}
            anchors={{ chapterRefs: { current: [] }, bodyRef: { current: null }, stageProbeRef: { current: null } }}
            initialStageSize={stageSize}
            listenParagraph={null}
            listenFollowing={false}
            keyboardBlocked={false}
            onNavigate={() => {}}
            onUserIntent={() => {}}
          />
        </div>
        {withTts && (
          <TtsBar
            darkController={false}
            apiGet={async () => [] as never}
            pushError={() => {}}
            onLocate={() => {}}
            onStartFromReading={() => {}}
          />
        )}
      </div>
    </div>,
  )
}

const PROBE = `() => {
  const rect = (el) => {
    const r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
  }
  const rdr = document.querySelector('[data-novel-view="reader"]')
  const stage = document.querySelector('[data-novel-book-stage]')
  const cover = document.querySelector('[data-novel-book-cover]')
  const shell = document.querySelector('[data-novel-book-shell]')
  const viewport = document.querySelector('[data-novel-spread]')
  const track = document.querySelector('[data-novel-book-track]')
  const footer = document.querySelector('[data-novel-page-num]')
  const tts = document.querySelector('[role="group"][aria-label="听书"]')
  const reached = (button) => {
    const r = button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2))
  }
  return {
    layout: stage?.getAttribute('data-page-layout') ?? null,
    rdr: rect(rdr),
    stage: rect(stage),
    cover: rect(cover),
    coverBox: { clientWidth: cover.clientWidth, scrollWidth: cover.scrollWidth },
    shell: rect(shell),
    viewport: rect(viewport),
    track: {
      clientWidth: track.clientWidth,
      scrollWidth: track.scrollWidth,
      clientHeight: track.clientHeight,
    },
    footer: rect(footer),
    footerVisible: footer.checkVisibility({ visibilityProperty: true }),
    ttsBar: tts === null ? null : {
      ...rect(tts), reachable: [...tts.querySelectorAll('button')].some(reached),
      scrollWidth: tts.scrollWidth, clientWidth: tts.clientWidth,
    },
    pageNum: document.querySelector('[data-novel-page-num]')?.textContent ?? '',
  }
}`

describe.skipIf(!ENABLED)('浏览器几何：翻页阅读舞台', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  it('宽屏双页骨架：多栏溢出、页脚在舞台内、书封不越界', async () => {
    const page = await (await browser.newContext({ viewport: { ...PAGE_VIEW } })).newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup()}</body></html>`,
    )
    const read = await page.evaluate<Read>(`(${PROBE})()`)
    await page.context().close()

    expect(read.layout).toBe('spread')
    expect(read.footerVisible).toBe(true)
    expect(read.track.scrollWidth).toBeGreaterThan(read.track.clientWidth) // 整章确实溢出成多栏
    expect(read.footer.bottom).toBeLessThanOrEqual(read.stage.bottom + 1) // 页脚没有被舞台裁掉
    expect(read.cover.width).toBeLessThanOrEqual(read.stage.width + 1) // 书封没有横向越界
    expect(read.shell.width).toBeLessThanOrEqual(read.stage.width + 1)
    expect(read.shell.right).toBeLessThanOrEqual(read.cover.right + 1) // 书壳与左右书口不得溢出硬壳书封
    expect(read.shell.left).toBeGreaterThanOrEqual(read.cover.left - 1)
    expect(read.coverBox.scrollWidth).toBeLessThanOrEqual(read.coverBox.clientWidth + 1)
    expect(read.pageNum).toContain('页')
  })

  it('改变字号保持栏宽，调窄阅读栏后书页随之收窄', async () => {
    const context = await browser.newContext({ viewport: PAGE_VIEW })
    try {
      const page = await context.newPage()
      const measureAt = async (size: number, width: number) => {
        await page.setContent(markup(false, 1200, 800, size, width))
        return page.evaluate<Read>(`(${PROBE})()`)
      }
      const initial = await measureAt(16, 680)
      const large = await measureAt(26, 680)
      const narrow = await measureAt(26, 520)
      expect(large.viewport.width).toBeCloseTo(initial.viewport.width, 0)
      expect(narrow.viewport.width).toBeLessThan(large.viewport.width)
    } finally {
      await context.close()
    }
  })

  it('翻页模式挂载听书条：听书条出流悬浮，舞台/书封/多栏轨道零重排', async () => {
    const prev = ttsPlayer.get()
    ttsPlayer.set({
      active: true,
      bookKey: 'book-geometry',
      sourceId: 's1',
      title: '样本书',
      chapterIndex: 0,
      paragraphCount: 4,
      paragraphIndex: 1,
      paragraphText: '第一段正文。',
      playing: true,
      engineId: 'builtin:baidu',
      mode: 'bytes',
      chapterNames: ['第一章', '第二章'],
    })
    try {
      const ctxA = await browser.newContext({ viewport: { ...PAGE_VIEW } })
      const pA = await ctxA.newPage()
      await pA.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(false)}</body></html>`,
      )
      const withoutTts = await pA.evaluate<Read>(`(${PROBE})()`)
      await ctxA.close()

      const ctxB = await browser.newContext({ viewport: { ...PAGE_VIEW } })
      const pB = await ctxB.newPage()
      await pB.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(true)}</body></html>`,
      )
      const withTts = await pB.evaluate<Read>(`(${PROBE})()`)
      await ctxB.close()

      expect(withTts.layout).toBe('spread')
      expect(withTts.ttsBar).not.toBeNull()
      expect(withTts.ttsBar?.reachable).toBe(true)
      expect(withTts.ttsBar?.top).toBeGreaterThanOrEqual(withTts.viewport.bottom - 1)
      expect(withTts.ttsBar?.bottom).toBeLessThanOrEqual(withTts.rdr.bottom + 0.5)
      expect(withTts.footerVisible).toBe(false)
      expect(withTts.stage).toEqual(withoutTts.stage)
      expect(withTts.cover).toEqual(withoutTts.cover)
      expect(withTts.viewport).toEqual(withoutTts.viewport)
      expect(withTts.track).toEqual(withoutTts.track)

      // 连败提示态：浮岛紧凑单行出错提示仍不得压住正文底边
      ttsPlayer.set({ halt: { reason: 'consecutive-failures', failures: 3 }, playing: false, loading: false })
      const ctxFail = await browser.newContext({ viewport: { ...PAGE_VIEW } })
      const pFail = await ctxFail.newPage()
      await pFail.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(true, 1200, 800)}</body></html>`,
      )
      const withFailTts = await pFail.evaluate<Read>(`(${PROBE})()`)
      await ctxFail.close()
      expect(withFailTts.ttsBar).not.toBeNull()
      expect(withFailTts.ttsBar?.top).toBeGreaterThanOrEqual(withFailTts.viewport.bottom - 1)
      expect(withFailTts.ttsBar?.bottom).toBeLessThanOrEqual(withFailTts.rdr.bottom + 0.5)
      expect(withFailTts.stage).toEqual(withoutTts.stage)

      ttsPlayer.set({ halt: null, playing: true, loading: false })
      const ctxNarrowA = await browser.newContext({ viewport: { width: 420, height: 700 } })
      const pNarrowA = await ctxNarrowA.newPage()
      await pNarrowA.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(false, 420, 700)}</body></html>`,
      )
      const narrowWithoutTts = await pNarrowA.evaluate<Read>(`(${PROBE})()`)
      await ctxNarrowA.close()

      const ctxNarrowB = await browser.newContext({ viewport: { width: 420, height: 700 } })
      const pNarrowB = await ctxNarrowB.newPage()
      await pNarrowB.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(true, 420, 700)}</body></html>`,
      )
      const narrowWithTts = await pNarrowB.evaluate<Read>(`(${PROBE})()`)
      await ctxNarrowB.close()

      expect(narrowWithoutTts.layout).toBe('single')
      expect(narrowWithTts.layout).toBe('single')
      expect(narrowWithTts.ttsBar).not.toBeNull()
      expect(narrowWithTts.ttsBar?.reachable).toBe(true)
      expect(narrowWithTts.ttsBar?.top).toBeGreaterThanOrEqual(narrowWithTts.viewport.bottom - 1)
      expect(narrowWithTts.ttsBar?.bottom).toBeLessThanOrEqual(narrowWithTts.rdr.bottom + 0.5)
      expect(narrowWithTts.ttsBar?.height).toBeLessThanOrEqual(64)
      expect(narrowWithTts.ttsBar?.scrollWidth).toBeLessThanOrEqual((narrowWithTts.ttsBar?.clientWidth ?? 0) + 1)
      expect(narrowWithTts.footerVisible).toBe(false)
      expect(narrowWithTts.stage).toEqual(narrowWithoutTts.stage)
      expect(narrowWithTts.cover).toEqual(narrowWithoutTts.cover)
      expect(narrowWithTts.viewport).toEqual(narrowWithoutTts.viewport)
      expect(narrowWithTts.track).toEqual(narrowWithoutTts.track)
    } finally {
      ttsPlayer.set(prev)
    }
  })
})
