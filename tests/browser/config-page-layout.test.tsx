// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Browser } from 'playwright'
import { AGENT_KEYS } from '../../packages/shared/src/config-names.js'
import { actions, fields } from './config-fixture.js'
import { NovelConfigPageView, watchSavebarPin } from '../../packages/client/src/sources/config-page.js'
import { savebarInset } from '../../packages/client/src/sources/config-page-view.js'
import { zhTranslate, type CopyKey } from '../../packages/client/src/copy/index.js'
import { must } from '../support/fixture.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio } from './panel-theme.js'

/**
 * 配置页几何门（`DSH_BROWSER_GATE=1` 打开，旧名 `DSH_EPUB_BROWSER` 仍认；默认整门跳过，`pnpm test` 不跑它）。
 *
 * 为什么这道门非开不可：这一页的行是本仓自绘的，几条主张在 jsdom 里都只是**字符串在场**——
 *   · 左导航在左、内容在右，右侧一次只放当前分区（别的分区的行不占版面）；
 *   · 字段行两条轴：左「标签 + 常显说明」，右「控件区（一条框 + 一行预设分段）」；
 *   · 单位与人话回读在框内（不占第二行、不跑到框右）；预设分段不越出控件列；
 *   · 保存条贴卡片底边——保存钮只在列表末尾的话，长列表就得滚回去找它。
 *
 * markup 由 `renderToStaticMarkup(NovelConfigPageView)` 出，CSS 是发布用的那一份
 * （组件自带 `<NovelStyles/>`，不在这里手抄样式）。不起服务、不读站点。
 */

const ENABLED = BROWSER_GATE_ENABLED

/** 各页的行数：分区表改了而这一格没跟上，就是「字段在界面上隐身」的那一类漂移。
 *  引擎管理页没有字段（对象数据管理区），不在这一张表里。 */
const PAGE_ROWS: readonly (readonly [CopyKey, number])[] = [
  ['config.group.search', 2],
  ['config.group.reading', 2],
  ['config.group.storage', 2],
  ['config.group.network', 1],
  ['config.group.agent', 1 + AGENT_KEYS.length],
  ['config.group.tts', 5],
  ['config.group.ttsDirector', 5],
]

interface Rect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}
interface RowRead {
  name: string
  row: Rect
  input: Rect
  label: Rect
  field: Rect
  unit: Rect | null
  read: Rect | null
  presets: Rect | null
  segs: Rect[]
  meaning: Rect | null
  meaningShown: boolean
  rowScroll: number
  rowClient: number
}
interface NavItemRead {
  rect: Rect
  current: string | null
  text: string
  key: string
}
interface Read {
  rows: RowRead[]
  nav: Rect
  navItems: NavItemRead[]
  main: Rect
  head: Rect
  savebar: Rect
  card: Rect
  manager: boolean
}

const probe = `(() => {
  const rect = (el) => { const b = el.getBoundingClientRect()
    return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height } }
  const maybe = (el) => el === null ? null : rect(el)
  const rows = [...document.querySelectorAll('[data-novel-cfg-row]')].map((row) => {
    const input = row.querySelector('[aria-describedby]')
    const meaning = document.getElementById(input.getAttribute('aria-describedby').split(' ')[0])
    const presets = row.querySelector('[role="group"]')
    return {
      name: row.getAttribute('data-novel-cfg-row'),
      row: rect(row),
      input: rect(input),
      label: rect(input.labels[0]),
      field: rect(row.querySelector('[data-novel-cfg-field]')),
      unit: maybe(row.querySelector('[data-novel-cfg-unit]')),
      read: maybe(row.querySelector('[data-novel-cfg-read]')),
      presets: maybe(presets),
      segs: presets === null ? [] : [...presets.querySelectorAll('button')].map(rect),
      meaning: maybe(meaning),
      meaningShown: meaning !== null && meaning.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && meaning.getBoundingClientRect().height > 0,
      rowScroll: row.scrollWidth, rowClient: row.clientWidth,
    }
  })
  return JSON.stringify({
    rows,
    nav: rect(document.querySelector('nav')),
    navItems: [...document.querySelectorAll('[data-novel-cfg-nav]')].map((el) => ({
      rect: rect(el), current: el.getAttribute('aria-current'), text: el.textContent,
      key: el.getAttribute('data-novel-cfg-nav'),
    })),
    main: rect(document.querySelector('[data-novel-cfg-main]')),
    head: rect(document.querySelector('header')),
    savebar: rect(document.querySelector('[data-novel-cfg-savebar]')),
    card: rect(document.querySelector('[data-novel-cfg-card]')),
    manager: document.querySelector('[data-testid="engine-manager"]') !== null,
  })
})()`

interface MeasureOptions {
  section?: CopyKey
  /** 引擎管理页：传一个占位节点，证明「切到这一页才挂载」（这一层不取数）。 */
  manager?: boolean
}

function markupOf(options: MeasureOptions): string {
  return renderToStaticMarkup(
    <NovelConfigPageView
      t={zhTranslate}
      writable
      fields={fields}
      dirty={false}
      invalid={false}
      saving={false}
      failure={null}
      {...(options.section === undefined ? {} : { initialSection: options.section })}
      {...(options.manager === true ? { engineManager: <div data-testid="engine-manager" /> } : {})}
      {...actions}
    />,
  )
}

describe.skipIf(!ENABLED)('浏览器几何：设置页「运行参数」的导航、字段行与保存条', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  // 四道浏览器门并行时，冷启动的 Chromium 收尾可超过缺省 10s 钩子时限：只延这一颗，判据不动
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  /** 在给定容器宽度下量一次：配置页的退档按 组件自身宽度判定，所以限宽即限档。 */
  async function measure(px: number, options: MeasureOptions = {}): Promise<Read> {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
        `<div style="width:${px}px;margin:0 auto">${markupOf(options)}</div></body></html>`,
    )
    const out = JSON.parse(await page.evaluate(probe)) as Read
    await page.context().close()
    return out
  }

  const row = (r: Read, name: string): RowRead =>
    must(
      r.rows.find((x) => x.name === name),
      `行「${name}」`,
    )

  /**
   * 保存条吸底的位置：滚动区可能把页面底部留白做成滚动容器的 `padding-bottom`（这里用 48px 模拟），
   * 卡片在里面滚。这一格量「吸住时条贴着谁」：滚动区内容盒底边（Chromium 系引擎按内容盒算，
   * 条下还会露出列表尾部）还是可视底边（`watchSavebarPin` 补掉内边距之后）。
   *
   * `watchSavebarPin` 的装配由组件自己的 effect 做；这里静态渲染拿不到 effect，于是把这个函数
   * 原样注入页面，量的仍是发布用的那一份判据与样式。先滚到「卡片底边还在视口下方 100px」的
   * 吸住现场量一次原始缝；退到未吸住的位置装配监听，再滚回来量实际补偿。
   */
  async function measurePinnedSavebar(): Promise<{ before: number; after: number }> {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"></head><style>' +
        'html, body { height: 100%; margin: 0 }' +
        // 带底部内边距的滚动区形状：整页滚动，底部 48px 内边距
        '.host-scroll { height: 100%; overflow-y: auto; box-sizing: border-box; padding: 0 48px 48px }' +
        '.before { height: 900px } .after { height: 600px }' +
        `</style></head><body><div class="host-scroll"><div class="before"></div>${markupOf({})}` +
        '<div class="after"></div></div></body></html>',
    )
    await page.evaluate(`(() => { const host = document.querySelector('.host-scroll')
      const card = document.querySelector('[data-novel-cfg-card]')
      host.scrollTop = card.getBoundingClientRect().bottom + host.scrollTop - host.getBoundingClientRect().bottom - 100 })()`)
    const read = `(() => { const host = document.querySelector('.host-scroll')
      const bar = document.querySelector('[data-novel-cfg-savebar]')
      return { gap: host.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom } })()`
    const before = await page.evaluate<{ gap: number }>(read)
    const pinnedTop = await page.locator('.host-scroll').evaluate((host) => {
      const top = host.scrollTop
      host.scrollTop += 220
      return top
    })
    await page.evaluate(`(() => {
      const savebarInset = (${savebarInset.toString()})
      const watch = (${watchSavebarPin.toString()})
      watch(document.querySelector('[data-novel-cfg-savebar]'), document.querySelector('[data-novel-cfg-card]'))
    })()`)
    const resting = await page.evaluate<{ gap: number }>(read)
    expect(resting.gap, '保存条随卡片滚到可视区内时不应固钉在底边').toBeGreaterThan(100)
    await page.locator('.host-scroll').evaluate((host, top) => {
      host.scrollTop = top
    }, pinnedTop)
    await expect.poll(async () => Math.abs((await page.evaluate<{ gap: number }>(read)).gap)).toBeLessThanOrEqual(0.5)
    const after = await page.evaluate<{ gap: number }>(read)
    await page.context().close()
    return { before: before.gap, after: after.gap }
  }

  it('保存条吸住时贴住可视底边：宿主页的底部内边距不留在条下', async () => {
    const r = await measurePinnedSavebar()
    expect(r.before, '现场应先是「吸住、但条离底边还差一条内边距」').toBeCloseTo(48, 1)
    expect(Math.abs(r.after), '补掉内边距后条应贴住可视底边').toBeLessThanOrEqual(0.5)
  })

  it('宽档：左导航右内容，一屏只放当前页，说明常显且框内后缀不越界', async () => {
    const r = await measure(1000)
    expect(r.navItems.length, '导航列出全部页（六个分区 + 两个子页）').toBe(8)
    expect(
      r.navItems.filter((item) => item.current === 'true'),
      '当前页恰有一个',
    ).toHaveLength(1)
    // 导航在左、内容在右，两栏不叠
    expect(r.nav.right, '导航压到内容上').toBeLessThanOrEqual(r.main.left + 0.5)
    // 右侧只放当前页（缺省第一个分区）的行
    expect(r.rows.length, '一屏只放当前页').toBe(
      must(PAGE_ROWS.find(([key]) => key === 'config.group.search')?.[1], '搜索页的行数'),
    )

    for (const x of r.rows) {
      expect
        .soft(x.rowScroll, `${x.name} 这一行横向溢出 ${x.rowScroll - x.rowClient}px`)
        .toBeLessThanOrEqual(x.rowClient)
      // 两条轴：标签列在左、控件列在右，不叠
      expect.soft(x.label.right, `${x.name} 的标签列压到控件列上`).toBeLessThanOrEqual(x.field.left + 0.5)
      // 说明常显（这一格管什么，不点也看得见）
      expect.soft(x.meaningShown, `${x.name} 的说明没有常显`).toBe(true)
      expect.soft(x.meaning?.top ?? 0, `${x.name} 的说明不在标签下方`).toBeGreaterThanOrEqual(x.label.top - 0.5)
      // 值、单位、回读全在同一条框内：不越出框右缘，也不压住户（input 的右缘之前）
      for (const [what, part] of [
        ['单位', x.unit],
        ['回读', x.read],
      ] as const) {
        if (part === null) continue
        expect.soft(part.right, `${x.name} 的${what}跑出了框外`).toBeLessThanOrEqual(x.field.right + 0.5)
        expect.soft(part.left, `${x.name} 的${what}压在输入区里`).toBeGreaterThanOrEqual(x.input.right - 0.5)
        expect.soft(part.top, `${x.name} 的${what}不在框的垂直范围内`).toBeGreaterThanOrEqual(x.field.top - 0.5)
        expect.soft(part.bottom, `${x.name} 的${what}不在框的垂直范围内`).toBeLessThanOrEqual(x.field.bottom + 0.5)
      }
    }

    // 卡片的上下两条常驻件：页头在卡片之上，保存条在内容之下、且横跨两列贴卡片底边
    expect(r.head.bottom, '页头不在卡片之上').toBeLessThanOrEqual(r.card.top + 0.5)
    expect(r.savebar.top, '保存条不在内容之下').toBeGreaterThanOrEqual(r.main.bottom - 0.5)
    for (const part of [r.savebar]) {
      expect.soft(part.left, '保存条越出卡片左缘').toBeGreaterThanOrEqual(r.card.left - 0.5)
      expect.soft(part.right, '保存条越出卡片右缘').toBeLessThanOrEqual(r.card.right + 0.5)
    }
  })

  it('每一页各放各的行：切页只换内容，不改导航', async () => {
    for (const [section, count] of PAGE_ROWS) {
      const r = await measure(1000, { section })
      expect(r.rows.length, `${section} 的行数`).toBe(count)
      expect(r.navItems.length, '导航不随页变').toBe(8)
      expect(
        r.navItems.filter((item) => item.current === 'true'),
        `${section} 的当前项`,
      ).toHaveLength(1)
    }
  })

  it('子页在导航上缩进一档：章节导演与引擎管理挂在听书下面', async () => {
    const r = await measure(1000)
    const parent = must(
      r.navItems.find((item) => item.key === 'config.group.tts'),
      '听书导航项',
    )
    const children = r.navItems.filter((item) => ['config.group.ttsDirector', 'config.engines'].includes(item.key))
    expect(children.length, '两个子页').toBe(2)
    for (const child of children) {
      expect.soft(child.rect.left, '子页没有比父项缩进').toBeGreaterThanOrEqual(parent.rect.left)
      expect.soft(child.rect.top, '子页不在父项下方').toBeGreaterThan(parent.rect.top)
    }
    // 管理区页没有字段：导航右侧不报数
    const manager = must(
      r.navItems.find((item) => item.text.includes('朗读引擎与订阅')),
      '引擎管理导航项',
    )
    expect(manager.text.replace('朗读引擎与订阅', '').trim(), '管理区页不报字段数').toBe('')
  })

  it('引擎管理是一页：切过去才挂载，不进这一页就一个节点都不挂', async () => {
    const away = await measure(1000, { section: 'config.group.tts', manager: true })
    expect(away.manager, '不在引擎页却挂载了管理区').toBe(false)
    expect(away.rows.length, '听书页只放五个标量').toBe(5)

    const there = await measure(1000, { section: 'config.engines', manager: true })
    expect(there.manager, '切到引擎页仍不挂载管理区').toBe(true)
    expect(there.rows.length, '管理区页没有字段行').toBe(0)
  })

  it('数字和权限选择保持紧凑，长地址留足空间，中宽面板不挤压说明', async () => {
    const search = await measure(1440)
    const access = row(await measure(1440, { section: 'config.group.agent' }), 'agentRead')
    const proxy = row(await measure(1440, { section: 'config.group.network' }), 'proxyUrl')
    for (const x of [...search.rows, access]) {
      expect(x.field.width, x.name).toBeLessThan(x.rowClient / 3)
      expect(x.field.width, x.name).toBeLessThan(proxy.field.width)
    }
    const medium = await measure(800, { section: 'config.group.storage' })
    for (const x of medium.rows) {
      expect(x.meaning?.width, x.name).toBeGreaterThanOrEqual(x.rowClient * 0.45)
      expect(x.rowScroll, x.name).toBeLessThanOrEqual(x.rowClient)
      expect(new Set(x.segs.map((seg) => seg.top)).size).toBe(1)
    }
  })

  it('预设档铺成一行分段：与框同列、在框下方，且不越出控件列', async () => {
    const r = await measure(1000, { section: 'config.group.storage' })
    const cache = row(r, 'cacheMaxBytes')
    expect(cache.presets, '字节位没有预设分段').not.toBeNull()
    expect(cache.segs.length, '磁盘缓存上限四档').toBe(4)
    for (const seg of cache.segs) {
      expect.soft(seg.right, '预设档越出控件列右缘').toBeLessThanOrEqual(cache.field.right + 0.5)
      expect.soft(seg.left, '预设档越出控件列左缘').toBeGreaterThanOrEqual(cache.field.left - 0.5)
      expect.soft(seg.top, '预设档压在输入框上').toBeGreaterThanOrEqual(cache.field.bottom - 0.5)
    }
    // 没有预设的位不占这一行
    expect(row(r, 'localImportMaxBytes').presets, '本地导入上限有预设').not.toBeNull()
    expect(r.rows.every((x) => x.presets === null || x.segs.length > 0)).toBe(true)
  })

  it('窄档：导航折到内容上方，行内标签在上、控件在下，且谁都不溢出', async () => {
    const r = await measure(420)
    expect(r.nav.bottom, '窄档导航没折到内容上方').toBeLessThanOrEqual(r.main.top + 0.5)
    for (const x of r.rows) {
      expect.soft(x.label.bottom, `${x.name} 在窄档没有折到控件上面`).toBeLessThanOrEqual(x.field.top + 0.5)
      expect.soft(x.rowScroll, `${x.name} 在窄档溢出 ${x.rowScroll - x.rowClient}px`).toBeLessThanOrEqual(x.rowClient)
      expect.soft(x.input.width, `${x.name} 在窄档被压扁`).toBeGreaterThanOrEqual(120)
      if (x.unit !== null) {
        expect(x.unit.right, `${x.name} 的单位后缀在窄档跑出框外`).toBeLessThanOrEqual(x.field.right + 0.5)
      }
    }
  })

  it('章节导演自成一页，开关和文字都可见且不重叠', async () => {
    const open = await measure(1000, { section: 'config.group.ttsDirector' })
    expect(open.rows).toHaveLength(5)
    const toggle = row(open, 'ttsDirectorEnabled')
    expect(toggle.input.width).toBeGreaterThanOrEqual(24)
    expect(toggle.input.height).toBeGreaterThanOrEqual(24)
    expect(toggle.label.right).toBeLessThanOrEqual(toggle.input.left)
    expect(toggle.rowScroll).toBeLessThanOrEqual(toggle.rowClient)
  })

  it('分区标题、字段名称和说明均可见且不相互遮挡', async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    try {
      await page.setContent(markupOf({ section: 'config.group.storage' }))
      const heading = page.getByRole('heading', { name: /存储上限/ })
      const title = must(await heading.boundingBox(), '存储上限分区标题')
      const r = row(JSON.parse(await page.evaluate(probe)) as Read, 'cacheMaxBytes')
      const meaning = must(r.meaning, '说明')
      expect(title.y + title.height).toBeLessThanOrEqual(r.label.top + 0.5)
      expect(r.label.bottom).toBeLessThanOrEqual(meaning.top + 0.5)
      expect(meaning.height).toBeGreaterThan(0)
    } finally {
      await page.close()
    }
  })

  it('数据目录帮助静息时隐藏，展开后指针可直接移入气泡', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"></head><body>' +
        markupOf({ section: 'config.group.storage' }) +
        '</body></html>',
    )
    const help = page.getByRole('button', { name: '数据目录说明' })
    const wrap = page.locator('[data-novel-cfg-help]')
    const tip = page.locator('[role="tooltip"]')
    const hittable = () =>
      tip.evaluate((node) => {
        const box = node.getBoundingClientRect()
        return (
          node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
        )
      })
    expect(await help.getAttribute('aria-expanded')).toBe('false')
    expect(await hittable()).toBe(false)
    // 静态页面只量展开和收起两态，React 状态切换另有交互测试。
    await wrap.evaluate((node) => node.setAttribute('data-open', 'true'))
    await expect.poll(hittable).toBe(true)
    const bridge = await page.evaluate(() => {
      const button = document.querySelector('[aria-label="数据目录说明"]')
      const tooltip = document.querySelector('[role="tooltip"]')
      if (!(button instanceof HTMLElement) || !(tooltip instanceof HTMLElement)) return null
      const b = button.getBoundingClientRect()
      const t = tooltip.getBoundingClientRect()
      return {
        gap: t.top - b.bottom,
        hit: document.elementFromPoint(t.left + 10, (b.bottom + t.top) / 2) === tooltip,
      }
    })
    expect(bridge?.gap, '按钮与气泡之间应留有视觉间隙').toBeGreaterThan(0)
    expect(bridge?.hit, '间隙应落在气泡的透明桥接命中区内（指针可直接移入气泡）').toBe(true)
    await tip.hover()
    expect(await hittable(), '指针移入气泡后应保持展开').toBe(true)
    await wrap.evaluate((node) => {
      node.removeAttribute('data-open')
    })
    await expect.poll(hittable).toBe(false)
    await page.context().close()
  })

  it('勾选后滑块向右移动，控件中心始终可以点击', async () => {
    async function switchGeometry(enabled: boolean) {
      const markup = renderToStaticMarkup(
        <NovelConfigPageView
          t={zhTranslate}
          writable
          fields={{
            ...fields,
            ttsDirectorEnabled: { ...fields.ttsDirectorEnabled, text: enabled ? 'true' : 'false' },
          }}
          dirty={false}
          invalid={false}
          saving={false}
          failure={null}
          initialSection={'config.group.ttsDirector'}
          {...actions}
        />,
      )
      const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage()
      await page.setContent(
        '<!doctype html><html><head><meta charset="utf-8"></head><body>' + markup + '</body></html>',
      )
      try {
        const toggle = page.getByRole('switch')
        expect(await toggle.isChecked()).toBe(enabled)
        const thumb = must(await page.locator('[data-novel-switch-thumb]').boundingBox(), '开关滑块')
        const box = must(await toggle.boundingBox(), '开关点击区域')
        expect(thumb.width).toBeGreaterThan(0)
        expect(thumb.x).toBeGreaterThanOrEqual(box.x)
        expect(thumb.x + thumb.width).toBeLessThanOrEqual(box.x + box.width)
        await toggle.click({ trial: true })
        return thumb.x - box.x
      } finally {
        await page.context().close()
      }
    }
    const off = await switchGeometry(false)
    expect(await switchGeometry(true)).toBeGreaterThan(off)
  })

  it('主面板满高双栏工作台：短分区底边保存条仍锚定底部，且超宽屏右栏正文限宽 ≤860px', async () => {
    const markup = renderToStaticMarkup(
      <div data-novel data-novel-root data-novel-scope className="novel-root" style={{ height: '900px' }}>
        <div data-novel-main className="novel-main">
          <div className="novel-view" data-novel-view="settings">
            <NovelConfigPageView
              t={zhTranslate}
              writable
              fields={fields}
              dirty={false}
              invalid={false}
              saving={false}
              failure={null}
              initialSection={'config.group.network'}
              {...actions}
            />
          </div>
        </div>
      </div>,
    )
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
    await page.setContent(
      '<!doctype html><html><head><meta charset="utf-8"><style>html,body{height:100%;margin:0}</style></head>' +
        `<body>${markup}</body></html>`,
    )
    const layout = await page.evaluate(() => {
      const rect = (el: Element | null) => {
        if (el === null) return null
        const b = el.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
      }
      const root = rect(document.querySelector('[data-novel-root]'))
      const card = rect(document.querySelector('[data-novel-cfg-card]'))
      const savebar = rect(document.querySelector('[data-novel-cfg-savebar]'))
      const group = rect(document.querySelector('[data-novel-cfg-group]'))
      const nav = rect(document.querySelector('nav'))
      const main = rect(document.querySelector('[data-novel-cfg-main]'))
      return { root, card, savebar, group, nav, main }
    })
    await page.context().close()

    const root = must(layout.root, 'root')
    const card = must(layout.card, 'card')
    const savebar = must(layout.savebar, 'savebar')
    const group = must(layout.group, 'group')
    const nav = must(layout.nav, 'nav')
    const main = must(layout.main, 'main')

    // 即使只有 1 项「网络」配置，卡片仍撑满主面板剩余高度，保存条贴在视口底部而非悬在半空
    expect(card.height, '卡片应撑满主面板高度').toBeGreaterThan(750)
    expect(savebar.bottom, '保存条应锚定在卡片底边附近').toBeGreaterThan(root.bottom - 32)
    expect(Math.abs(savebar.bottom - card.bottom), '保存条与卡片底边对齐').toBeLessThanOrEqual(2)
    expect(Math.abs(nav.height - main.height), '左右两栏等高撑满').toBeLessThanOrEqual(2)
    expect(group.width, '超宽屏下右栏正文应限宽 ≤860px，避免标签与控件之间拉出大空沟').toBeLessThanOrEqual(860.5)
  })

  it('深浅主题下当前分区、字段回读和选项文字都有足够对比度', async () => {
    async function themeProbe(mode: 'light' | 'dark') {
      const vars =
        mode === 'light'
          ? `
          --dsw-alias-bg-base: #ffffff;
          --dsw-alias-bg-layer-1: #ffffff;
          --dsw-alias-bg-layer-2: #f7f8fa;
          --dsw-alias-bg-layer-3: #eef0f4;
          --dsw-specific-sidebar-fill: #f0f2f5;
          --dsw-alias-label-primary: #111827;
          --dsw-alias-brand-primary: #111827;
          --dsw-alias-label-primary-bluish: #111827;
          --dsw-alias-state-business-primary: #2f6feb;
          --dsw-alias-state-business-tertiary: rgba(47, 111, 235, 0.12);
        `
          : `
          --dsw-alias-bg-base: #18181b;
          --dsw-alias-bg-layer-1: #18181b;
          --dsw-alias-bg-layer-2: #222226;
          --dsw-alias-bg-layer-3: #2b2b30;
          --dsw-specific-sidebar-fill: #1c1c20;
          --dsw-alias-label-primary: #f9fafb;
          --dsw-alias-brand-primary: #f9fafb;
          --dsw-alias-label-primary-bluish: #f9fafb;
          --dsw-alias-state-business-primary: #7aaaff;
          --dsw-alias-state-business-tertiary: rgba(122, 170, 255, 0.16);
        `
      const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage()
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>body{${vars}background:var(--dsw-alias-bg-base)}</style></head><body>` +
          markupOf({ section: 'config.group.ttsDirector' }) +
          markupOf({ section: 'config.group.storage' }) +
          '</body></html>',
      )
      try {
        const active = page.locator('[data-novel-cfg-nav][aria-current="true"]').first()
        const hint = page.locator('[data-novel-cfg-read]').first()
        const option = page.getByRole('option', { includeHidden: true }).first()
        for (const label of [active, hint, option]) {
          expect(await contrastRatio(label), mode).toBeGreaterThanOrEqual(4.5)
        }
      } finally {
        await page.context().close()
      }
    }
    await themeProbe('light')
    await themeProbe('dark')
  })
})
