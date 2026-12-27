// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, inject as clientInject, name as clientName } from '../../packages/client/src/index.js'
import { fakeCtx, fakeHost } from './fake-host.js'

/**
 * 客户端注册面：小说 = **全局面板**，不是对话区 tab。
 * 座位形状以本仓的镜像声明为准（平台模块表住 `tsdown.config.ts`，宿主契约的窄镜像住
 * `packages/client/src/index.tsx`）：`sidebar.panellist` 每条 entry 是侧栏一行（注册 `{ id, order?, label? }`，
 * 占用者只收 owner props `{ size, active }`）；`main` 是同 id 选中后按 `{ key }` 渲染的占用者。
 * 选中的 id 在 main 侧必须有对应条目，缺一条整块面板就开不出来 ⇒ 两个座位必须同批注册
 * （apply 内同步完成）。
 * 本文件钉注册面本身（seam = `apply(ctx)` + 假体，假体住址 `fake-host.ts`）：inject 集合、座位名、
 * id/key 一致性、owner props、main 占用者渲染 NovelView、不注册 `conversation.view`。
 */

afterEach(cleanup)

describe('客户端注册面：小说 = 全局面板（main keyed + sidebar.panellist list）', () => {
  it('客户端 inject 只声明本仓真用到的依赖（slots 与 layout）', () => {
    expect(clientInject).toEqual(['slots', 'layout'])
  })

  it('客户端 fiber 名带包名（槽位诊断的 registrant 认得出这份注册）', () => {
    expect(clientName).toBe('@xrn1997/dsh-novel/client')
  })

  it('apply 注入 sidebar.panellist 与 main 两个座位（同 id/key「@xrn1997/dsh-novel.panel」）；不注册 conversation.view', () => {
    const s = fakeHost()
    apply(fakeCtx(s) as never)
    expect(s.injected).toContain('sidebar.panellist')
    expect(s.injected).toContain('main')
    expect(s.injected).toContain('shell.overlay') // 常驻状态层不变
    expect(s.injected).not.toContain('conversation.view')

    const icon = s.registrations.find((r) => r.name === 'sidebar.panellist')
    expect(icon, 'sidebar.panellist 未注册').toBeDefined()
    expect(icon?.options.id).toBe('@xrn1997/dsh-novel.panel')
    const label = icon?.options.label
    expect(typeof label).toBe('function')
    expect((label as () => string)()).toBe('小说')

    const panel = s.registrations.find((r) => r.name === 'main')
    expect(panel, 'main 未注册').toBeDefined()
    expect(panel?.options.key).toBe('@xrn1997/dsh-novel.panel') // 与 panellist id 同一个词
    // main 的 inject 缝：宿主槽位按它取 t，缺了这个函数面板就没有字典（回退中文只算兜底）
    expect(typeof panel?.options.inject).toBe('function')
    const panelSeams = (panel?.options.inject as () => { t: (key: string) => string })()
    expect(panelSeams.t('nav.panel')).toBe('小说')

    const overlay = s.registrations.find(
      (r) => r.name === 'shell.overlay' && r.options.id === '@xrn1997/dsh-novel.status',
    )
    expect(overlay, 'shell.overlay 未注册').toBeDefined()
    // 常驻状态层同样两条缝：行标签是读字典的函数，inject 交回同一个 t
    const overlayLabel = overlay?.options.label
    expect(typeof overlayLabel).toBe('function')
    expect((overlayLabel as () => string)()).toBe('小说任务状态')
    const overlaySeams = (overlay?.options.inject as () => { t: (key: string) => string })()
    expect(overlaySeams.t('nav.overlay')).toBe('小说任务状态')
    // 每个注册都在 ctx.effect 内（随插件卸载可退订），且带可读标签
    expect(s.effects.filter((l) => l.includes('dsh-novel')).length).toBeGreaterThanOrEqual(3)
  })

  it('panellist 占用者 = 图标组件：吃得下宿主行的 owner props { size, active }', () => {
    const s = fakeHost()
    apply(fakeCtx(s) as never)
    const icon = s.registrations.find((r) => r.name === 'sidebar.panellist')?.component as never
    const { container: c1 } = render(createElement(icon, { size: 16, active: false }))
    const svg = c1.querySelector('svg')
    expect(svg, '图标组件未渲染 svg').not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('16')
    expect(svg?.getAttribute('aria-hidden')).toBe('true') // 无障碍名归宿主行的 label
    const { container: c2 } = render(createElement(icon, { size: 18, active: true }))
    expect(c2.querySelector('svg')?.getAttribute('width')).toBe('18')
  })

  it('面板图标 = android-ebook 启动器前景字形（用户指定资产）：pathData 原样、viewBox 按字形本体裁、fill 随宿主前景色', () => {
    // 资产来源：xrn1997/android-ebook @ master
    // `module_app/src/main/res/drawable-v24/ic_launcher_foreground.xml`（viewport
    // 2178.7234 + group translate 577.3617）——本仓按字形本体裁 viewBox（group 坐标系
    // 0..1025，字形 bbox 约 39..986 × 20..979）。图形的口径：pathData 逐字保留（不重描、不简化），
    // fill 用 currentColor 随宿主行前景色；背景层（原资产那面是纯白方块的 ic_launcher_background）刻意不搬：
    // 侧栏行自带底色，白方块在暗色主题下是块白斑。此钉防「图标被随手换回通用书本 stroke」。
    const s = fakeHost()
    apply(fakeCtx(s) as never)
    const icon = s.registrations.find((r) => r.name === 'sidebar.panellist')?.component as never
    const { container } = render(createElement(icon, { size: 16, active: false }))
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 1025 1025')
    const path = container.querySelector('path')
    expect(path?.getAttribute('d')?.startsWith('M410.74,19.6')).toBe(true) // 前景 pathData 原样
    expect(path?.getAttribute('d')?.includes('M749.71,264.67')).toBe(true)
    expect(path?.getAttribute('fill')).toBe('currentColor')
  })

  it('main 占用者 = 小说视图本体：渲染 NovelView（根、tab 导航、样式层都在）', () => {
    const s = fakeHost()
    apply(fakeCtx(s) as never)
    const panel = s.registrations.find((r) => r.name === 'main')?.component as never
    render(createElement(panel))
    expect(document.querySelector('[data-novel-root]')).not.toBeNull()
    expect(document.querySelector('[data-novel-style]')).not.toBeNull()
    expect(screen.getByRole('group', { name: '小说视图导航' })).toBeTruthy()
  })
})
