// @vitest-environment jsdom
/**
 * 源列表尾三轨的几何门（`DSH_BROWSER_GATE=1` 打开，旧名 `DSH_EPUB_BROWSER` 仍认；默认整门跳过，
 * `pnpm test` 不跑它）。表头是文字，表体是控件，宽度不同容易导致尾列错位。
 * 取真浏览器的 rect：操作与启停按右缘、AI 列按中心，列内读数差 ≤0.5px。
 *
 * 组件与样式都是**现物**：markup 由 `SourceList` / `SettingsSection` 出，CSS 用发布用的
 * `NOVEL_CSS` 那一份——不在这里手抄类名结构，抄来的形状只会绿给自己看。不起服务、不读站点。
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'
import { SettingsSection } from '../../packages/client/src/sources/views/SettingsSection.js'
import { SourceList } from '../../packages/client/src/sources/views/SettingsSourceList.js'
import { NovelStatusOverlay } from '../../packages/client/src/app/views/NovelStatusOverlay.js'
import { pushError, resetTransient } from '../../packages/client/src/app/transient.js'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { CopyProvider, enTranslate } from '../../packages/client/src/copy/index.js'
import { makeDeps } from '../client/fake-deps.js'
import { must, pick } from '../support/fixture.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'

const ENABLED = BROWSER_GATE_ENABLED

/** 两行真实形状：一行全亮（AI 勾着），一行停用 + 坏源（长名分组都有）——尾三格的内容各不相同，
 *  「行间也不许漂移」才有得量。 */
const src = (over: Partial<SourcePublic> & { id: string; name: string }): SourcePublic => ({
  baseUrl: `https://${over.id}.com`,
  enabled: true,
  aiSearch: false,
  groups: [],
  type: 'text',
  status: 'verified',
  importedAt: 0,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities: DEFAULT_CAPABILITIES,
  ...over,
})
const ROWS: SourcePublic[] = [
  src({ id: 'a', name: '源A', aiSearch: true, groups: ['小说'] }),
  src({
    id: 'b',
    name: '源B名字比较长一点且分组也很长',
    enabled: false,
    status: 'broken',
    groups: ['特别长的书源分组'],
  }),
]

/** 一次量到的读数：操作/启停取右缘，AI 取中心（表头格与行内勾都居中）；
 *  窄档表头只保留名称/状态，尾三列表头应隐藏。 */
interface TailRects {
  overflow: number
  reachable: boolean
  switchesMatch: boolean
  headTailHidden: boolean
  head: { actions: number; ai: number; enabled: number }
  rows: Array<{ actions: number; ai: number; enabled: number }>
}

const probe = `(() => {
  const num = (v) => (typeof v === 'number' ? v : -1)
  const right = (el) => num(el.getBoundingClientRect().right)
  const center = (el) => { const r = el.getBoundingClientRect(); return num((r.left + r.right) / 2) }
  const table = document.querySelector('[role="table"]')
  const rows = [...table.querySelectorAll('[data-novel-source-row]')]
  const cells = table.querySelectorAll('[role="columnheader"]')
  return JSON.stringify({
    overflow: table.scrollWidth - table.clientWidth,
    switchesMatch: rows.every(row => {
      const toggle = row.querySelector('[role="switch"]')
      const thumb = row.querySelector('[data-novel-switch-thumb]')
      if (!toggle || !thumb || thumb.getBoundingClientRect().width === 0) return false
      return toggle.getAttribute('aria-checked') === 'true'
        ? center(thumb) > center(toggle)
        : center(thumb) < center(toggle)
    }),
    reachable: rows.every(row => {
      const controls = row.querySelectorAll('[aria-haspopup="menu"], [data-novel-ai-toggle], [role="switch"]')
      return controls.length === 3 && [...controls].every(control => {
        const rect = control.getBoundingClientRect()
        return control.contains(document.elementFromPoint(center(control), rect.top + rect.height / 2))
      })
    }),
    headTailHidden: [...cells].slice(4, 7).every(cell => cell.getClientRects().length === 0),
    head: { actions: right(cells[4]), ai: center(cells[5]), enabled: right(cells[6]) },
    rows: rows.map((r) => ({
      actions: right(r.querySelector('[aria-haspopup="menu"]')),
      ai: center(r.querySelector('[data-novel-ai-toggle]')),
      enabled: right(r.querySelector('[role="switch"]')),
    })),
  })
})()`

describe.skipIf(!ENABLED)('浏览器几何：源列表尾三轨的表头/表体对齐（AI 列判中心）', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  // 四道浏览器门并行时，冷启动的 Chromium 收尾可超过缺省 10s 钩子时限：只延这一颗，判据不动
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  async function measure(width: number, english = false): Promise<TailRects> {
    const list = (
      <SourceList
        sources={ROWS}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={makeDeps()}
      />
    )
    const markup = renderToStaticMarkup(english ? <CopyProvider value={enTranslate}>{list}</CopyProvider> : list)
    const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage()
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>${NOVEL_CSS}</style></head>` +
        `<body><div class="novel-root"><div data-novel-scope>${markup}</div></div></body></html>`,
    )
    const out = JSON.parse(await page.evaluate(probe)) as TailRects
    await page.context().close()
    expect(out.switchesMatch, '启用和停用开关的滑块位置应与状态一致').toBe(true)
    return out
  }

  /** 逐列判：操作/启停按右缘、AI 按中心（差 0.5px 内算同一条线）；行与行之间同判。 */
  function expectTailAligned(m: TailRects): void {
    expect(m.overflow, '书源表没有横向溢出').toBe(0)
    expect(m.reachable, '每行三个控件的中心点都可点击').toBe(true)
    expect(m.rows.length, '两行都在场').toBe(2)
    expect(m.headTailHidden, '单行表头下尾三列列头可见').toBe(false)
    for (const key of ['actions', 'enabled'] as const) {
      for (const [i, r] of m.rows.entries()) {
        expect
          .soft(Math.abs(r[key] - m.head[key]), `第 ${i} 行 ${key} 列：表头与表体右缘错位 ${r[key] - m.head[key]}px`)
          .toBeLessThanOrEqual(0.5)
      }
      expect
        .soft(Math.abs(pick(m.rows, 1)[key] - pick(m.rows, 0)[key]), `${key} 列：行与行右缘错位`)
        .toBeLessThanOrEqual(0.5)
    }
    for (const [i, r] of m.rows.entries()) {
      expect
        .soft(Math.abs(r.ai - m.head.ai), `第 ${i} 行 AI 列：表头与勾的中心错位 ${r.ai - m.head.ai}px`)
        .toBeLessThanOrEqual(0.5)
    }
    expect.soft(Math.abs(pick(m.rows, 1).ai - pick(m.rows, 0).ai), 'AI 列：行与行中心错位').toBeLessThanOrEqual(0.5)
  }

  /** 两行卡片表：表头只留名称/状态（尾三列表头隐藏），行内控件逐行对齐且都可点。 */
  function expectMobileRows(m: TailRects): void {
    expect(m.overflow, '书源表没有横向溢出').toBe(0)
    expect(m.reachable, '每行三个控件的中心点都可点击').toBe(true)
    expect(m.rows.length, '两行都在场').toBe(2)
    expect(m.headTailHidden, '两行卡片表隐藏操作/AI/启用列头（AI 勾选自带可见 label）').toBe(true)
    for (const key of ['actions', 'ai', 'enabled'] as const) {
      expect
        .soft(Math.abs(pick(m.rows, 1)[key] - pick(m.rows, 0)[key]), `${key} 列：行与行错位`)
        .toBeLessThanOrEqual(0.5)
    }
  }

  it('宽档：操作/启停右缘、AI 中心逐列对齐', async () => {
    expectTailAligned(await measure(1200))
  })

  it('窄档（容器查询收掉地址列后）：同判据——列轨数变了，对齐义务不变', async () => {
    expectTailAligned(await measure(500))
  })

  it.each([320, 360, 460])('双行表 %i px：长名称、英文状态与操作区互不遮挡', async (width) => {
    expectMobileRows(await measure(width, true))
  })

  it('常驻状态条不挤动面板，标题有左留白，浮层内外的按钮都可点击', async () => {
    const markup = renderToStaticMarkup(<SettingsSection deps={makeDeps()} withStyles={false} />)
    const page = await (await browser.newContext({ viewport: { width: 684, height: 760 } })).newPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style>` +
          `<style>${NOVEL_CSS}</style></head>` +
          `<body><div class="novel-root" data-novel-root data-novel-scope>${markup}</div></body></html>`,
      )
      const top = page.locator('[data-novel-import-open]')
      const before = await top.boundingBox()
      const height = await page.evaluate(() => document.body.scrollHeight)
      pushError('源列表未能载入')
      const overlay = renderToStaticMarkup(<NovelStatusOverlay focusPanel={() => {}} />)
      await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), overlay)
      await page.locator('[data-novel-status-bar]').getByRole('button').click({ trial: true, timeout: 2000 })
      await top.click({ trial: true, timeout: 2000 })
      expect(await top.boundingBox()).toEqual(before)
      expect(await page.evaluate(() => document.body.scrollHeight)).toBe(height)
      const out = await page.evaluate(() => {
        const view = document.querySelector('[data-novel-view="sources"]')
        const title = view?.querySelector('[data-novel-source-list] [role="heading"]')
        if (!(view instanceof HTMLElement) || !(title instanceof HTMLElement)) throw new Error('缺书源管理视图或标题')
        const viewBox = view.getBoundingClientRect()
        const titleBox = title.getBoundingClientRect()
        return {
          offset: titleBox.left - viewBox.left,
          titleWidth: titleBox.width,
        }
      })
      expect(out.offset, '标题左缘不能贴住面板左缘').toBeGreaterThan(0)
      expect(out.titleWidth, '标题有正常排版宽度').toBeGreaterThan(0)
    } finally {
      resetTransient()
      await page.context().close()
    }
  })
})

describe.skipIf(!ENABLED)('浏览器视觉：书源管理深浅对比度与两层平铺', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)
  afterEach(cleanup)

  it.each(['top', 'bottom'] as const)('操作按钮在视口 %s 端时，所有菜单项都能直接点到', async (edge) => {
    const { container, getByRole } = render(
      <SourceList
        sources={[pick(ROWS, 0)]}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={makeDeps()}
      />,
    )
    const name = '更多动作 源A'
    const button = getByRole('button', { name })
    const height = 720
    const page = await browser.newPage({ viewport: { width: 800, height } })
    try {
      let inset = 0
      const show = () =>
        page.setContent(panelDocument(`<div style="padding-top:${inset}px">${container.innerHTML}</div>`, 'light'))
      await show()
      const trigger = page.getByRole('button', { name })
      if (edge === 'bottom') {
        const start = must(await trigger.boundingBox(), '源行操作按钮')
        inset = height - start.y - start.height - 8
        await show()
      }
      // React 在 jsdom 内处理开关。用浏览器量得的可见区和触发位置驱动同一组件，再检查其真实菜单。
      const box = must(await trigger.boundingBox(), '源行操作按钮')
      vi.spyOn(document.documentElement, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, height))
      vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(box.x, box.y, box.width, box.height))
      fireEvent.click(button)
      await show()
      const menu = page.getByRole('menu', { name: '源A' })
      const bounds = must(await menu.boundingBox(), '操作菜单')
      // 菜单边缘可以覆盖按钮边缘，中心必须留给再次点击关闭。
      const center = box.y + box.height / 2
      if (edge === 'bottom') expect(bounds.y + bounds.height).toBeLessThan(center)
      else expect(bounds.y).toBeGreaterThan(center)
      const centerClickable = (el: Element) => {
        const rect = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      }
      expect(await trigger.evaluate(centerClickable)).toBe(true)
      const items = menu.getByRole('menuitem')
      expect(await items.count()).toBeGreaterThan(0)
      for (const item of await items.all()) {
        expect(await item.evaluate(centerClickable)).toBe(true)
      }
    } finally {
      vi.restoreAllMocks()
      await page.close()
    }
  })

  it.each(['light', 'dark'] as const)('%s 下 AI 标记与主按钮可辨认，待办入口不遮挡源列表', async (theme) => {
    const deps = makeDeps({ apiGet: vi.fn(async () => ROWS) })
    const { container } = render(<SettingsSection deps={deps} withStyles={false} />)
    await waitFor(() => expect(container.querySelector('[data-novel-inbox-trigger]')).not.toBeNull())
    const page = await browser.newPage({ viewport: { width: 684, height: 760 } })
    try {
      await page.setContent(panelDocument(container.innerHTML, theme))
      const trigger = page.getByRole('button', { name: /^待办/ })
      expect(await trigger.getAttribute('aria-expanded')).toBe('false')
      expect(await page.getByRole('dialog').count()).toBe(0)
      const first = await page.locator('[data-novel-source-row]').first().boundingBox()
      expect(first?.y).toBeLessThan(220)
      expect(await contrastRatio(page.locator('[data-novel-import-open]'))).toBeGreaterThanOrEqual(4.5)
      const ai = page.locator('[data-novel-ai-active="true"]').first()
      expect(await contrastRatio(ai.locator('svg'), ai.getByRole('checkbox'))).toBeGreaterThanOrEqual(3)
    } finally {
      await page.close()
    }
  })
})
