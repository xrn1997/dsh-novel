// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { DEFAULT_PREFS } from '../../src/client/app/store.js'
import type { ReaderSceneState } from '../../src/client/reader/reader-scene.js'
import type { ReaderSessionState } from '../../src/client/reader/reader-session.js'
import { NovelStyles } from '../../src/client/styles.js'
import { resetTtsPlayerForTests, ttsPlayer } from '../../src/client/tts/player.js'
import type { TtsPlayerState } from '../../src/client/tts/player.js'
import { MoyuStage, measureMoyuStageRect } from '../../src/client/moyu/views/MoyuStage.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { attachMoyuHost, refreshMoyuWorkspaces, resetMoyuHostForTests } from '../../src/client/moyu/host.js'
import { makeFakeMoyuHost } from '../client/moyu/fake-moyu-host.js'
import { launchBrowser } from './epub-host.js'

const ENABLED = BROWSER_GATE_ENABLED

const state: ReaderSessionState = {
  toc: [
    { name: '第一章', url: 'u1' },
    { name: '第二章', url: 'u2' },
    { name: '第三章', url: 'u3' },
  ],
  navigation: null,
  chapters: [
    { kind: 'text', text: '第一段正文。\n第二段正文。' },
    { kind: 'text', text: '第二章正文。' },
    { kind: 'text', text: '第三章正文。' },
  ],
  loadingIdx: null,
  error: null,
  domRevision: 0,
  currentChapter: 0,
  returnDepth: 0,
}

const sceneState: ReaderSceneState = {
  surface: null,
  note: null,
  askShelf: false,
  joinBusy: false,
  joinError: null,
  mask: false,
  escOwner: 'none',
}

function markup(
  width = 1280, height = 900, left = 200, top = 40, dockOpen = true, listening = false,
  tts: Partial<TtsPlayerState> = {},
): string {
  const session = { requestJump: () => {} }
  const scene = { toggle: () => {}, exitToShelf: () => {} }
  // 听书控制器的进料：真播放层的 store 先落到「正在听」状态，SSR 才能渲染出那行控制器。
  if (listening) {
    ttsPlayer.set({
      active: true, bookKey: 'k1', sourceId: 's1',
      chapterIndex: 0, paragraphIndex: 1, paragraphCount: 3, playing: false, rate: 1,
      ...tts,
    })
  } else {
    resetTtsPlayerForTests()
  }
  return renderToStaticMarkup(
    <div data-novel-scope style={{ display: 'flex', width: `${width}px`, height: `${height}px` }}>
      <div style={{ width: `${left}px`, height: `${height}px` }} />
      <div data-novel-main style={{ position: 'relative', width: `${width - left}px`, height: `${height - top}px`, marginTop: `${top}px` }}>
        <NovelStyles />
        <MoyuStage
          session={session}
          sourceId="s1"
          bookKey="k1"
          title="几何样本书"
          state={state}
          prefs={{ ...DEFAULT_PREFS, readingMode: 'moyu', moyuReveal: 'instant' }}
          follow={{ yielded: false, takeOver: () => {}, resume: () => {} }}
          scene={scene}
          sceneState={sceneState}
          listen={{ showing: listening, active: listening, busy: false, chapterIndex: 0, paragraphIndex: 1 }}
          importNotesCount={0}
          onOpenExport={() => {}}
          onListen={() => {}}
          onClose={() => {}}
          onNavigate={() => {}}
          onTtsError={() => {}}
          apiGet={async () => { throw new Error('no api in layout gate') }}
          defaultDockOpen={dockOpen}
        />
      </div>
    </div>,
  )
}

interface Rect { left: number; right: number; top: number; bottom: number; width: number; height: number }
interface Read {
  stage: Rect
  stagePosition: string
  stageZ: string
  header: Rect
  titleRow: Rect
  tabsRow: Rect
  dock: Rect | null
  dockSep: Rect | null
  main: Rect
  column: Rect | null
  composerCard: Rect | null
  composerDock: Rect | null
  composerSeat: Rect | null
  dockStrip: Rect | null
  filesHeader: Rect | null
  treeRow: Rect | null
  iconFill: string
  iconStroke: string
  sendFill: string
  sendStroke: string
}

const PROBE = `() => {
  const rect = (el) => {
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
  }
  const q = (sel) => document.querySelector(sel)
  const styleOf = (el) => (el === null ? { fill: null, stroke: null } : getComputedStyle(el))
  const icon = q('.novel-moyu-files-actions svg')
  const send = q('.novel-moyu-send svg')
  const iconStyle = styleOf(icon)
  const sendStyle = styleOf(send)
  return {
    stage: rect(q('.novel-moyu-stage')),
    stagePosition: getComputedStyle(q('.novel-moyu-stage')).position,
    stageZ: getComputedStyle(q('.novel-moyu-stage')).zIndex,
    header: rect(q('.novel-moyu-header')),
    titleRow: rect(q('.novel-moyu-title-row')),
    tabsRow: rect(q('.novel-moyu-tabs-row')),
    dock: rect(q('.novel-moyu-dock')),
    dockSep: rect(q('.novel-moyu-dock-sep')),
    main: rect(q('.novel-moyu-main')),
    column: rect(q('.novel-moyu-column')),
    composerCard: rect(q('.novel-moyu-composer-card')),
    composerDock: rect(q('.novel-moyu-composer-dock')),
    composerSeat: rect(q('.novel-moyu-composer-seat')),
    dockStrip: rect(q('.novel-moyu-dock-strip')),
    filesHeader: rect(q('.novel-moyu-files-header')),
    treeRow: rect(q('.novel-moyu-files-tree .novel-moyu-tree-row')),
    iconFill: iconStyle.fill,
    iconStroke: iconStyle.stroke,
    sendFill: sendStyle.fill,
    sendStroke: sendStyle.stroke,
  }
}`

describe.skipIf(!ENABLED)('浏览器几何：摸鱼舞台', () => {
  let browser: Browser

  beforeAll(async () => { browser = await launchBrowser() }, 90_000)
  afterAll(async () => { await browser.close() }, 90_000)

  it('宽屏固定铺满插件主内容区，头 76px、坞默认 ~45% + 0 宽分隔条、统计坞在卡外、正文列与输入卡同轴', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup()}</body></html>`)
    const stage = await page.$('.novel-moyu-stage')
    if (stage === null) throw new Error('missing Moyu stage')
    const measured = await page.evaluate(measureMoyuStageRect, stage)
    if (measured === null) throw new Error('missing novel main rect')
    expect(measured).toEqual({ left: 200, top: 40, width: 1080, height: 860 })
    await page.evaluate(({ element, rect }) => {
      Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` })
    }, { element: stage, rect: measured })
    const read = await page.evaluate<Read>(`(${PROBE})()`)
    await context.close()

    expect(read.stagePosition).toBe('fixed')
    expect(read.stage).toEqual({ left: 200, right: 1280, top: 40, bottom: 900, width: 1080, height: 860 })
    expect(Number(read.stageZ)).toBeGreaterThan(12)

    // 会话头：宿主 76px 两行（30px 标题行 + 10px 间距 + 25px 标签行，余量按 min-height 收）。
    expect(read.header.height).toBe(76)
    expect(Math.round(read.titleRow.height)).toBe(30)
    expect(Math.round(read.tabsRow.height)).toBe(25)
    expect(Math.round(read.tabsRow.top - read.header.top)).toBe(50)

    // 文件坞默认 45%：未测量首帧用相对舞台的 CSS 比例，实测主区 1080 时应为 486px。
    if (read.dock === null) throw new Error('missing desktop dock')
    expect(read.dock.width).toBe(486)
    expect(read.dock.right).toBe(1280)
    if (read.dockSep === null) throw new Error('missing dock separator')
    expect(read.dockSep.width).toBe(8)
    expect(read.main.right).toBe(read.dock.left)
    expect(read.dockStrip?.height).toBe(38)
    expect(read.filesHeader?.height).toBe(38)
    expect(read.treeRow?.height).toBeCloseTo(29.5, 1)

    // 正文列：上限 880px，与输入卡同轴。
    if (read.column === null) throw new Error('missing chat column')
    expect(read.column.width).toBeLessThanOrEqual(880)
    if (read.composerCard === null) throw new Error('missing composer card')
    expect(Math.abs((read.column.left + read.column.right) / 2 - (read.composerCard.left + read.composerCard.right) / 2)).toBeLessThanOrEqual(1.5)
    if (read.composerDock === null) throw new Error('missing composer dock')
    expect(read.composerDock.top).toBeGreaterThanOrEqual(read.composerCard.bottom)

    // 输入卡与正文列同轴：卡宽 = 列宽 + 32（宿主 composer max-width 口径）。
    expect(Math.round(read.composerCard.width - read.column.width)).toBe(32)
    expect(read.composerCard.left).toBeGreaterThanOrEqual(read.main.left)
    expect(read.composerCard.right).toBeLessThanOrEqual(read.main.right + 1)

    // 坞内线稿图标 fill:none + stroke:currentColor；发送钮是宿主实心笔形（fill 上色、stroke 无）。
    expect(read.iconFill).toBe('none')
    expect(read.iconStroke).not.toBe('none')
    expect(read.sendFill).not.toBe('none')
    expect(read.sendStroke).toBe('none')
  })

  it('文件坞的短标签完整显示“文件”，不套长文件名的渐隐遮罩', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup()}</body></html>`)
    const read = await page.evaluate(() => {
      const title = document.querySelector('.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-title')
      if (title === null) throw new Error('missing files tab title')
      const range = document.createRange()
      range.selectNodeContents(title)
      const textRect = range.getBoundingClientRect()
      const titleRect = title.getBoundingClientRect()
      const closeRect = title.closest('.novel-moyu-dock-tab')?.querySelector('.novel-moyu-dock-tab-close')?.getBoundingClientRect()
      return {
        text: title.textContent,
        textRight: textRect.right,
        titleRight: titleRect.right,
        closeLeft: closeRect?.left ?? Number.POSITIVE_INFINITY,
        maskImage: getComputedStyle(title).maskImage,
      }
    })
    await context.close()

    expect(read.text).toBe('文件')
    expect(read.textRight).toBeLessThanOrEqual(read.titleRight)
    expect(read.textRight).toBeLessThanOrEqual(read.closeLeft)
    expect(read.maskImage).toBe('none')
  })

  it('窄屏文件坞不渲染时，正文列与输入卡仍铺满可用宽度', async () => {
    const context = await browser.newContext({ viewport: { width: 420, height: 700 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(420, 700, 0, 0, false)}</body></html>`)
    const read = await page.evaluate<Read>(`(${PROBE})()`)
    await context.close()

    expect(read.stage.width).toBe(420)
    expect(read.main.width).toBe(420)
    expect(read.dock).toBeNull()
    expect(read.header.height).toBe(76)
    if (read.column === null) throw new Error('missing chat column')
    expect(read.column.width).toBeLessThanOrEqual(420)
    if (read.composerCard === null) throw new Error('missing composer card')
    expect(read.composerCard.left).toBeGreaterThanOrEqual(0)
    expect(read.composerCard.right).toBeLessThanOrEqual(421)
  })

  it('窄屏打开文件坞＝整栏覆盖舞台（覆盖抽屉，不挤正文列）', async () => {
    const context = await browser.newContext({ viewport: { width: 420, height: 700 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(420, 700, 0, 0, true)}</body></html>`)
    const read = await page.evaluate<Read>(`(${PROBE})()`)
    await context.close()

    expect(read.stage).toEqual({ left: 0, right: 420, top: 0, bottom: 700, width: 420, height: 700 })
    if (read.dock === null) throw new Error('missing narrow dock')
    expect(Math.round(read.dock.left)).toBe(0)
    expect(Math.round(read.dock.right)).toBe(420)
    expect(Math.round(read.dock.bottom)).toBe(700)
    if (read.column === null) throw new Error('missing chat column')
    expect(read.column.width).toBeGreaterThan(0)
  })

  it('窄屏判据读舞台宽（容器查询）：视口 1280 但主内容区只有 480，坞仍收成覆盖抽屉', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    // 视口宽 1280 是「宽屏」，但宿主主内容区被左右挤到 480：判据必须跟舞台宽走。
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(1280, 900, 800, 0, true)}</body></html>`)
    const stage = await page.$('.novel-moyu-stage')
    if (stage === null) throw new Error('missing Moyu stage')
    const measured = await page.evaluate(measureMoyuStageRect, stage)
    if (measured === null) throw new Error('missing novel main rect')
    if (Math.round(measured.width) !== 480) throw new Error(`主内容区应为 480，实测 ${measured.width}`)
    await page.evaluate(({ element, rect }) => {
      Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` })
    }, { element: stage, rect: measured })
    const read = await page.evaluate<Read>(`(${PROBE})()`)
    await context.close()

    expect(read.stage.width).toBe(480)
    if (read.dock === null) throw new Error('missing narrow dock')
    // 整栏覆盖舞台，不挤正文列（容器查询与视口宽脱钩）
    expect(Math.round(read.dock.left)).toBe(800)
    expect(Math.round(read.dock.right)).toBe(1280)
    expect(read.dock.width).toBe(480)
    expect(read.main.width).toBe(480)
  })

  it('窄屏断点边界读容器宽：767 走覆盖抽屉、768 走内联坞', async () => {
    // 断点判据是「舞台内容宽 < 768」，CSS 容器查询写的是同一条范围判据（width < 768px）。
    // 边界两侧各量一次：窄侧坞整栏覆盖、正文列不被挤；宽侧坞内联、正文列让位。
    for (const [width, overlay] of [[767, true], [768, false]] as const) {
      const context = await browser.newContext({ viewport: { width, height: 700 } })
      const page = await context.newPage()
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(width, 700, 0, 0, true)}</body></html>`)
      const stage = await page.$('.novel-moyu-stage')
      if (stage === null) throw new Error('missing Moyu stage')
      const measured = await page.evaluate(measureMoyuStageRect, stage)
      if (measured === null) throw new Error('missing novel main rect')
      if (Math.round(measured.width) !== width) throw new Error(`主内容区应为 ${width}，实测 ${measured.width}`)
      await page.evaluate(({ element, rect }) => {
        Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` })
      }, { element: stage, rect: measured })
      const read = await page.evaluate<Read>(`(${PROBE})()`)
      await context.close()

      if (read.dock === null) throw new Error(`missing dock at ${width}`)
      expect(read.stage.width, `舞台宽 ${width}`).toBe(width)
      expect(Math.round(read.dock.right), `坞右缘 ${width}`).toBe(width)
      if (overlay) {
        // 窄侧：坞铺满舞台，正文列不被挤窄。
        expect(Math.round(read.dock.left), '窄侧坞左缘').toBe(0)
        expect(read.dock.width, '窄侧坞宽').toBe(width)
        expect(read.main.width, '窄侧正文列不被挤').toBe(width)
      } else {
        // 宽侧：坞内联占位、正文列让出坞宽，不是覆盖层。
        expect(read.dock.left, '宽侧坞不铺满').toBeGreaterThan(0)
        expect(read.dock.width, '宽侧坞按 45% 缺省宽').toBeLessThan(width)
        expect(read.main.width, '宽侧正文列让位').toBeLessThan(width)
      }
    }
  })

  it('听书控制器收进模式行右侧：8 枚钮一行、底缘 2px 只读进度线，播放器面板退场', async () => {
    // SSR 不跑 effect：预设 / 访问模式 / 模型的目录到不了，这枚门只能种工作区 chip。
    // 两个实测宽度不受缺 chip 影响：1280 的列宽容得下「工作区 + 预设 + 控制器」仍是一行，
    // 375 少一枚 chip 时已经换行，多一枚只会更早换。
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(1280, 900, 200, 40, true, true)}</body></html>`)
      const stage = await page.$('.novel-moyu-stage')
      if (stage === null) throw new Error('missing Moyu stage')
      const measured = await page.evaluate(measureMoyuStageRect, stage)
      if (measured === null) throw new Error('missing novel main rect')
      await page.evaluate(({ element, rect }) => {
        Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` })
      }, { element: stage, rect: measured })
      const read = await page.evaluate(() => {
        const rect = (el: Element | null): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
          if (el === null) return null
          const r = el.getBoundingClientRect()
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const q = (sel: string): Element | null => document.querySelector(sel)
        const line = q('.novel-moyu-listen-line')
        const rowEl = q('.novel-moyu-workspace-row')
        return {
          row: rect(rowEl),
          rowScrollW: rowEl === null ? null : rowEl.scrollWidth,
          rowClientW: rowEl === null ? null : rowEl.clientWidth,
          controls: rect(q('.novel-moyu-listen-controls')),
          buttons: document.querySelectorAll('.novel-moyu-listen-controls .novel-moyu-listen-btn').length,
          line: rect(line),
          lineRole: line?.getAttribute('role') ?? null,
          card: rect(q('.novel-moyu-composer-card')),
          dock: q('.novel-moyu-queue-dock') !== null,
          range: q('.novel-tts-range') !== null,
          preview: q('.novel-moyu-queue-preview') !== null,
          chip: q('.novel-moyu-workspace-btn') !== null,
        }
      })
      // 悬停读数：title 要真的能被指针命中（线自己不许 pointer-events: none）
      const lineBox = await page.evaluate(() => {
        const el = document.querySelector('.novel-moyu-listen-line')
        if (el === null) return null
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      if (lineBox === null) throw new Error('missing progress line box')
      await page.mouse.move(lineBox.x, lineBox.y)
      const hover = await page.evaluate(() => {
        const line = document.querySelector('.novel-moyu-listen-line')
        return line === null ? null : { hovered: line.matches(':hover'), title: line.getAttribute('title') }
      })
      await context.close()

      // 旧播放器整块退场：没有 dock、没有预览、没有可拖滑杆；工作区 chip 真在同一行里
      expect(read.chip).toBe(true)
      expect(read.dock).toBe(false)
      expect(read.preview).toBe(false)
      expect(read.range).toBe(false)
      expect(read.buttons).toBe(8)
      if (read.row === null || read.controls === null || read.line === null || read.card === null) {
        throw new Error('missing inline listen controls')
      }
      // 桌面上 chip 与控制组同处一行；进度线右端落在输入卡圆角切线上（控制器右缘再让出
      // 进度线自身的内衬 4px），线不会从圆角上方突出去（`ADR-0125` 决定 1）
      expect(read.row.height).toBe(28)
      expect(read.rowScrollW).toBeLessThanOrEqual((read.rowClientW ?? 0) + 1)
      expect(Math.round(read.card.right - read.controls.right)).toBe(24)
      expect(Math.round(read.card.right - read.line.right)).toBe(28)
      expect(read.controls.top).toBeGreaterThanOrEqual(read.row.top - 0.5)
      expect(read.controls.bottom).toBeLessThanOrEqual(read.row.bottom + 0.5)
      // 进度线：2px、只读语义、落在控制组宽度里、不压输入卡
      expect(read.lineRole).toBe('progressbar')
      expect(read.line.height).toBe(2)
      expect(read.line.left).toBeGreaterThanOrEqual(read.controls.left)
      expect(read.line.right).toBeLessThanOrEqual(read.controls.right)
      expect(read.line.bottom).toBeLessThanOrEqual(read.card.top)
      // 段读数靠悬停给：线命中悬停后原生 title 才是可达读数
      expect(hover).toEqual({ hovered: true, title: '第 2 / 3 段' })
    } finally {
      stop()
      resetMoyuHostForTests()
      resetTtsPlayerForTests()
    }
  })

  it('窄屏听书控制器：chip 与控制组换行，控制组仍贴输入卡右缘、不横向溢出', async () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 700 } })
      const page = await context.newPage()
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(375, 700, 0, 0, false, true)}</body></html>`)
      const read = await page.evaluate(() => {
        const rect = (el: Element | null): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
          if (el === null) return null
          const r = el.getBoundingClientRect()
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const q = (sel: string): Element | null => document.querySelector(sel)
        const line = q('.novel-moyu-listen-line')
        const rowEl = q('.novel-moyu-workspace-row')
        return {
          row: rect(rowEl),
          rowScrollW: rowEl === null ? null : rowEl.scrollWidth,
          rowClientW: rowEl === null ? null : rowEl.clientWidth,
          controls: rect(q('.novel-moyu-listen-controls')),
          buttons: document.querySelectorAll('.novel-moyu-listen-controls .novel-moyu-listen-btn').length,
          line: rect(line),
          card: rect(q('.novel-moyu-composer-card')),
          chip: rect(q('.novel-moyu-workspace-btn')),
        }
      })
      await context.close()

      expect(read.buttons).toBe(8)
      if (read.row === null || read.controls === null || read.line === null || read.card === null || read.chip === null) {
        throw new Error('missing narrow inline listen controls')
      }
      expect(read.chip.left).toBeLessThan(read.controls.left)
      // 一行放不下：换行后控制组落到第二行，右缘同样内收、行内不横向溢出
      expect(read.row.height).toBeGreaterThanOrEqual(56)
      expect(read.rowScrollW).toBeLessThanOrEqual((read.rowClientW ?? 0) + 1)
      expect(Math.round(read.card.right - read.controls.right)).toBe(24)
      expect(read.controls.top).toBeGreaterThan(read.row.top + 20)
      expect(read.line.height).toBe(2)
      expect(read.line.bottom).toBeLessThanOrEqual(read.card.top)
    } finally {
      stop()
      resetMoyuHostForTests()
      resetTtsPlayerForTests()
    }
  })
  it('空章听书：提示行在控制组上方、不画进度线，行内不横向溢出', async () => {
    const context = await browser.newContext({ viewport: { width: 375, height: 700 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(375, 700, 0, 0, false, true, { paragraphCount: 0, paragraphIndex: 0 })}</body></html>`)
    const read = await page.evaluate(() => {
      const rect = (el: Element | null): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
        if (el === null) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const q = (sel: string): Element | null => document.querySelector(sel)
      const hint = q('.novel-moyu-listen-hint')
      const row = q('.novel-moyu-workspace-row')
      return {
        row: rect(row),
        rowScrollW: row === null ? null : row.scrollWidth,
        rowClientW: row === null ? null : row.clientWidth,
        hint: rect(hint),
        text: hint?.textContent ?? null,
        controls: rect(q('.novel-moyu-listen-controls')),
        line: rect(q('.novel-moyu-listen-line')),
      }
    })
    await context.close()
    resetTtsPlayerForTests()
    if (read.row === null || read.hint === null || read.controls === null) {
      throw new Error('missing empty-chapter hint parts')
    }
    expect(read.text).toBe('本章没有可朗读的段落')
    expect(read.line).toBeNull()
    expect(read.hint.top).toBeGreaterThanOrEqual(read.row.top - 0.5)
    expect(read.hint.bottom).toBeLessThanOrEqual(read.controls.top + 0.5)
    expect(read.rowScrollW).toBeLessThanOrEqual((read.rowClientW ?? 0) + 1)
  })

  it('连败暂停：提示行在控制组上方、进度线仍在，行内不横向溢出', async () => {
    const context = await browser.newContext({ viewport: { width: 375, height: 700 } })
    const page = await context.newPage()
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(375, 700, 0, 0, false, true, { halt: { reason: 'consecutive-failures', failures: 2 } })}</body></html>`)
    const read = await page.evaluate(() => {
      const rect = (el: Element | null): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
        if (el === null) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const q = (sel: string): Element | null => document.querySelector(sel)
      const hint = q('.novel-moyu-listen-hint')
      const row = q('.novel-moyu-workspace-row')
      return {
        row: rect(row),
        rowScrollW: row === null ? null : row.scrollWidth,
        rowClientW: row === null ? null : row.clientWidth,
        hint: rect(hint),
        text: hint?.textContent ?? null,
        controls: rect(q('.novel-moyu-listen-controls')),
        line: rect(q('.novel-moyu-listen-line')),
        lineRole: q('.novel-moyu-listen-line')?.getAttribute('role') ?? null,
      }
    })
    await context.close()
    resetTtsPlayerForTests()
    if (read.row === null || read.hint === null || read.controls === null || read.line === null) {
      throw new Error('missing failure-hint parts')
    }
    expect(read.text).toContain('连续 2 段播放失败')
    expect(read.hint.top).toBeGreaterThanOrEqual(read.row.top - 0.5)
    expect(read.hint.bottom).toBeLessThanOrEqual(read.controls.top + 0.5)
    expect(read.lineRole).toBe('progressbar')
    expect(read.line.height).toBe(2)
    expect(read.rowScrollW).toBeLessThanOrEqual((read.rowClientW ?? 0) + 1)
  })
})