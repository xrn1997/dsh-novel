// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { DEFAULT_PREFS } from '../../packages/client/src/app/store.js'
import type { ReaderSceneState } from '../../packages/client/src/reader/reader-scene.js'
import type { ReaderSessionState } from '../../packages/client/src/reader/reader-session.js'
import { NovelStyles } from '../../packages/client/src/styles.js'
import { resetTtsPlayerForTests, ttsPlayer } from '../../packages/client/src/tts/player.js'
import { MoyuStage, measureMoyuStageRect } from '../../packages/client/src/moyu/views/MoyuStage.js'
import { moyuFollowScrollTopOf } from '../../packages/client/src/moyu/geometry.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { attachMoyuHost, refreshMoyuWorkspaces, resetMoyuHostForTests } from '../../packages/client/src/moyu/host.js'
import { makeFakeMoyuHost } from '../client/moyu/fake-moyu-host.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'

const ENABLED = BROWSER_GATE_ENABLED

const state: ReaderSessionState = {
  layout: null,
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
  seatAdded: false,
  joinBusy: false,
  joinError: null,
  mask: false,
  escOwner: 'none',
}

function markup(
  width = 1280,
  height = 900,
  left = 200,
  top = 40,
  dockOpen = true,
  listening = false,
  text?: string,
  listenParagraph = 1,
): string {
  const session = { requestJump: () => {}, waitingForShelf: false, pageTargetPlaced: () => {} }
  const scene = { toggle: () => {}, exitToShelf: () => {} }
  // 听书控制器的进料：真播放层的 store 先落到「正在听」状态，使第四格渲染出在听态读数。
  if (listening) {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 1,
      paragraphCount: 3,
      playing: false,
      rate: 1,
    })
  } else {
    resetTtsPlayerForTests()
  }
  return renderToStaticMarkup(
    <div data-novel-scope style={{ display: 'flex', width: `${width}px`, height: `${height}px` }}>
      <div style={{ width: `${left}px`, height: `${height}px` }} />
      <div
        data-novel-main
        style={{ position: 'relative', width: `${width - left}px`, height: `${height - top}px`, marginTop: `${top}px` }}
      >
        <NovelStyles />
        <MoyuStage
          session={session}
          sourceId="s1"
          bookKey="k1"
          title="几何样本书"
          state={
            text === undefined ? state : { ...state, chapters: [{ kind: 'text', text }, ...state.chapters.slice(1)] }
          }
          prefs={{ ...DEFAULT_PREFS, readingMode: 'moyu', moyuReveal: 'instant' }}
          follow={{
            yielded: false,
            takeOver: () => {},
            resume: () => {},
            syncPlayback: () => ({ follow: false, explicit: false, jumpTo: null }),
          }}
          scene={scene}
          sceneState={sceneState}
          listen={{
            showing: listening,
            active: listening,
            busy: false,
            chapterIndex: 0,
            paragraphIndex: listenParagraph,
          }}
          importNotesCount={0}
          onOpenExport={() => {}}
          onListen={() => {}}
          onStartFromReading={() => {}}
          onListenFrom={() => {}}
          onClose={() => {}}
          onNavigate={() => {}}
          onTtsError={() => {}}
          apiGet={async () => {
            throw new Error('no api in layout gate')
          }}
          defaultDockOpen={dockOpen}
        />
      </div>
    </div>,
  )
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

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  it('宽屏固定铺满插件主内容区，头 76px、坞默认 ~45% + 0 宽分隔条、状态坞在卡外、正文列与输入卡同轴', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup()}</body></html>`,
    )
    const stage = await page.$('.novel-moyu-stage')
    if (stage === null) throw new Error('missing Moyu stage')
    const measured = await page.evaluate(measureMoyuStageRect, stage)
    if (measured === null) throw new Error('missing novel main rect')
    expect(measured).toEqual({ left: 200, top: 40, width: 1080, height: 860 })
    await page.evaluate(
      ({ element, rect }) => {
        Object.assign(element.style, {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        })
      },
      { element: stage, rect: measured },
    )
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
    expect(
      Math.abs((read.column.left + read.column.right) / 2 - (read.composerCard.left + read.composerCard.right) / 2),
    ).toBeLessThanOrEqual(1.5)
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
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup()}</body></html>`,
    )
    const read = await page.evaluate(() => {
      const title = document.querySelector('.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-title')
      if (title === null) throw new Error('missing files tab title')
      const range = document.createRange()
      range.selectNodeContents(title)
      const textRect = range.getBoundingClientRect()
      const titleRect = title.getBoundingClientRect()
      const closeRect = title
        .closest('.novel-moyu-dock-tab')
        ?.querySelector('.novel-moyu-dock-tab-close')
        ?.getBoundingClientRect()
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
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(420, 700, 0, 0, false)}</body></html>`,
    )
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
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(420, 700, 0, 0, true)}</body></html>`,
    )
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
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(1280, 900, 800, 0, true)}</body></html>`,
    )
    const stage = await page.$('.novel-moyu-stage')
    if (stage === null) throw new Error('missing Moyu stage')
    const measured = await page.evaluate(measureMoyuStageRect, stage)
    if (measured === null) throw new Error('missing novel main rect')
    if (Math.round(measured.width) !== 480) throw new Error(`主内容区应为 480，实测 ${measured.width}`)
    await page.evaluate(
      ({ element, rect }) => {
        Object.assign(element.style, {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        })
      },
      { element: stage, rect: measured },
    )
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
    for (const [width, overlay] of [
      [767, true],
      [768, false],
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height: 700 } })
      const page = await context.newPage()
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(width, 700, 0, 0, true)}</body></html>`,
      )
      const stage = await page.$('.novel-moyu-stage')
      if (stage === null) throw new Error('missing Moyu stage')
      const measured = await page.evaluate(measureMoyuStageRect, stage)
      if (measured === null) throw new Error('missing novel main rect')
      if (Math.round(measured.width) !== width) throw new Error(`主内容区应为 ${width}，实测 ${measured.width}`)
      await page.evaluate(
        ({ element, rect }) => {
          Object.assign(element.style, {
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          })
        },
        { element: stage, rect: measured },
      )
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

  it('状态坞四格：四格一行、以舞台中心为轴居中、落在输入卡下方；听书控制器不占芯片行', async () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(1280, 900, 200, 40, true, true)}</body></html>`,
      )
      const stage = await page.$('.novel-moyu-stage')
      if (stage === null) throw new Error('missing Moyu stage')
      const measured = await page.evaluate(measureMoyuStageRect, stage)
      if (measured === null) throw new Error('missing novel main rect')
      await page.evaluate(
        ({ element, rect }) => {
          Object.assign(element.style, {
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
          })
        },
        { element: stage, rect: measured },
      )
      const read = await page.evaluate(() => {
        const rect = (
          el: Element | null,
        ): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
          if (el === null) return null
          const r = el.getBoundingClientRect()
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
        const q = (sel: string): Element | null => document.querySelector(sel)
        const dockEl = q('.novel-moyu-composer-dock')
        const cells = [...document.querySelectorAll('.novel-moyu-composer-dock [data-composer-stat]')]
        return {
          stage: rect(q('.novel-moyu-stage')),
          card: rect(q('.novel-moyu-composer-card')),
          dock: rect(dockEl),
          cells: cells.map((cell) => rect(cell)),
          dockScrollW: dockEl === null ? null : dockEl.scrollWidth,
          dockClientW: dockEl === null ? null : dockEl.clientWidth,
          controllerInRow: document.querySelectorAll('.novel-moyu-workspace-row .novel-moyu-listen-btn').length,
          queueDock: q('.novel-moyu-queue-dock') !== null,
        }
      })
      const controls = await page.locator('[data-composer-stat]').all()
      const contrasts = await Promise.all(controls.map((control) => contrastRatio(control)))
      const primaryContrast = await contrastRatio(page.locator('.novel-moyu-stage'))
      await context.close()

      expect(read.cells).toHaveLength(4)
      expect(contrasts).toHaveLength(4)
      // 普通三格同一层级，在听格更清楚。实际对比度同时考虑宿主底色和半透明前景。
      const [first, second, third, listening] = contrasts
      if (first === undefined || listening === undefined) throw new Error('缺少统计与听书格')
      expect([second, third]).toEqual([first, first])
      expect(first).toBeGreaterThanOrEqual(4.5)
      expect(listening).toBeGreaterThan(first)
      expect(listening).toBeLessThan(primaryContrast)
      if (read.stage === null || read.card === null || read.dock === null) throw new Error('missing composer parts')
      // 坞在输入卡外下方（宿主 InputBar .dock 同位）
      expect(read.dock.top).toBeGreaterThanOrEqual(read.card.bottom - 0.5)
      // 四格一行：同一行、以舞台中心为轴居中
      const cellRects = read.cells.filter((cell) => cell !== null)
      expect(new Set(cellRects.map((cell) => Math.round(cell.top))).size).toBe(1)
      const groupLeft = Math.min(...cellRects.map((cell) => cell.left))
      const groupRight = Math.max(...cellRects.map((cell) => cell.right))
      // 与输入卡同轴：坞的居中轴落在卡片中轴上（宿主统计坞同口径）
      expect(Math.abs((groupLeft + groupRight) / 2 - (read.card.left + read.card.right) / 2)).toBeLessThanOrEqual(2)
      expect(read.dockScrollW).toBeLessThanOrEqual((read.dockClientW ?? 0) + 1)
      // 控制器不再占芯片行；独立播放器整块退场
      expect(read.controllerInRow).toBe(0)
      expect(read.queueDock).toBe(false)
    } finally {
      stop()
      resetMoyuHostForTests()
      resetTtsPlayerForTests()
    }
  })

  it('窄屏状态坞：四格齐全、隐去副读数、不横向溢出', async () => {
    const context = await browser.newContext({ viewport: { width: 375, height: 700 } })
    const page = await context.newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(375, 700, 0, 0, false, true)}</body></html>`,
    )
    const read = await page.evaluate(() => {
      const q = (sel: string): Element | null => document.querySelector(sel)
      const dockEl = q('.novel-moyu-composer-dock')
      const secondaryDisplays = [...document.querySelectorAll('.novel-moyu-stat-secondary')].map(
        (el) => getComputedStyle(el).display,
      )
      const sepDisplays = [...document.querySelectorAll('.novel-moyu-stat-sep')].map(
        (el) => getComputedStyle(el).display,
      )
      const cells = [...document.querySelectorAll('.novel-moyu-composer-dock [data-composer-stat]')].map((el) =>
        Math.round(el.getBoundingClientRect().top),
      )
      return {
        count: cells.length,
        uniqueRows: new Set(cells).size,
        secondaryDisplays,
        sepDisplays,
        dockScrollW: dockEl === null ? null : dockEl.scrollWidth,
        dockClientW: dockEl === null ? null : dockEl.clientWidth,
      }
    })
    await context.close()
    resetTtsPlayerForTests()
    expect(read.count).toBe(4)
    expect(read.uniqueRows).toBe(1)
    expect(read.secondaryDisplays.length).toBeGreaterThan(0)
    expect(read.secondaryDisplays.every((display) => display === 'none')).toBe(true)
    expect(read.sepDisplays.every((display) => display === 'none')).toBe(true)
    expect(read.dockScrollW).toBeLessThanOrEqual((read.dockClientW ?? 0) + 1)
  })

  it('听书弹层：无进度条，暂停/停止 2:1 同行并列不溢出，2×2 配置格不溢出且原地设置面板不被裁切；演员表只留角色列表一条滚动条', async () => {
    const context = await browser.newContext({ viewport: { width: 1024, height: 720 } })
    const page = await context.newPage()
    const styles = renderToStaticMarkup(<NovelStyles />)
    // 复现真实 DOM 结构：.novel-moyu-menu-surface.is-dialog > .novel-moyu-listen（控制卡 & 原地设置视图）
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
      <div data-novel-scope>
        ${styles}
        <div class="novel-moyu-stage" data-novel-moyu style="position:fixed;inset:0;">
          <div id="active-surface" class="novel-moyu-menu-surface is-dialog" role="dialog" style="left:350px;bottom:80px;max-width:360px;">
            <div class="novel-moyu-listen">
              <div class="novel-moyu-listen-head">
                <span class="novel-moyu-listen-title">语音朗读</span>
                <span class="novel-moyu-listen-status"><span class="novel-moyu-listen-dot is-playing"></span><span>第 2 / 3 段</span></span>
              </div>
              <div class="novel-moyu-listen-hero">
                <div class="novel-moyu-listen-transport">
                  <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-step">‹</button>
                  <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-toggle"><span>暂停</span></button>
                  <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-stop"><span>停止</span></button>
                  <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-step">›</button>
                </div>
              </div>
              <div class="novel-moyu-listen-grid">
                <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-tile"><span class="novel-moyu-listen-tile-label">语速</span><span class="novel-moyu-listen-tile-val"><span>1.25x</span></span></button>
                <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-tile is-on"><span class="novel-moyu-listen-tile-label">定时</span><span class="novel-moyu-listen-tile-val"><span>本章结束</span></span></button>
                <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-tile"><span class="novel-moyu-listen-tile-label">定位</span><span class="novel-moyu-listen-tile-val"><span>正在朗读</span></span></button>
                <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-tile"><span class="novel-moyu-listen-tile-label">设置</span><span class="novel-moyu-listen-tile-val"><span>内置朗读</span></span></button>
              </div>
            </div>
          </div>
          <div id="settings-surface" class="novel-moyu-menu-surface is-dialog" role="dialog" style="left:60px;bottom:80px;max-width:360px;">
            <div class="novel-moyu-listen is-settings">
              <div class="novel-tts-panel" role="dialog">
                <div class="novel-tts-panel-head"><span class="novel-tts-panel-title">听书设置</span></div>
                <div class="novel-tts-group"><div class="novel-tts-row"><span class="novel-tts-label">语速</span><input class="novel-tts-range" type="range" /><span class="novel-tts-val">1x</span></div></div>
              </div>
            </div>
          </div>
          <div id="cast-surface" class="novel-moyu-menu-surface is-dialog" role="dialog" style="left:430px;bottom:80px;max-width:360px;">
            <div class="novel-moyu-listen is-settings is-cast">
              <div class="novel-tts-panel" role="dialog" data-scroll="inner">
                <div class="novel-tts-panel-head">
                  <button type="button" class="novel-tts-panel-back">‹</button>
                  <span class="novel-tts-panel-title">演员表与纠错</span>
                  <button type="button" class="novel-tts-panel-close">×</button>
                </div>
                <div class="novel-tts-cast">
                  <div class="novel-tts-group novel-tts-cast-mode"><div class="novel-tts-row"><span class="novel-tts-label">朗读模式</span></div></div>
                  <div class="novel-tts-group novel-tts-cast-fix"><span class="novel-tts-cast-badge">张三</span></div>
                  <div class="novel-tts-group novel-tts-cast-list">
                    <div class="novel-tts-cast-list-head"><span class="novel-tts-label">角色</span></div>
                    <div class="novel-tts-cast-scroll">
                      ${Array.from({ length: 12 }, (_, i) => `<div class="novel-tts-cast-card"><div class="novel-tts-cast-card-head"><span class="novel-tts-cast-name">角色 ${i + 1}</span></div></div>`).join('')}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </body></html>`)
    const read = await page.evaluate(() => {
      const rectOf = (el: Element | null): { top: number; bottom: number } | null => {
        if (el === null) return null
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom }
      }
      const castSurface = document.querySelector('#cast-surface')
      const castList = document.querySelector('#cast-surface .novel-tts-cast-scroll')
      // 可见竖滚动条 = overflow 允许滚动且内容确实溢出；两条就是用户看到的那对滚动条
      const scrollables = [...(castSurface?.querySelectorAll('*') ?? [])].filter((el) => {
        const style = getComputedStyle(el)
        return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1
      })
      const vals = [...document.querySelectorAll('.novel-moyu-listen-tile-val > span')].map((el) => ({
        scrollW: el.scrollWidth,
        clientW: el.clientWidth,
      }))
      const transportBtns = [...document.querySelectorAll('#active-surface .novel-moyu-listen-transport button')].map(
        (el) => {
          const r = el.getBoundingClientRect()
          const span = el.querySelector('span')
          return {
            top: r.top,
            width: r.width,
            height: r.height,
            textScrollW: span === null ? 0 : span.scrollWidth,
            textClientW: span === null ? 0 : span.clientWidth,
          }
        },
      )
      const toggleRect = document.querySelector('#active-surface .novel-moyu-listen-toggle')?.getBoundingClientRect()
      const stopRect = document.querySelector('#active-surface .novel-moyu-listen-stop')?.getBoundingClientRect()
      const surface = document.querySelector('#settings-surface')
      const panel = document.querySelector('#settings-surface .novel-tts-panel')
      const sr = surface?.getBoundingClientRect()
      const pr = panel?.getBoundingClientRect()
      return {
        hasProgressBar: document.querySelector('#active-surface [role="progressbar"]') !== null,
        transportBtns,
        toggleWidth: toggleRect?.width ?? 0,
        stopWidth: stopRect?.width ?? 0,
        vals,
        surfaceRect: sr === undefined ? null : { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom },
        panelRect:
          pr === undefined
            ? null
            : { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width, height: pr.height },
        cast: {
          surface: rectOf(castSurface),
          panel: rectOf(castSurface?.querySelector('.novel-tts-panel') ?? null),
          surfaceScrollHeight: castSurface?.scrollHeight ?? 0,
          surfaceClientHeight: castSurface?.clientHeight ?? 0,
          scrollables: scrollables.length,
          listIsScroller: castList !== null && scrollables.includes(castList),
          listScrollHeight: castList?.scrollHeight ?? 0,
          listClientHeight: castList?.clientHeight ?? 0,
          viewportHeight: innerHeight,
        },
      }
    })
    await context.close()

    expect(read.hasProgressBar).toBe(false)
    expect(read.transportBtns).toHaveLength(4)
    expect(new Set(read.transportBtns.map((b) => Math.round(b.top))).size).toBe(1)
    for (const btn of read.transportBtns) {
      expect(btn.height).toBe(36)
      expect(btn.textScrollW).toBeLessThanOrEqual(btn.textClientW + 1)
    }
    expect(read.toggleWidth / read.stopWidth).toBeGreaterThanOrEqual(1.85)
    expect(read.toggleWidth / read.stopWidth).toBeLessThanOrEqual(2.15)
    expect(read.vals).toHaveLength(4)
    for (const val of read.vals) {
      expect(val.scrollW).toBeLessThanOrEqual(val.clientW + 1)
    }
    if (read.surfaceRect === null || read.panelRect === null) throw new Error('missing settings surface/panel')
    expect(read.panelRect.width).toBeGreaterThan(200)
    expect(read.panelRect.height).toBeGreaterThan(40)
    expect(read.panelRect.left).toBeGreaterThanOrEqual(read.surfaceRect.left - 0.5)
    expect(read.panelRect.right).toBeLessThanOrEqual(read.surfaceRect.right + 0.5)
    expect(read.panelRect.top).toBeGreaterThanOrEqual(read.surfaceRect.top - 0.5)
    expect(read.panelRect.bottom).toBeLessThanOrEqual(read.surfaceRect.bottom + 0.5)
    // 演员表只留角色列表一条滚动条：外层菜单面不再滚动，也不许把面板顶出视口
    if (read.cast.surface === null || read.cast.panel === null) throw new Error('missing cast surface/panel')
    expect(read.cast.surfaceScrollHeight, '外层菜单面不再溢出（少了那条多余滚动条）').toBeLessThanOrEqual(
      read.cast.surfaceClientHeight + 1,
    )
    expect(read.cast.scrollables, '演员表视图里只有一个可见滚动容器').toBe(1)
    expect(read.cast.listIsScroller, '那一条滚动条属于角色列表').toBe(true)
    expect(read.cast.listScrollHeight, '角色列表真的溢出了，滚动条不是摆设').toBeGreaterThan(
      read.cast.listClientHeight + 1,
    )
    expect(read.cast.surface.top, '菜单面仍在视口内').toBeGreaterThanOrEqual(0)
    expect(read.cast.surface.bottom, '菜单面收在视口底缘以上').toBeLessThanOrEqual(read.cast.viewportHeight + 0.5)
    expect(read.cast.panel.bottom, '面板收在菜单面内（不被裁切）').toBeLessThanOrEqual(read.cast.surface.bottom + 0.5)
  })

  it('舞台实心底色按钮：深浅两档主题下「开始朗读」、附件删除钮与发送钮字样都读得清', async () => {
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1024, height: 720 } })
      const page = await context.newPage()
      await page.setContent(
        panelDocument(
          `<div class="novel-moyu-stage" style="position:fixed;inset:0">
            <div class="novel-moyu-menu-surface is-dialog">
              <div class="novel-moyu-listen">
                <div class="novel-moyu-listen-hero">
                  <button type="button" class="novel-moyu-listen-btn novel-moyu-listen-start"><span>开始朗读</span></button>
                </div>
              </div>
            </div>
            <div class="novel-moyu-menu-surface is-dialog">
              <div class="novel-moyu-listen is-settings">
                <div class="novel-tts-group"><div class="novel-tts-actions">
                  <button type="button" class="novel-moyu-listen-inline-start">开始朗读</button>
                </div></div>
              </div>
            </div>
            <button type="button" class="novel-moyu-att-remove is-failed" aria-label="删除附件">×</button>
            <button type="button" class="novel-moyu-send" aria-label="发送">↑</button>
          </div>`,
          theme,
        ),
      )
      for (const [selector, minRatio, label] of [
        ['.novel-moyu-listen-start', 4.5, '待机「开始朗读」'],
        ['.novel-moyu-listen-inline-start', 4.5, '设置内嵌「开始朗读」'],
        ['.novel-moyu-att-remove', 4.5, '附件删除钮'],
        // 发送钮是纯图标按钮（非文本 UI 组件 WCAG AA 阈值 3:1），白字配宿主 --novel-info-fill
        ['.novel-moyu-send', 3, '发送钮'],
      ] as const) {
        const ratio = await contrastRatio(page.locator(selector))
        expect(ratio, `${theme} 主题下${label}`).toBeGreaterThanOrEqual(minRatio)
      }
      await context.close()
    }
  })

  it('听书跟段扣掉吸底输入座：座盖住滚动区底部，落点让正在念的段整段落在座上方', async () => {
    const longText = Array.from(
      { length: 80 },
      (_, i) => `这是第${i + 1}段正文，用来把会话流撑出滚动条，好把正在念的段摆到输入座后面。`,
    ).join('\n')
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await context.newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">${markup(1280, 900, 200, 40, true, true, longText, 78)}</body></html>`,
    )
    // 把正在念的段滚到「贴着输入座上沿」的位置：实机上这一段会被卡挡住，但滚动区的 clientHeight 仍算得下。
    await page.evaluate(() => {
      const scroll = document.querySelector('.novel-moyu-scroll')
      const live = document.querySelector('.novel-moyu-p.is-tts-live')
      if (scroll === null || live === null) throw new Error('missing scroller or live paragraph')
      const delta = live.getBoundingClientRect().top - scroll.getBoundingClientRect().top
      scroll.scrollTop += delta - (scroll.clientHeight - 60)
    })
    const geom = await page.evaluate<{
      scroll: { top: number; bottom: number; height: number }
      seat: { top: number; bottom: number; height: number }
      live: { top: number; bottom: number; height: number }
      scrollTop: number
      scrollHeight: number
      clientHeight: number
    }>(`(() => {
      const scroll = document.querySelector('.novel-moyu-scroll')
      const live = document.querySelector('.novel-moyu-p.is-tts-live')
      const seat = document.querySelector('.novel-moyu-composer-seat')
      if (scroll === null || live === null || seat === null) throw new Error('missing moyu geometry')
      const rect = (el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom, height: r.height }
      }
      return {
        scroll: rect(scroll),
        seat: rect(seat),
        live: rect(live),
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
      }
    })()`)
    await context.close()

    expect(geom.seat.top, '输入座确实盖住了滚动区底部').toBeLessThan(geom.scroll.bottom)
    expect(geom.live.bottom, '摆的位置就是「段在座后面」').toBeGreaterThan(geom.seat.top)
    const bottomInset = Math.round(geom.clientHeight - (geom.seat.top - geom.scroll.top))
    expect(bottomInset, '扣掉的正是座盖住的那一段').toBeGreaterThan(0)
    const at = {
      scrollTop: geom.scrollTop,
      clientHeight: geom.clientHeight,
      scrollHeight: geom.scrollHeight,
      top: geom.live.top - geom.scroll.top,
      height: geom.live.height,
    }
    // 不算输入座 → 以为段已看见（这就是实机跳偏的根因）；算进去 → 必须重排。
    expect(moyuFollowScrollTopOf(at)).toBeNull()
    const target = moyuFollowScrollTopOf({ ...at, bottomInset })
    if (target === null) throw new Error('missing follow target')
    expect(target, '把段从座后面拉回可见带中心').toBeGreaterThan(geom.scrollTop)
  })
})
