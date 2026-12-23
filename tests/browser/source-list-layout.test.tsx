// @vitest-environment jsdom
/**
 * 源列表尾三轨的几何门（`DSH_BROWSER_GATE=1` 打开，旧名 `DSH_EPUB_BROWSER` 仍认；默认整门跳过，
 * `pnpm test` 不跑它）。jsdom 量不到排版，而这条 bug 只在真排版下现形：每个 `.novel-tr` 是独立
 * grid，`auto` 轨按各自内容算宽——表头是文字、表体是控件，宽度天然不同，尾列就会表头/表体错位
 * （修复前实测：操作列 25.5px，2026-11）。故读数取真浏览器的 rect：操作与启停按右缘、AI 列按
 * 中心（方形勾与表头都居中），列内读数差 ≤0.5px；定宽轨的取值口径归
 * `packages/client/src/styles/controls.css` 的 `.novel-tr.src`。
 *
 * 组件与样式都是**现物**：markup 由 `SourceList` / `SettingsSection` 出，CSS 用发布用的
 * `NOVEL_CSS` 那一份——不在这里手抄类名结构，抄来的形状只会绿给自己看。不起服务、不读站点。
 */
import { cleanup, render, waitFor } from '@testing-library/react'
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'
import { SettingsSection } from '../../packages/client/src/sources/views/SettingsSection.js'
import { SourceList } from '../../packages/client/src/sources/views/SettingsSourceList.js'
import { NOVEL_CSS, STATUS_CSS } from '../../packages/client/src/styles.js'
import { CopyProvider, enTranslate } from '../../packages/client/src/copy/index.js'
import { makeDeps } from '../client/fake-deps.js'
import { pick } from '../support/fixture.js'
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
    reachable: rows.every(row => {
      const controls = row.querySelectorAll('[aria-haspopup="menu"], [data-novel-ai-toggle], [role="switch"]')
      return controls.length === 3 && [...controls].every(control => {
        const rect = control.getBoundingClientRect()
        return control.contains(document.elementFromPoint(center(control), rect.top + rect.height / 2))
      })
    }),
    headTailHidden: [...cells].slice(4, 7).every(cell => getComputedStyle(cell).display === 'none'),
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

  it('常驻状态层在面板之后补注公共样式：书源管理标题仍吃视图自己的左内边距', async () => {
    const markup = renderToStaticMarkup(<SettingsSection deps={makeDeps()} withStyles={false} />)
    const page = await (await browser.newContext({ viewport: { width: 684, height: 760 } })).newPage()
    try {
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style>` +
          `<style>${NOVEL_CSS}</style><style>${STATUS_CSS}</style></head>` +
          `<body><div class="novel-root" data-novel-root data-novel-scope>${markup}</div></body></html>`,
      )
      const out = await page.evaluate(() => {
        const view = document.querySelector('[data-novel-view="sources"]')
        const title = view?.querySelector('[data-novel-source-list] strong')
        if (!(view instanceof HTMLElement) || !(title instanceof HTMLElement)) throw new Error('缺书源管理视图或标题')
        const viewBox = view.getBoundingClientRect()
        const titleBox = title.getBoundingClientRect()
        return {
          paddingLeft: Number.parseFloat(getComputedStyle(view).paddingLeft),
          offset: titleBox.left - viewBox.left,
          titleWidth: titleBox.width,
        }
      })
      expect(out.paddingLeft, '后注的公共样式不能把书源管理视图的左内边距清零').toBeGreaterThan(0)
      expect(out.offset, '标题左缘应留出视图内边距，不能贴住面板左缘').toBeGreaterThanOrEqual(out.paddingLeft - 0.5)
      expect(out.titleWidth, '标题有正常排版宽度').toBeGreaterThan(0)
    } finally {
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
