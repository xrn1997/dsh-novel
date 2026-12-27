// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Browser } from 'playwright'
import { ROUTES, TTS_DEFAULTS } from '@dsh-novel/shared/wire.js'
import type { TtsBookCastView } from '@dsh-novel/shared/wire.js'
import { BROWSER_GATE_ENABLED, browserFixture, box } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'
import type { StageFixture } from './moyu-stage-fixture.js'

const cast: TtsBookCastView = {
  identity: { key: 'a'.repeat(64), title: '几何样本书', author: '作者', schemaVersion: 1 },
  storageKey: 'a'.repeat(64),
  graphRevision: 1,
  mode: 'multi',
  narratorVoiceId: null,
  entities: Array.from({ length: 12 }, (_, index) => ({
    entityId: `global:角色${index + 1}`,
    displayName: `角色${index + 1}`,
    aliases: [],
    mentionCount: 7,
    dialogueCount: 4,
    genderScore: 1,
    genderOverride: null,
    ageHint: 'adult',
    roleTier: 'main',
    voiceId: null,
    locked: false,
    lockMissingOnEngine: false,
    admitted: true,
  })),
  constraints: [],
  titleRewriteSuggestions: [],
  chaptersRecorded: 12,
}

describe.skipIf(!BROWSER_GATE_ENABLED)('浏览器几何：摸鱼舞台', () => {
  let browser: Browser
  let script: string
  const failures: string[] = []

  beforeAll(async () => {
    script = await browserFixture(new URL('./moyu-stage-fixture.tsx', import.meta.url), 'MoyuFixture')
    browser = await launchBrowser()
  }, 90000)
  afterAll(async () => {
    await browser.close()
  }, 90000)
  afterEach(async () => {
    for (const context of browser.contexts()) await context.close()
    expect(failures.splice(0)).toEqual([])
  })

  async function stage(width: number, height: number, config: StageFixture = {}, theme: 'light' | 'dark' = 'light') {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(2200)
    page.on('pageerror', (error) => failures.push(error.message))
    // 所有请求都在内存中应答，独立页没有真实书架、宿主会话或外部语音服务。
    await page.route('**/*', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/')
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: panelDocument('', theme) })
      const value = path.endsWith('/' + ROUTES.ttsSources.path)
        ? { sources: [{ id: TTS_DEFAULTS.engineId, kind: 'builtin', profile: { tier: 'T2' }, voices: [] }] }
        : path.endsWith('/' + ROUTES.ttsCastGet.path)
          ? cast
          : path.endsWith('/' + ROUTES.ttsDramaExportStatus.path)
            ? { job: null }
            : undefined
      if (value === undefined) {
        failures.push(path)
        return route.abort()
      }
      return route.fulfill({ json: { ok: true, value } })
    })
    await page.goto('https://novel-browser.invalid/')
    await page.addScriptTag({ content: script })
    await page.evaluate(
      (options) =>
        (window as unknown as { MoyuFixture: { mount: (config: StageFixture) => void } }).MoyuFixture.mount(options),
      config,
    )
    const root = page.getByRole('dialog', { name: '几何样本书 · 摸鱼模式' })
    await root.waitFor()
    return {
      page,
      root,
      files: root.getByRole('complementary', { name: '文件' }),
      main: root.getByRole('main'),
      card: root.locator('[data-novel-moyu-composer]'),
      turn: root.locator('[data-turn-index="0"]'),
    }
  }

  it('宽屏舞台只覆盖主内容区，文件坞与输入卡互不遮挡，正文和输入卡同轴', async () => {
    const { root, files, main, card, turn } = await stage(1280, 900, { left: 200, top: 40 })
    expect(await box(root)).toMatchObject({ x: 200, y: 40, width: 1080, height: 860 })
    const side = await box(files)
    expect(side.width).toBe(486)
    expect(side.right).toBe(1280)
    expect((await box(files.getByRole('separator'))).width).toBeGreaterThanOrEqual(8)
    const body = await box(main)
    expect(body.right).toBe(side.x)
    const header = await box(main.locator('header'))
    expect(header.height).toBe(76)
    expect((await box(main.getByRole('tablist'))).y).toBeGreaterThan((await box(main.getByRole('navigation'))).y)
    const column = await box(turn)
    const input = await box(card)
    expect(column.width).toBeLessThanOrEqual(880)
    expect(Math.abs(column.center - input.center)).toBeLessThanOrEqual(1.5)
    expect(input.x).toBeGreaterThanOrEqual(body.x)
    expect(input.right).toBeLessThanOrEqual(body.right + 1)
    expect((await box(root.locator('[data-composer-stat="listen"]'))).y).toBeGreaterThanOrEqual(input.bottom - 1)
  })

  it('文件短标签完整显示，收起按钮不遮挡文字', async () => {
    const { files } = await stage(1280, 900)
    const tab = files.getByRole('tab', { name: '文件', selected: true })
    const title = tab.getByText('文件', { exact: true })
    const textRight = await title.evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect().right
    })
    expect(textRight).toBeLessThanOrEqual((await box(title)).right + 0.5)
    expect(textRight).toBeLessThanOrEqual((await box(files.getByRole('button', { name: '收起侧边栏' }))).x)
  })

  it.each([
    { width: 420, left: 0, overlay: true },
    { width: 1280, left: 800, overlay: true },
    { width: 767, left: 0, overlay: true },
    { width: 768, left: 0, overlay: false },
  ])('视口 $width 左侧预留 $left 后，文件坞按实际面板宽度切换覆盖或并排', async ({ width, left, overlay }) => {
    const { root, main, files, card, turn } = await stage(width, 700, { left })
    expect(await box(root)).toMatchObject({ x: left, width: width - left, height: 700 })
    const side = await box(files)
    expect(side.right).toBeCloseTo(width, 0)
    expect(side.bottom).toBeCloseTo(700, 0)
    if (overlay) {
      expect(side.x).toBe(left)
      expect((await box(main)).width).toBe(width - left)
    } else {
      expect(side.x).toBeGreaterThan(left)
      expect((await box(main)).right).toBeCloseTo(side.x, 0)
    }
    await files.getByRole('button', { name: '收起右侧边栏' }).click()
    await files.waitFor({ state: 'detached' })
    expect((await box(turn)).width).toBeGreaterThan(0)
    const input = await box(card)
    expect(input.x).toBeGreaterThanOrEqual(left)
    expect(input.right).toBeLessThanOrEqual(width + 1)
  })

  it('窗口缩放和文件坞收起后，更多操作仍对齐触发按钮，快速打开不越出文件坞', async () => {
    const { page, root, files } = await stage(1280, 900)
    const more = root.getByRole('button', { name: '更多操作' })
    const menu = root.getByRole('menu', { name: '更多操作' })
    const delta = async () => Math.abs((await box(menu)).right - (await box(more)).right)
    await more.click()
    await expect.poll(delta).toBeLessThanOrEqual(1)
    await page.setViewportSize({ width: 1100, height: 780 })
    await expect.poll(delta).toBeLessThanOrEqual(1)
    await root.evaluate((el) => {
      const port = el.closest<HTMLElement>('[data-novel-main]')
      if (port !== null) port.style.left = '160px'
    })
    await expect.poll(() => box(root).then((b) => b.x)).toBe(160)
    await expect.poll(delta).toBeLessThanOrEqual(1)
    await page.keyboard.press('Escape')
    await files.getByRole('button', { name: '打开文件' }).click()
    await root.getByRole('menuitem', { name: '打开文件…' }).click()
    const quick = await box(root.getByRole('dialog', { name: '打开文件' }))
    const side = await box(files)
    expect(quick.x).toBeGreaterThanOrEqual(side.x)
    expect(quick.right).toBeLessThanOrEqual(side.right)
    await page.keyboard.press('Escape')
    await files.getByRole('button', { name: '收起右侧边栏' }).click()
    await more.click()
    await expect.poll(delta).toBeLessThanOrEqual(1)
  })

  it.each([375, 1280])('宽度 %i 下四组实时读数单行居中，不占用正文或输入卡', async (width) => {
    const { root, card } = await stage(width, 800, { dockOpen: false, listening: true })
    const icons = root.locator('[data-composer-stat]')
    const cells = await icons.all()
    expect(cells).toHaveLength(4)
    const boxes = await Promise.all(cells.map(box))
    const input = await box(card)
    expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBe(1)
    expect(Math.min(...boxes.map((b) => b.y))).toBeGreaterThanOrEqual(input.bottom - 1)
    const start = Math.min(...boxes.map((b) => b.x))
    const end = Math.max(...boxes.map((b) => b.right))
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeLessThanOrEqual(width + 1)
    expect(Math.abs((start + end) / 2 - input.center)).toBeLessThanOrEqual(2)
    for (const cell of cells) expect(await contrastRatio(cell)).toBeGreaterThanOrEqual(4.5)
    const listen = icons.and(root.getByRole('button', { name: /语音朗读/ }))
    const visible = await listen.innerText()
    expect(visible).toContain('2/3')
    expect(visible.includes('1x')).toBe(width > 400)
    expect(await root.locator('[data-novel-moyu-seat]').getByRole('button', { name: '暂停' }).count()).toBe(0)
  })

  it('模型选择浮层贴近触发按钮，键盘退出后焦点可继续操作', async () => {
    const { page, root } = await stage(1280, 900, { workspace: true })
    const trigger = root.getByRole('button', { name: /当前模型/ })
    await trigger.click()
    const menu = root.getByRole('menu', { name: '选择模型' })
    const triggerBox = await box(trigger)
    const panel = await box(menu)
    expect(panel.y).toBeGreaterThanOrEqual(0)
    expect(panel.x).toBeGreaterThanOrEqual(0)
    expect(panel.right).toBeLessThanOrEqual(1280)
    expect(triggerBox.y - panel.bottom).toBeGreaterThanOrEqual(0)
    expect(triggerBox.y - panel.bottom).toBeLessThanOrEqual(12)
    expect(panel.right).toBeGreaterThan(triggerBox.x)
    expect(panel.x).toBeLessThan(triggerBox.right)
    expect(await menu.getByRole('menuitem', { name: /模型/ }).evaluate((el) => el === document.activeElement)).toBe(
      true,
    )
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'detached' })
    expect(await trigger.evaluate((el) => el === document.activeElement)).toBe(true)
  })

  it('播放按钮保持同行，设置可操作且演员表只有角色列表可滚动', async () => {
    const { root } = await stage(1024, 720, { listening: true, dockOpen: false })
    await root.getByRole('button', { name: /语音朗读/ }).click()
    const controls = root.getByRole('dialog', { name: '语音朗读' })
    const surface = await box(controls)
    expect(await controls.getByRole('progressbar').count()).toBe(0)
    const [previous, pause, stop, next] = await Promise.all(
      ['上一段', '暂停', '停止听书', '下一段'].map((name) => box(controls.getByRole('button', { name }))),
    )
    if (!previous || !pause || !stop || !next) throw new Error('missing transport')
    expect(new Set([previous, pause, stop, next].map((r) => Math.round(r.y))).size).toBe(1)
    expect(pause.width / stop.width).toBeCloseTo(2, 1)
    expect(previous.x).toBeGreaterThanOrEqual(surface.x)
    expect(next.right).toBeLessThanOrEqual(surface.right)
    for (const button of await controls.getByRole('button').all()) {
      expect(await button.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
    await controls.getByRole('button', { name: '听书设置' }).click()
    const settings = root.getByRole('dialog', { name: '听书设置' }).first()
    const settingsBox = await box(settings)
    expect(settingsBox.y).toBeGreaterThanOrEqual(0)
    expect(settingsBox.bottom).toBeLessThanOrEqual(720)
    await settings.getByRole('button', { name: /演员表与纠错/ }).click()
    const drawer = root.getByRole('dialog', { name: '演员表与纠错' }).first()
    const last = drawer.getByText('角色12', { exact: true })
    await last.waitFor({ state: 'attached' })
    const scroll = await last.evaluate((el) => {
      const scrolls = []
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        if (node.scrollHeight - node.clientHeight > 1 && /auto|scroll/.test(getComputedStyle(node).overflowY))
          scrolls.push(node)
      }
      return { total: scrolls.length, containsTitle: scrolls.some((box) => box.textContent.includes('演员表与纠错')) }
    })
    expect(scroll).toEqual({ total: 1, containsTitle: false })
    await last.scrollIntoViewIfNeeded()
    const panel = await box(drawer)
    expect(panel.y).toBeGreaterThanOrEqual(0)
    expect(panel.bottom).toBeLessThanOrEqual(720)
    expect((await box(last)).bottom).toBeLessThanOrEqual(panel.bottom)
  })

  it.each(['light', 'dark'] as const)('%s 下文件上传失败仍能看清重试入口、移除、发送与两个起播按钮', async (theme) => {
    const { root, page } = await stage(1024, 720, { dockOpen: false, workspace: true }, theme)
    const input = root.getByRole('textbox')
    await input.fill('示例')
    const send = root.getByRole('button', { name: '在工作区启动新会话' })
    expect(await contrastRatio(send)).toBeGreaterThanOrEqual(3)
    await root
      .locator('input[type=file]')
      .setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') })
    const remove = root.getByRole('button', { name: '移除附件 a.txt' })
    await remove.waitFor()
    await page.evaluate(() =>
      (window as unknown as { MoyuFixture: { failUpload: () => void } }).MoyuFixture.failUpload(),
    )
    await root.getByRole('button', { name: '重试上传 a.txt' }).waitFor()
    expect(await contrastRatio(remove)).toBeGreaterThanOrEqual(4.5)
    await root.getByRole('button', { name: /语音朗读/ }).click()
    const start = root.getByRole('button', { name: '开始朗读' })
    expect(await contrastRatio(start)).toBeGreaterThanOrEqual(4.5)
    await root.getByRole('button', { name: '听书设置' }).click()
    expect(await contrastRatio(start)).toBeGreaterThanOrEqual(4.5)
  })

  it('真实滚动跟读后正在朗读的整段落在输入座上方', async () => {
    const text = Array.from(
      { length: 80 },
      (_, i) => `这是第${i + 1}段正文，用来把会话流撑出滚动条，测量吸底输入座会不会遮挡当前朗读段。`,
    ).join('\n')
    const { root } = await stage(1280, 900, { left: 200, top: 40, text, listening: true, listenParagraph: 78 })
    const scroll = root.locator('[data-novel-moyu-scroll]')
    const live = root.locator('[data-pidx][aria-current="true"]')
    expect(await live.textContent()).toContain('第79段正文')
    await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    const seat = await box(root.locator('[data-novel-moyu-seat]'))
    const area = await box(scroll)
    expect(seat.y).toBeLessThan(area.bottom)
    const line = await box(live)
    expect(line.y).toBeGreaterThanOrEqual(area.y)
    expect(line.bottom).toBeLessThanOrEqual(seat.y + 1)
  })
})
