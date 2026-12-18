// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// 每条用例都要挂载整页配置页（含引擎清单），单次 3 秒上下是常态；全量并行跑时会挤过默认的
// 5 秒上限，于是整份文件统一放宽，免得随机红。
/** jsdom 排版下该页最重的交互实测 ~16s（回车跳转那条），超时留一倍余量——不是掩盖变慢。 */
const SLOW_PAGE = 30_000
import { apply } from '../../../packages/client/src/index.js'
import { enTranslate } from '../../../packages/client/src/copy/index.js'
import { navigate } from '../../../packages/client/src/app/store.js'
import {
  resetSettingsSurfaceForTests,
  setSettingsSurface,
  SETTINGS_SURFACE_WAIT_MS,
} from '../../../packages/client/src/app/settings-surface.js'
import { resetTtsPlayerForTests, ttsPlayer } from '../../../packages/client/src/tts/player.js'
import { resetTransient, transientEntries } from '../../../packages/client/src/app/transient.js'
import { BROWSER_TTS_ENGINE_ID, TTS_DEFAULTS } from '@dsh-novel/shared/wire.js'
import type { Registration } from '../fake-host.js'
import { fakeCtx, fakeHost, fakeRemoteSettings, fiberCleanupOf, type FakeRemoteSettings } from '../fake-host.js'
import { must } from '../../support/fixture.js'

/**
 * 面板设置页接入面：小说面板「设置」tab 里的「运行参数」表单。
 *
 * 钉两件事：
 *
 * **接线**——设置面经 `settings-surface` 可选交接；没有 `remote.settings` 时 tab 仍常驻、页内报不可用；
 * 有设置面时保存 = 一次 `mutate(条目 id, ops, revision)`，恢复默认 = `unset`（撤用户层覆盖）。
 * 页面自己持有草稿与脏标记，写协议仍归宿主。
 *
 * **呈现**——行组件是本仓自绘的（每一行要带单位与人话换算），所以单位、人话回读、预设档、分区与
 * 「已覆盖」这几条都无人背书，必须在这里钉住：裸字节数（`209715200`）人眼读不出来，回读与预设档
 * 就是为了让它一眼读得出来。
 */

afterEach(() => {
  cleanup()
  resetTransient()
  resetSettingsSurfaceForTests()
  navigate({ name: 'shelf' })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** 模型目录读面的假响应：章节导演子页一打开就会 GET 一次（与引擎清单同一条网络读面口径）。 */
function stubModelCatalog(input?: {
  available?: boolean
  providers?: { id: string; name?: string; models: { id: string; name?: string }[] }[]
  failedProviders?: number
}): void {
  const value = {
    available: input?.available ?? true,
    providers: input?.providers ?? [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
        ],
      },
      { id: 'local', name: 'Local', models: [{ id: 'qwen4-35b-a3b', name: 'Qwen4 35B' }] },
    ],
    failedProviders: input?.failedProviders ?? 0,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, value }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  )
}

/** 取某字段的人话回读 / 单位后缀：按字段名锚，不按文本锚——预设档 chip 与回读会写同一串字。 */
function readback(container: HTMLElement, name: string) {
  return container.querySelector(`[data-novel-cfg-read="${name}"]`)?.textContent ?? null
}
function unit(container: HTMLElement, name: string) {
  return container.querySelector(`[data-novel-cfg-unit="${name}"]`)?.textContent ?? null
}
/** 「已覆盖」现在是标签旁的空心点（不占标签宽度），按字段名锚。 */
function overridden(container: HTMLElement, name: string): boolean {
  return container.querySelector(`[data-novel-cfg-overridden="${name}"]`) !== null
}
/** 预设铺成一行分段按钮：直接点那一档（值仍是原始数，档位是人话量纲）。 */
function pickPreset(view: { container: HTMLElement }, name: string, option: string): void {
  const row = must(view.container.querySelector<HTMLElement>(`[data-novel-cfg-row="${name}"]`), `字段行 ${name}`)
  fireEvent.click(within(row).getByRole('button', { name: option }))
}

/** 切到某个分区：导航项按分区文案键锚。一次只放当前分区，字段不在这一屏就不可见。 */
function gotoSection(container: HTMLElement, key: string): void {
  fireEvent.click(must(container.querySelector<HTMLElement>(`[data-novel-cfg-nav="${key}"]`), `导航项 ${key}`))
}

/** 筛选框：搜索是跨分区的临时视图，这一格是它的入口。 */
function filterBox(container: HTMLElement): HTMLInputElement {
  return must(container.querySelector<HTMLInputElement>('.novel-cfg-searchinput'), '筛选框')
}

function registration(h: ReturnType<typeof fakeHost>): Registration {
  return must(
    h.registrations.find((r) => r.name === 'main'),
    'main 面板注册',
  )
}

/** 按面板槽位的方式挂设置页：`inject` 的返回值就是组件 props；路由先切到设置 tab。 */
function renderSettingsPanel(h: ReturnType<typeof fakeHost>, t?: typeof enTranslate) {
  const reg = registration(h)
  const props = (reg.options.inject as () => Record<string, unknown>)()
  navigate({ name: 'settings' })
  return render(createElement(reg.component as never, t === undefined ? props : { ...props, t }))
}

async function mountConfigPage(settings: FakeRemoteSettings = fakeRemoteSettings(), t?: typeof enTranslate) {
  const h = fakeHost({ remoteSettings: settings })
  apply(fakeCtx(h) as never)
  const reg = registration(h)
  const view = renderSettingsPanel(h, t)
  // 先等 describe 落地：加载态与三种终态（就绪 / 条目不可用 / 读失败）共用同一段初始渲染。
  await waitFor(() => expect(screen.queryByText('加载中…')).toBeNull())
  return { h, reg, view, settings }
}

describe('面板设置页', { timeout: SLOW_PAGE }, () => {
  it('无 remote.settings：设置 tab 照常注册，首帧先显示等待就绪、超期才报设置服务不可用', () => {
    vi.useFakeTimers()
    resetSettingsSurfaceForTests()
    const h = fakeHost()
    apply(fakeCtx(h) as never)
    expect(h.registrations.some((r) => r.name === 'plugins.bundle.config')).toBe(false)
    expect(h.registrations.some((r) => r.name === 'main')).toBe(true)
    expect(h.registrations.some((r) => r.name === 'sidebar.panellist')).toBe(true)
    renderSettingsPanel(h)
    expect(screen.getByText('正在等待宿主设置服务就绪…')).toBeTruthy()
    expect(screen.queryByText(/宿主没有提供设置服务.*cordis\.patch\.yml/)).toBeNull()

    act(() => {
      vi.advanceTimersByTime(SETTINGS_SURFACE_WAIT_MS)
    })
    expect(screen.getByText(/宿主没有提供设置服务.*cordis\.patch\.yml/)).toBeTruthy()
  })

  it('晚到 remote.settings：等待期内到达直接切到表单，首帧与过渡期都不闪「不可用」', async () => {
    vi.useFakeTimers()
    resetSettingsSurfaceForTests()
    const h = fakeHost()
    apply(fakeCtx(h) as never)
    renderSettingsPanel(h)
    expect(screen.getByText('正在等待宿主设置服务就绪…')).toBeTruthy()
    expect(screen.queryByText(/宿主没有提供设置服务/)).toBeNull()

    const settings = fakeRemoteSettings({ value: { searchParallel: 5 } })
    act(() => {
      setSettingsSurface({ remote: settings, refresh: () => undefined })
    })
    expect(screen.queryByText('正在等待宿主设置服务就绪…')).toBeNull()
    expect(screen.queryByText(/宿主没有提供设置服务/)).toBeNull()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByLabelText('搜索并发源数')).toBeTruthy()
  })

  it('有设置面：挂进小说面板的「设置」tab；各字段各归其页、单位在框内不单独占行', async () => {
    const { reg, view } = await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 5, proxyUrl: '' } }))
    expect(reg.options.key).toBe('@xrn1997/dsh-novel.panel')
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('aria-pressed')).toBe('true')
    // 一次只放当前页：逐页切过去点名字段，别的页的行不在这屏里。
    const pages: Record<string, string[]> = {
      'config.group.search': ['单源搜索超时', '搜索并发源数'],
      'config.group.reading': ['JS 沙箱预算', '导出章间节流'],
      'config.group.storage': ['磁盘缓存上限', '本地文件导入上限'],
      'config.group.network': ['出站代理'],
      'config.group.agent': [
        'AI 工具暴露',
        '搜索小说',
        '读取在线目录',
        '读取在线正文',
        '读取本地书',
        '查看书架',
        '加入书架与保存进度',
        '移出书架',
        '查看书源',
        '验证书源',
        '启停书源',
        '更改 AI 搜索标记',
        '删除书源',
        '导入书源',
      ],
      'config.group.tts': ['默认朗读引擎', '默认语速', '默认音量', '朗读音频缓存上限', '朗读预取段数'],
      'config.group.ttsDirector': ['启用章节导演', '模型服务商', '模型', '单次超时', '单批片段上限'],
    }
    for (const [key, labels] of Object.entries(pages)) {
      gotoSection(view.container, key)
      for (const label of labels) expect(screen.getByLabelText(label), `${key} / ${label}`).toBeTruthy()
      expect(rowNames(view.container), `${key} 这一屏的行数`).toHaveLength(labels.length)
    }
    // 单位落在框内（框外单位会多占一格宽）
    gotoSection(view.container, 'config.group.search')
    expect(unit(view.container, 'searchTimeoutMs')).toBe('毫秒')
    expect(unit(view.container, 'searchParallel')).toBe('个源')
    gotoSection(view.container, 'config.group.reading')
    expect(unit(view.container, 'jsTimeoutMs')).toBe('毫秒')
    expect(unit(view.container, 'exportDelayMs')).toBe('毫秒')
    gotoSection(view.container, 'config.group.storage')
    expect(unit(view.container, 'cacheMaxBytes')).toBe('字节')
    expect(unit(view.container, 'localImportMaxBytes')).toBe('字节')
    gotoSection(view.container, 'config.group.ttsDirector')
    expect(unit(view.container, 'ttsDirectorMaxFragments')).toBe('片')
  })

  it('读的是本插件的条目：describe 被调用，写入带同一个条目 id', async () => {
    const settings = fakeRemoteSettings({ value: { searchParallel: 5 } })
    await mountConfigPage(settings)
    // 两发：播放层的听书缺省快照（apply 时读一次）+ 页面自己的编目
    expect(settings.describeCalls).toBe(2)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ns).toBe('dsh-novel')
  })

  it('裸字节数 / 毫秒都配人话回读：209715200 → 200 MB，15000 → 15 秒，300 → 300 毫秒', async () => {
    const { view } = await mountConfigPage(
      fakeRemoteSettings({
        value: { cacheMaxBytes: 209715200, localImportMaxBytes: 73400320, searchTimeoutMs: 15000, exportDelayMs: 300 },
      }),
    )
    expect(readback(view.container, 'searchTimeoutMs')).toBe('15 秒')
    gotoSection(view.container, 'config.group.reading')
    expect(readback(view.container, 'exportDelayMs')).toBe('300 毫秒')
    gotoSection(view.container, 'config.group.storage')
    expect(readback(view.container, 'cacheMaxBytes')).toBe('200 MB')
    expect(readback(view.container, 'localImportMaxBytes')).toBe('70 MB')
  })

  it('移出书架只可禁止或逐次审批，单独保存这一项', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { agentShelfRemove: 'ask' } }))
    gotoSection(view.container, 'config.group.agent')
    const select = screen.getByLabelText<HTMLSelectElement>('移出书架')
    expect([...select.options].map((option) => option.value)).toEqual(['deny', 'ask'])
    fireEvent.change(select, { target: { value: 'deny' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['agentShelfRemove'], value: 'deny' }])
  })

  it('枚举位是下拉：三档、回显当前值、选完保存写 set', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { agentTools: 'always' } }))
    const agentNav = must(view.container.querySelector('[data-novel-cfg-nav="config.group.agent"]'), 'AI 工具导航项')
    expect(agentNav.querySelector('svg path'), 'AI 工具导航项应有专用图标而非默认圆点').not.toBeNull()
    expect(agentNav.querySelector('svg circle')).toBeNull()
    gotoSection(view.container, 'config.group.agent')
    const select = screen.getByLabelText<HTMLSelectElement>('AI 工具暴露')
    expect(select.tagName).toBe('SELECT')
    expect(select.value).toBe('always')
    expect([...select.options].map((option) => option.textContent)).toEqual([
      '常驻',
      '按需（加载 skill 后出现）',
      '关闭',
    ])
    fireEvent.change(select, { target: { value: 'off' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['agentTools'], value: 'off' }])
  })

  it('枚举位的宿主值不在候选里 / 还没设置：先把现状摆出来，不静默改成第一档', async () => {
    const unsetView = await mountConfigPage(fakeRemoteSettings({ value: { agentTools: '' } }))
    gotoSection(unsetView.view.container, 'config.group.agent')
    const unset = screen.getByLabelText<HTMLSelectElement>('AI 工具暴露')
    expect(unset.value).toBe('')
    const placeholder = must(unset.options[0], '未设置占位项')
    expect(placeholder.disabled, '占位项只用来显示现状，不可选').toBe(true)
    expect(placeholder.textContent).toBe('（未设置）')
    expect(unset.getAttribute('aria-invalid'), '没设置不是合法候选值：页面如实标红').toBe('true')
    cleanup()
    const unknownView = await mountConfigPage(fakeRemoteSettings({ value: { agentTools: 'legacy' } }))
    gotoSection(unknownView.view.container, 'config.group.agent')
    const unknown = screen.getByLabelText<HTMLSelectElement>('AI 工具暴露')
    expect(unknown.value).toBe('legacy')
    const current = must(unknown.options[0], '未知值占位项')
    expect(current.disabled, '未知值也不是候选，不许用户再选它').toBe(true)
    expect(current.textContent, '未知值原样显示，不伪装成「未设置」').toBe('legacy')
  })

  it('点预设档写入整字节数，省掉手敲九位', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { cacheMaxBytes: 209715200 } }))
    gotoSection(view.container, 'config.group.storage')
    pickPreset(view, 'cacheMaxBytes', '500 MB')
    expect(screen.getByLabelText<HTMLInputElement>('磁盘缓存上限').value).toBe('524288000')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['cacheMaxBytes'], value: 524288000 }])
    expect(settings.mutateCalls[0]?.revision).toBe(0)
  })

  it('启用章节导演但没选模型：保存被禁用并给出原因，一次 mutate 都不发', async () => {
    stubModelCatalog()
    const { view, settings } = await mountConfigPage(fakeRemoteSettings())
    gotoSection(view.container, 'config.group.ttsDirector')
    const row = must(
      view.container.querySelector<HTMLElement>('[data-novel-cfg-row="ttsDirectorEnabled"]'),
      '章节导演行',
    )
    const box = screen.getByLabelText<HTMLInputElement>('启用章节导演')
    expect(box.type).toBe('checkbox')
    expect(box.checked).toBe(false)
    expect(within(row).getByText('已关闭')).toBeTruthy()
    fireEvent.click(box)
    expect(box.checked).toBe(true)
    expect(within(row).getByText('已开启')).toBeTruthy()

    expect(screen.getByText('启用章节导演前，请先选择服务商与模型。')).toBeTruthy()
    const save = screen.getByRole('button', { name: '保存' })
    expect(save.hasAttribute('disabled'), '没选模型时保存必须禁用').toBe(true)
    fireEvent.click(save)
    expect(settings.mutateCalls, '禁用之外还要在写入前再判一次').toHaveLength(0)
  })

  it('选好服务商与模型后启用：一次 mutate 带齐三格', async () => {
    stubModelCatalog()
    const { view, settings } = await mountConfigPage(fakeRemoteSettings())
    gotoSection(view.container, 'config.group.ttsDirector')

    const provider = screen.getByLabelText<HTMLSelectElement>('模型服务商')
    await waitFor(() => expect(within(provider).getAllByRole('option').length).toBeGreaterThan(1))
    fireEvent.change(provider, { target: { value: 'deepseek' } })

    const model = await screen.findByLabelText<HTMLSelectElement>('模型')
    await waitFor(() => expect(within(model).getAllByRole('option').length).toBeGreaterThan(1))
    fireEvent.change(model, { target: { value: 'deepseek-reasoner' } })
    fireEvent.click(screen.getByLabelText('启用章节导演'))

    const save = screen.getByRole('button', { name: '保存' })
    expect(save.hasAttribute('disabled'), '三格齐后不该阻塞').toBe(false)
    fireEvent.click(save)
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([
      { op: 'set', path: ['ttsDirectorEnabled'], value: true },
      { op: 'set', path: ['ttsDirectorProvider'], value: 'deepseek' },
      { op: 'set', path: ['ttsDirectorModel'], value: 'deepseek-reasoner' },
    ])
  })

  it('改动过的字段标出「已覆盖」', async () => {
    const { view } = await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 5 } }))
    expect(overridden(view.container, 'searchParallel')).toBe(false)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    expect(overridden(view.container, 'searchParallel')).toBe(true)
  })

  it('已覆盖的字段一键恢复默认：发 unset，不把缺省值抄回去', async () => {
    const { view, settings } = await mountConfigPage(
      fakeRemoteSettings({
        value: { searchParallel: 5 },
        defaults: { searchParallel: 3 },
        user: { searchParallel: 5 },
      }),
    )
    expect(overridden(view.container, 'searchParallel')).toBe(true)
    fireEvent.click(view.getByRole('button', { name: '恢复默认' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    // 恢复默认走 unset 而非「把缺省值抄回去」：出厂值的主人始终是 schema，不是这一页。
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'unset', path: ['searchParallel'] }])
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('3'))
    expect(overridden(view.container, 'searchParallel')).toBe(false)
  })

  it('编辑并保存：mutate 收到 set 操作，成功后输入框回读新值', async () => {
    const { settings } = await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 5 } }))
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['searchParallel'], value: 8 }])
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('8')
  })

  it('多个脏字段合成一条原子写：一笔 mutate 带全部 set', async () => {
    const { settings } = await mountConfigPage(
      fakeRemoteSettings({
        value: { searchParallel: 5, searchTimeoutMs: 15000 },
      }),
    )
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.change(screen.getByLabelText('单源搜索超时'), { target: { value: '20000' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([
      { op: 'set', path: ['searchTimeoutMs'], value: 20000 },
      { op: 'set', path: ['searchParallel'], value: 8 },
    ])
  })

  it('只读部署：文案在、字段仍在但整体禁用、保存不可点', async () => {
    await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 5 }, writable: false }))
    expect(screen.getByText('本部署的配置为只读。')).toBeTruthy()
    const field = screen.getByLabelText<HTMLInputElement>('搜索并发源数')
    expect(field.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
  })

  it('条目不可用：显示不可用文案，表单字段不出现', async () => {
    await mountConfigPage(fakeRemoteSettings({ missing: true }))
    expect(screen.getByText(/宿主未提供此插件的设置.*cordis\.patch\.yml/)).toBeTruthy()
    expect(screen.queryByLabelText('搜索并发源数')).toBeNull()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })

  it('宿主拒绝写入：显示宿主给的理由，草稿保留供修改', async () => {
    const { settings } = await mountConfigPage(
      fakeRemoteSettings({
        value: { searchParallel: 5 },
        mutateFailure: 'setting rejected: out of range',
      }),
    )
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText(/setting rejected: out of range/)
    expect(screen.getByText(/保存没有成功/)).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('0')
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()
    expect(settings.mutateCalls).toHaveLength(1)
  })

  it('设置面读失败：报读失败而不是「插件未加载」，错误原文仍在', async () => {
    await mountConfigPage(fakeRemoteSettings({ describeFailure: 'settings provider not mounted' }))
    expect(screen.getByText('读取运行参数失败，设置服务暂时不可用。')).toBeTruthy()
    expect(screen.getByText('settings provider not mounted')).toBeTruthy()
  })

  it('连续保存：第二笔写带上一笔成功后的新修订号', async () => {
    const { settings } = await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 5 } }))
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(2))
    expect(settings.mutateCalls[0]?.revision).toBe(0)
    expect(settings.mutateCalls[1]?.revision).toBe(1)
  })

  it('恢复工具档位先显示继承值，保存后才会开启', async () => {
    const settings = fakeRemoteSettings({
      defaults: { agentTools: 'always' },
      value: { agentTools: 'off' },
      user: { agentTools: 'off' },
    })
    const { view } = await mountConfigPage(settings)
    gotoSection(view.container, 'config.group.agent')
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    expect(settings.mutateCalls).toHaveLength(0)
    expect(screen.getByLabelText<HTMLSelectElement>('AI 工具暴露').value).toBe('always')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'unset', path: ['agentTools'] }])
  })

  it('并发撤权后展示旧草稿，不能直接拿新版本号写回授权', async () => {
    const settings = fakeRemoteSettings({ value: { agentRead: 'ask' } })
    const { view } = await mountConfigPage(settings)
    gotoSection(view.container, 'config.group.agent')
    await settings.mutate('dsh-novel', [{ op: 'set', path: ['agentRead'], value: 'deny' }], 0)
    const select = screen.getByLabelText<HTMLSelectElement>('读取在线正文')
    fireEvent.change(select, { target: { value: 'allow' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText(/revision changed/)
    expect(select.value).toBe('allow')
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(select.value).toBe('deny')
    expect(settings.mutateCalls).toHaveLength(2)
  })

  it('外部改动造成冲突：保留草稿，重读修订号后再次保存成功', async () => {
    const settings = fakeRemoteSettings({ value: { searchParallel: 5 } })
    await mountConfigPage(settings)
    // 页面读完后外部写入一笔，页面手里的 revision 0 因此过期。
    await settings.mutate('dsh-novel', [{ op: 'set', path: ['searchParallel'], value: 6 }], 0)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText(/revision changed/)
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('8')
    await waitFor(() => expect(settings.describeCalls).toBe(3))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(3))
    expect(settings.mutateCalls[1]?.revision).toBe(0)
    expect(settings.mutateCalls[2]?.revision).toBe(1)
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('8'))
  })

  it('恢复默认失败：显示宿主理由且保留草稿', async () => {
    const settings = fakeRemoteSettings({
      value: { searchParallel: 5 },
      defaults: { searchParallel: 3 },
      user: { searchParallel: 5 },
      mutateFailure: 'setting rejected: locked',
    })
    await mountConfigPage(settings)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    await screen.findByText(/setting rejected: locked/)
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('8')
  })

  it('只有本地草稿时，恢复默认只撤草稿、不触远程', async () => {
    const settings = fakeRemoteSettings({ value: { searchParallel: 5 } })
    await mountConfigPage(settings)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    expect(settings.mutateCalls).toHaveLength(0)
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('5')
  })

  it('文本位清空：发 unset 而不是写空串', async () => {
    const settings = fakeRemoteSettings({
      value: { proxyUrl: 'http://127.0.0.1:7897' },
      user: { proxyUrl: 'http://127.0.0.1:7897' },
    })
    const { view } = await mountConfigPage(settings)
    gotoSection(view.container, 'config.group.network')
    fireEvent.change(screen.getByLabelText('出站代理'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'unset', path: ['proxyUrl'] }])
  })

  it('放弃修改：草稿清空，保存回到不可点', async () => {
    const settings = fakeRemoteSettings({ value: { searchParallel: 5 } })
    await mountConfigPage(settings)
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(screen.getByLabelText<HTMLInputElement>('搜索并发源数').value).toBe('5')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    expect(settings.mutateCalls).toHaveLength(0)
  })
})

describe('配置页的非法值呈现', { timeout: SLOW_PAGE }, () => {
  it('非法字段就地报原文、标 aria-invalid；没有换算可给时回读位留空而不是编一个数', async () => {
    const { view, settings } = await mountConfigPage(
      fakeRemoteSettings({
        value: { cacheMaxBytes: 209715200, proxyUrl: 'http://127.0.0.1:7897' },
      }),
    )
    gotoSection(view.container, 'config.group.storage')
    const numeric = screen.getByLabelText('磁盘缓存上限')
    fireEvent.change(numeric, { target: { value: 'abc' } })
    expect(numeric.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('请填数字')).toBeTruthy()
    expect((numeric as HTMLInputElement).value).toBe('abc')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    // 没有换算可给就不编数：回读位留空
    expect(readback(view.container, 'cacheMaxBytes')).toBeNull()

    gotoSection(view.container, 'config.group.network')
    const proxy = screen.getByLabelText('出站代理')
    fireEvent.change(proxy, { target: { value: 'not a url!' } })
    expect(proxy.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(/代理地址不合法/)).toBeTruthy()
    expect(settings.mutateCalls).toHaveLength(0)
    // 切回存储区：草稿原样还在（非法值不因换分区丢）
    gotoSection(view.container, 'config.group.storage')
    expect(screen.getByLabelText<HTMLInputElement>('磁盘缓存上限').value).toBe('abc')
    // `Number('1e3')` 认得出 1000，但这一页的数字语法只认十进制整数；回读不能比判据更宽。
    fireEvent.change(screen.getByLabelText('磁盘缓存上限'), { target: { value: '1e3' } })
    expect(readback(view.container, 'cacheMaxBytes')).toBeNull()
  })
})

describe('配置页的小数位（语速 / 音量）', { timeout: SLOW_PAGE }, () => {
  it('0.8 合法：保存写 number，不写字符串', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { ttsDefaultRate: 1 } }))
    gotoSection(view.container, 'config.group.tts')
    const input = screen.getByLabelText<HTMLInputElement>('默认语速')
    fireEvent.change(input, { target: { value: '0.8' } })
    expect(input.getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['ttsDefaultRate'], value: 0.8 }])
  })

  it('abc / 负数 / 多个小数点都拒绝：原地报错、草稿保留、保存不可点', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { ttsDefaultVolume: 0.8 } }))
    gotoSection(view.container, 'config.group.tts')
    const input = screen.getByLabelText<HTMLInputElement>('默认音量')
    for (const bad of ['abc', '-0.5', '1.2.3']) {
      fireEvent.change(input, { target: { value: bad } })
      expect(input.getAttribute('aria-invalid'), bad).toBe('true')
      expect(input.value, bad).toBe(bad)
    }
    expect(screen.getByText('请填数字')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true)
    expect(settings.mutateCalls).toHaveLength(0)
  })

  it('小数位回读走一位小数：1.2 显示 1.2，整数不带小数点', async () => {
    const { view } = await mountConfigPage(
      fakeRemoteSettings({
        value: { ttsDefaultRate: 1.2, ttsDefaultVolume: 1 },
      }),
    )
    gotoSection(view.container, 'config.group.tts')
    expect(readback(view.container, 'ttsDefaultRate')).toBe('1.2')
    expect(readback(view.container, 'ttsDefaultVolume')).toBe('1')
  })

  it('语速预设档写小数倍率', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { ttsDefaultRate: 1 } }))
    gotoSection(view.container, 'config.group.tts')
    pickPreset(view, 'ttsDefaultRate', '1.2')
    expect(screen.getByLabelText<HTMLInputElement>('默认语速').value).toBe('1.2')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['ttsDefaultRate'], value: 1.2 }])
  })

  it('朗读缓存上限的预设档也写整字节数', async () => {
    const { view, settings } = await mountConfigPage(fakeRemoteSettings({ value: { ttsCacheMaxBytes: 134217728 } }))
    gotoSection(view.container, 'config.group.tts')
    pickPreset(view, 'ttsCacheMaxBytes', '256 MB')
    expect(screen.getByLabelText<HTMLInputElement>('朗读音频缓存上限').value).toBe('268435456')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['ttsCacheMaxBytes'], value: 268435456 }])
  })
})

describe('英文渲染：配置页', { timeout: SLOW_PAGE }, () => {
  it('英文：标题 / 字段 / 分区 / 代理说明，量词随框内数值变单数（中文同字）', async () => {
    const en = await mountConfigPage(
      fakeRemoteSettings({ value: { searchParallel: 1, cacheMaxBytes: 1 } }),
      enTranslate,
    )
    expect(screen.getByLabelText('Search timeout')).toBeTruthy()
    // 分区名在导航与当前分区标题各出现一次
    expect(screen.getAllByText('Search').length).toBeGreaterThan(0)
    expect(unit(en.view.container, 'searchParallel')).toBe('source')
    gotoSection(en.view.container, 'config.group.storage')
    expect(unit(en.view.container, 'cacheMaxBytes')).toBe('byte')
    expect(screen.getByRole('button', { name: 'Data directory help' })).toBeTruthy()
    gotoSection(en.view.container, 'config.group.network')
    // 说明的主语必须是代理：原文把站点写成被填对象，会教用户往代理框里填站点 URL。
    expect(screen.getByText(/enter the proxy here explicitly/)).toBeTruthy()
    // 中文同字：量词不随数值变形
    cleanup()
    const zh = await mountConfigPage(fakeRemoteSettings({ value: { searchParallel: 1 } }))
    expect(unit(zh.view.container, 'searchParallel')).toBe('个源')
  })
})

function makeSyncedConfig(initial: Record<string, unknown>) {
  let current = { ...initial }
  const listeners = new Map<string, Set<() => void>>()
  const refs = new Map<
    string,
    {
      get: () => unknown
      getSnapshot: () => unknown
      subscribe: (listener: () => void) => () => void
    }
  >()
  const refOf = (field: string) => {
    let ref = refs.get(field)
    if (ref === undefined) {
      ref = {
        get: () => current[field],
        getSnapshot: () => current[field],
        subscribe: (listener: () => void) => {
          let set = listeners.get(field)
          if (set === undefined) {
            set = new Set()
            listeners.set(field, set)
          }
          set.add(listener)
          return () => {
            set.delete(listener)
          }
        },
      }
      refs.set(field, ref)
    }
    return ref
  }
  const config = new Proxy(
    {},
    {
      get: (_target, prop) => (typeof prop === 'string' ? refOf(prop) : undefined),
    },
  )
  const update = (next: Record<string, unknown>): void => {
    const prev = current
    current = { ...next }
    const changed = new Set([...Object.keys(prev), ...Object.keys(current)])
    for (const key of changed) {
      if (prev[key] !== current[key]) {
        for (const listener of listeners.get(key) ?? []) listener()
      }
    }
  }
  const listenerCount = (): number => {
    let total = 0
    for (const set of listeners.values()) total += set.size
    return total
  }
  return { config, update, listenerCount }
}

describe('接入层读听书缺省', { timeout: SLOW_PAGE }, () => {
  /** 只走接线这一发：`apply` 注入 `remote.settings` ⇒ describe 一次 ⇒ 播放层回退链换值。 */
  async function applyWithSettings(settings: FakeRemoteSettings): Promise<ReturnType<typeof fakeHost>> {
    resetTtsPlayerForTests()
    const h = fakeHost({ remoteSettings: settings })
    apply(fakeCtx(h) as never)
    await waitFor(() => expect(settings.describeCalls, '接入层没读过设置面').toBeGreaterThan(0))
    return h
  }

  it('设置面交回的听书缺省推进播放层：引擎 / 语速 / 音量与出声分支跟着换', async () => {
    await applyWithSettings(
      fakeRemoteSettings({
        value: { ttsDefaultEngine: BROWSER_TTS_ENGINE_ID, ttsDefaultRate: 1.4, ttsDefaultVolume: 0.3 },
      }),
    )
    expect(ttsPlayer.get()).toMatchObject({
      engineId: BROWSER_TTS_ENGINE_ID,
      rate: 1.4,
      volume: 0.3,
      mode: 'direct',
    })
  })

  it('读失败：播放层保持 wire 缺省，其余座位照常注册', async () => {
    const h = await applyWithSettings(fakeRemoteSettings({ describeFailure: '设置面读不出' }))
    expect(ttsPlayer.get()).toMatchObject({
      engineId: TTS_DEFAULTS.engineId,
      rate: TTS_DEFAULTS.rate,
      volume: TTS_DEFAULTS.volume,
    })
    expect(h.registrations.some((r) => r.name === 'main')).toBe(true)
  })

  it('同步配置 ref：逐格胜设置面快照，热更实时推进播放层且卸载后退订', async () => {
    resetTtsPlayerForTests()
    const settings = fakeRemoteSettings({ value: { ttsDefaultRate: 0.7 } })
    const h = fakeHost({ remoteSettings: settings })
    const ctx = fakeCtx(h)
    const dispose = fiberCleanupOf(ctx)
    const synced = makeSyncedConfig({
      ttsDefaultEngine: BROWSER_TTS_ENGINE_ID,
      ttsDefaultRate: 1.5,
      ttsDefaultVolume: 0.4,
      ttsPrefetchParagraphs: 6,
    })
    try {
      apply(ctx as never, synced.config)
      await waitFor(() => expect(settings.describeCalls, '设置面快照照旧读一发').toBeGreaterThan(0))
      // 生效值逐格由链子裁决：live ref 在场的格胜过设置面快照的 0.7
      expect(ttsPlayer.get()).toMatchObject({
        engineId: BROWSER_TTS_ENGINE_ID,
        rate: 1.5,
        volume: 0.4,
        mode: 'direct',
      })

      synced.update({
        ttsDefaultEngine: 'http:live',
        ttsDefaultRate: 1.9,
        ttsDefaultVolume: 0.9,
        ttsPrefetchParagraphs: 3,
      })
      expect(ttsPlayer.get()).toMatchObject({
        engineId: 'http:live',
        rate: 1.9,
        volume: 0.9,
        mode: 'bytes',
      })
    } finally {
      dispose()
    }
    expect(synced.listenerCount(), '卸载后同步配置 ref 监听未退订').toBe(0)
    const afterDispose = ttsPlayer.get().rate
    synced.update({ ttsDefaultRate: 0.5 })
    expect(ttsPlayer.get().rate, '卸载后外部再改同步配置不应再写播放层').toBe(afterDispose)
  })

  it('同步配置初值为空：回退 remote.settings.describe() 补首屏快照，后续同步热更仍生效', async () => {
    resetTtsPlayerForTests()
    const settings = fakeRemoteSettings({ value: { ttsDefaultRate: 1.3, ttsDefaultVolume: 0.5 } })
    const h = fakeHost({ remoteSettings: settings })
    const ctx = fakeCtx(h)
    const dispose = fiberCleanupOf(ctx)
    const synced = makeSyncedConfig({})
    try {
      apply(ctx as never, synced.config)
      await waitFor(() => expect(settings.describeCalls).toBe(1))
      await waitFor(() => expect(ttsPlayer.get()).toMatchObject({ rate: 1.3, volume: 0.5 }))

      synced.update({ ttsDefaultRate: 2.1 })
      expect(ttsPlayer.get().rate).toBe(2.1)
    } finally {
      dispose()
    }
  })

  it('配置页保存后的有效值也推进播放层：下一次起播不必等面板重载', async () => {
    resetTtsPlayerForTests()
    const { view } = await mountConfigPage(fakeRemoteSettings({ value: { ttsDefaultRate: 1.6 } }))
    expect(ttsPlayer.get().rate, '页面读到的有效值先落一次').toBe(1.6)
    gotoSection(view.container, 'config.group.tts')
    fireEvent.change(screen.getByLabelText('默认语速'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    // 保存回包带新的有效值：播放层当场拿到，不靠接入时那一发快照
    await waitFor(() => expect(ttsPlayer.get().rate).toBe(2), { timeout: 5_000 })
  })

  it('半到场同步配置 + 配置页保存另一格 + live ref 热更：配置页保存的格不被盖回旧值', async () => {
    resetTtsPlayerForTests()
    const settings = fakeRemoteSettings({ value: { ttsDefaultEngine: TTS_DEFAULTS.engineId, ttsDefaultRate: 1.2 } })
    const h = fakeHost({ remoteSettings: settings })
    const ctx = fakeCtx(h)
    const dispose = fiberCleanupOf(ctx)
    // 只有 ttsDefaultEngine 到场为同步配置（半到场），rate 归设置面快照管
    const engineControl = makeSyncedConfig({ ttsDefaultEngine: BROWSER_TTS_ENGINE_ID })
    const partialSynced: Record<string, unknown> = {
      ttsDefaultEngine: (engineControl.config as Record<string, unknown>).ttsDefaultEngine,
      ttsDefaultRate: 'not-a-ref',
    }
    try {
      apply(ctx as never, partialSynced)
      const view = renderSettingsPanel(h)
      await waitFor(() => expect(screen.queryByText('加载中…')).toBeNull())
      expect(ttsPlayer.get()).toMatchObject({ engineId: BROWSER_TTS_ENGINE_ID, rate: 1.2 })

      // 配置页保存默认语速为 1.9
      gotoSection(view.container, 'config.group.tts')
      fireEvent.change(screen.getByLabelText('默认语速'), { target: { value: '1.9' } })
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => expect(ttsPlayer.get().rate).toBe(1.9), { timeout: 5_000 })

      // 同步配置 live ref 触发热更（换引擎）：刚保存的 rate 仍由设置面快照守住，不被盖回
      engineControl.update({ ttsDefaultEngine: 'http:live' })
      expect(ttsPlayer.get()).toMatchObject({ engineId: 'http:live', rate: 1.9, mode: 'bytes' })
    } finally {
      dispose()
    }
  })

  it('首屏 describe 迟到与卸载后返回：不回滚已保存的新值，卸载后不再写入', async () => {
    resetTtsPlayerForTests()
    const inner = fakeRemoteSettings({ value: { ttsDefaultRate: 1.1 } })
    let releaseFirstDescribe = (): void => {
      throw new Error('首屏 describe 闸未就绪')
    }
    let callIndex = 0
    const gatedSettings: FakeRemoteSettings = {
      get describeCalls() {
        return inner.describeCalls
      },
      get mutateCalls() {
        return inner.mutateCalls
      },
      describe: async () => {
        callIndex += 1
        const currentCall = callIndex
        const res = await inner.describe()
        // 第 1 发来自 pushSettingsSnapshot（首屏快照），挂起让配置页先读并保存
        if (currentCall === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDescribe = resolve
          })
        }
        return res
      },
      mutate: (ns, ops, revision) => inner.mutate(ns, ops, revision),
    }

    const h = fakeHost({ remoteSettings: gatedSettings })
    const ctx = fakeCtx(h)
    const dispose = fiberCleanupOf(ctx)
    try {
      apply(ctx as never)
      const view = renderSettingsPanel(h)
      await waitFor(() => expect(screen.queryByText('加载中…')).toBeNull())

      gotoSection(view.container, 'config.group.tts')
      fireEvent.change(screen.getByLabelText('默认语速'), { target: { value: '2.2' } })
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await waitFor(() => expect(ttsPlayer.get().rate).toBe(2.2), { timeout: 5_000 })

      // 迟到的首屏旧快照（1.1）现在才返回：已被新快照取代，不得把 2.2 盖回 1.1
      releaseFirstDescribe()
      await Promise.resolve()
      await Promise.resolve()
      expect(ttsPlayer.get().rate).toBe(2.2)
    } finally {
      dispose()
    }

    // 第二段：卸载时首屏 describe 尚未回来，卸载后回来也不写值
    resetTtsPlayerForTests()
    let releaseAfterUnmount = (): void => {
      throw new Error('卸载 describe 闸未就绪')
    }
    let describeSettled = false
    const slowInner = fakeRemoteSettings({ value: { ttsDefaultRate: 1.7 } })
    const slowSettings: FakeRemoteSettings = {
      get describeCalls() {
        return slowInner.describeCalls
      },
      get mutateCalls() {
        return slowInner.mutateCalls
      },
      describe: async () => {
        await new Promise<void>((resolve) => {
          releaseAfterUnmount = resolve
        })
        try {
          return await slowInner.describe()
        } finally {
          describeSettled = true
        }
      },
      mutate: (ns, ops, revision) => slowInner.mutate(ns, ops, revision),
    }
    const h2 = fakeHost({ remoteSettings: slowSettings })
    const ctx2 = fakeCtx(h2)
    const dispose2 = fiberCleanupOf(ctx2)
    apply(ctx2 as never)
    dispose2()
    releaseAfterUnmount()
    await waitFor(() => expect(describeSettled).toBe(true))
    await Promise.resolve()
    expect(ttsPlayer.get().rate).toBe(TTS_DEFAULTS.rate)
  })
})

/** 字段行锚：按字段名读筛选后的行集合，比按文案断言稳（同一句话别处也可能出现）。 */
function rowNames(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-novel-cfg-row]')].map(
    (row) => row.getAttribute('data-novel-cfg-row') ?? '',
  )
}

describe('配置页的导航 / 搜索 / 仅看已改', { timeout: SLOW_PAGE }, () => {
  it('导航切页：一次只放当前页的行，导航项报字段数', async () => {
    const { view } = await mountConfigPage()
    // 缺省落在第一个分区
    expect(rowNames(view.container)).toEqual(['searchTimeoutMs', 'searchParallel'])
    gotoSection(view.container, 'config.group.storage')
    expect(rowNames(view.container)).toEqual(['cacheMaxBytes', 'localImportMaxBytes'])
    // 别的页的字段不在这屏里
    expect(within(view.container).queryByLabelText('单源搜索超时')).toBeNull()
    const nav = must(view.container.querySelector('[data-novel-cfg-nav="config.group.storage"]'), '存储上限导航项')
    expect(nav.getAttribute('aria-current')).toBe('true')
    expect(nav.textContent).toContain('2')
  })

  it('数据目录说明只在「存储上限」分区以问号帮助出现，气泡带完整说明', async () => {
    const { view } = await mountConfigPage()
    // 不再是每一页底部的常驻文字
    expect(screen.queryByText(/dataDir/)).toBeNull()

    gotoSection(view.container, 'config.group.storage')
    const help = screen.getByRole('button', { name: '数据目录说明' })
    const tipId = must(help.getAttribute('aria-describedby'), '数据目录说明气泡 id')
    const tip = must(view.container.querySelector('[role="tooltip"]'), '数据目录说明气泡')
    const wrap = must(view.container.querySelector('[data-novel-cfg-help]'), '数据目录帮助外壳')
    expect(tip.id).toBe(tipId)
    expect(help.getAttribute('aria-controls')).toBe(tipId)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    expect(tip.getAttribute('role')).toBe('tooltip')
    expect(tip.textContent).toContain('dataDir')
    expect(tip.textContent).toContain('cordis.patch.yml')
    expect(tip.textContent).toContain('新旧数据分家')

    // 点击钉住 / 再点收起；Esc 收起；键盘聚焦展开、失焦收起
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerDown(document.body)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(help.getAttribute('aria-expanded')).toBe('false')

    // 键盘聚焦后按 Enter 两次：aria-expanded 与视觉钩子 data-open 必须同步，第二次收起后不得被焦点拉回
    fireEvent.focus(help)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    expect(wrap.getAttribute('data-open')).toBe('true')
    fireEvent.click(help)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    expect(wrap.getAttribute('data-open')).toBeNull()
    fireEvent.blur(help)
    expect(help.getAttribute('aria-expanded')).toBe('false')

    gotoSection(view.container, 'config.group.search')
    expect(screen.queryByRole('button', { name: '数据目录说明' })).toBeNull()
  })

  it('数据目录帮助：悬停有宽限可移入气泡，触摸不靠 hover 打开', async () => {
    const { view } = await mountConfigPage()
    gotoSection(view.container, 'config.group.storage')
    const help = screen.getByRole('button', { name: '数据目录说明' })
    const wrap = must(view.container.querySelector('[data-novel-cfg-help]'), '数据目录帮助外壳')
    const tip = must(view.container.querySelector('[role="tooltip"]'), '数据目录说明气泡')

    fireEvent.pointerOver(help, { pointerType: 'touch' })
    expect(help.getAttribute('aria-expanded'), '触摸悬停不应展开').toBe('false')

    vi.useFakeTimers()
    fireEvent.pointerOver(help, { pointerType: 'mouse' })
    expect(help.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerOut(help, { pointerType: 'mouse', relatedTarget: document.body })
    expect(help.getAttribute('aria-expanded'), '离开后先留宽限').toBe('true')
    // 指针跨过按钮与气泡之间的空隙、进入气泡：宽限内到达应取消关闭
    fireEvent.pointerOver(tip, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(help.getAttribute('aria-expanded'), '移入气泡后应保持展开').toBe('true')
    // 真正离开整个帮助区：宽限后收起
    fireEvent.pointerOut(wrap, { pointerType: 'mouse', relatedTarget: document.body })
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(help.getAttribute('aria-expanded')).toBe('false')
  })

  it('子页挂在听书下面：章节导演与引擎管理各占一页，不挤进听书那一屏', async () => {
    const { view } = await mountConfigPage()
    const children = [...view.container.querySelectorAll('.novel-cfg-navitem.is-child')]
    expect(children.map((item) => item.getAttribute('data-novel-cfg-nav'))).toEqual([
      'config.group.ttsDirector',
      'config.engines',
    ])
    // 听书页只有五个标量；章节导演的五格在它自己的页里
    gotoSection(view.container, 'config.group.tts')
    expect(rowNames(view.container)).toHaveLength(5)
    gotoSection(view.container, 'config.group.ttsDirector')
    expect(rowNames(view.container)).toEqual([
      'ttsDirectorEnabled',
      'ttsDirectorProvider',
      'ttsDirectorModel',
      'ttsDirectorTimeoutMs',
      'ttsDirectorMaxFragments',
    ])
  })

  it('搜索按名称与字段键命中：跨分区列命中项，导航改报命中数', async () => {
    const { view } = await mountConfigPage()
    const box = filterBox(view.container)
    fireEvent.change(box, { target: { value: '预取' } })
    expect(rowNames(view.container)).toEqual(['ttsPrefetchParagraphs'])
    // 命中项按分区分组，没命中的分区整组不出现（留一个空标题等于告诉用户「这一区什么都没有」）
    expect(view.container.querySelectorAll('.novel-cfg-main [data-novel-cfg-group]')).toHaveLength(1)
    expect(view.container.querySelector('.novel-cfg-main [data-novel-cfg-group="config.group.storage"]')).toBeNull()
    // 导航仍列全部分区，但此刻报的是命中数
    const tts = must(view.container.querySelector('[data-novel-cfg-nav="config.group.tts"]'), '听书导航项')
    expect(tts.textContent).toContain('1')
    expect(
      must(view.container.querySelector('[data-novel-cfg-nav="config.group.storage"]'), '存储上限导航项').textContent,
    ).toContain('0')

    // 键名也进匹配面：配置表 / 日志里拿到的是键名，不是显示名
    fireEvent.change(box, { target: { value: 'ttsDefaultRate' } })
    expect(rowNames(view.container)).toEqual(['ttsDefaultRate'])
  })

  it('按权限键搜索时，只保留命中项所属的分组', async () => {
    const { view } = await mountConfigPage(fakeRemoteSettings())
    fireEvent.change(filterBox(view.container), { target: { value: 'agentShelfRemove' } })
    const shelf = screen.getByRole('group', { name: '书架与进度' })
    expect(within(shelf).getByLabelText('移出书架')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '搜索与阅读' })).toBeNull()
    expect(screen.queryByRole('group', { name: '书源管理' })).toBeNull()
  })

  it('仅看已改：只留脏字段，再点一次复原', async () => {
    const { view } = await mountConfigPage()
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    const only = screen.getByRole('button', { name: '仅看已改' })
    fireEvent.click(only)
    expect(rowNames(view.container)).toEqual(['searchParallel'])
    expect(only.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(only)
    expect(only.getAttribute('aria-pressed')).toBe('false')
    expect(rowNames(view.container)).toEqual(['searchTimeoutMs', 'searchParallel'])
  })

  it('导航圆点报未保存：改动落在哪个分区一眼可见', async () => {
    const { view } = await mountConfigPage()
    expect(view.container.querySelector('.novel-cfg-navdot')).toBeNull()
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    const dot = must(
      view.container.querySelector('[data-novel-cfg-nav="config.group.search"] .novel-cfg-navdot'),
      '搜索分区的未保存圆点',
    )
    expect(dot.getAttribute('aria-label')).toBe('已改 1 项')
    expect(view.container.querySelector('[data-novel-cfg-nav="config.group.storage"] .novel-cfg-navdot')).toBeNull()
  })

  it('回车跳到第一条命中：切到它所属的那一页并聚焦那一格', async () => {
    // jsdom 没实现 scrollIntoView：显式 stub，别让「跳转」在无事发生的环境里蒙混过关
    const scroll = vi.fn()
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      value: scroll,
      configurable: true,
    })
    const { view } = await mountConfigPage()
    const box = filterBox(view.container)
    fireEvent.change(box, { target: { value: '单批片段' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(document.activeElement?.id).toBe('novel-config-ttsDirectorMaxFragments'))
    expect(scroll).toHaveBeenCalled()
    // 搜索词撤下：落在章节导演那一页（五格）
    expect(box.value).toBe('')
    expect(rowNames(view.container)).toHaveLength(5)
    expect(
      must(
        view.container.querySelector('[data-novel-cfg-nav="config.group.ttsDirector"]'),
        '章节导演导航项',
      ).getAttribute('aria-current'),
    ).toBe('true')
  })

  it('Esc 清空搜索词，回到当前分区的完整一屏', async () => {
    const { view } = await mountConfigPage()
    const box = filterBox(view.container)
    fireEvent.change(box, { target: { value: '语速' } })
    expect(rowNames(view.container)).toEqual(['ttsDefaultRate'])
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(box.value).toBe('')
    expect(rowNames(view.container)).toEqual(['searchTimeoutMs', 'searchParallel'])
  })
})

describe('配置页的快捷键与离开提示', { timeout: SLOW_PAGE }, () => {
  it('快捷键服务迟到后接管设置，跟随改键、冲突与解绑，卸载时释放命令', async () => {
    const settings = fakeRemoteSettings()
    const host = fakeHost({ remoteSettings: settings })
    const ctx = fakeCtx(host) as {
      get(name: string): unknown
      inject(names: string[], fn: (child: unknown) => void): void
    }
    const dispose = fiberCleanupOf(ctx)
    type Command = {
      id: string
      defaults: Record<string, unknown>
      resolve(input: {
        target: Element
        modal: string | null
        region: string
      }): { status: 'pass' } | { status: 'handled'; run(): void }
    }
    const commands = new Map<string, Command>()
    const entry = {
      id: 'dsh-novel.focusFilter',
      keys: ['Ctrl', '+', 'Shift', '+', 'F'],
      aria: 'Control+Shift+F',
      conflicts: [] as string[],
      issue: null,
    }
    const listeners = new Set<() => void>()
    const service = {
      register(cmd: Command) {
        commands.set(cmd.id, cmd)
        return () => commands.delete(cmd.id)
      },
      catalog: {
        getSnapshot: () => [entry],
        subscribe(fn: () => void) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
    }
    const inject = ctx.inject.bind(ctx)
    let ready = (): void => {
      throw Error('missing shortcut injection')
    }
    ctx.inject = (names, fn) => {
      if (!names.includes('shortcuts')) return inject(names, fn)
      ready = () => fn({ ...ctx, get: () => service })
    }
    apply(ctx as never)
    const view = renderSettingsPanel(host)
    try {
      const field = await screen.findByLabelText('搜索并发源数')
      const filter = filterBox(view.container)
      field.focus()
      act(ready)
      expect(commands.size).toBe(4)
      const cmd = must(commands.get(entry.id), 'filter')
      expect(cmd.defaults).toEqual({})
      expect(view.container.querySelector('.novel-cfg-kbd')?.textContent).toBe('Ctrl+Shift+F')
      expect(filter.getAttribute('aria-keyshortcuts')).toBe(entry.aria)
      expect(fireEvent.keyDown(field, { key: 'k', ctrlKey: true })).toBe(true)
      const input = { region: 'editable', target: field, modal: null }
      for (const other of [
        { ...input, region: 'terminal' },
        { ...input, modal: 'host' },
        { ...input, target: document.createElement('input') },
      ]) {
        expect(cmd.resolve(other).status).toBe('pass')
      }
      const result = cmd.resolve(input)
      if (result.status !== 'handled') throw Error('missing filter action')
      act(() => result.run())
      expect(document.activeElement).toBe(filter)
      const refresh = (): void => {
        act(() => {
          for (const fn of listeners) fn()
        })
      }
      entry.conflicts = ['host.search']
      refresh()
      expect(filter.hasAttribute('aria-keyshortcuts')).toBe(false)
      entry.conflicts = []
      entry.keys = []
      refresh()
      expect(filter.hasAttribute('aria-keyshortcuts')).toBe(false)
      fireEvent.change(field, { target: { value: '9' } })
      expect(fireEvent.keyDown(field, { ctrlKey: true, key: 's' })).toBe(true)
      expect(settings.mutateCalls).toHaveLength(0)
      const save = must(commands.get('dsh-novel.saveSettings'), 'save').resolve(input)
      if (save.status !== 'handled') throw Error('missing save action')
      act(() => save.run())
      await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
      view.unmount()
      expect(cmd.resolve(input).status).toBe('pass')
    } finally {
      act(dispose)
    }
    expect(commands.size).toBe(0)
    expect(listeners.size).toBe(0)
  })

  it('⌘/Ctrl+K：焦点在卡内才接管，卡外不抢宿主的同名命令', async () => {
    const { view } = await mountConfigPage()
    const outside = document.createElement('button')
    outside.textContent = 'host'
    document.body.appendChild(outside)
    outside.focus()
    // 卡外：默认行为没被拦、焦点没被抢
    expect(fireEvent.keyDown(document, { key: 'k', ctrlKey: true })).toBe(true)
    expect(document.activeElement).toBe(outside)
    expect(fireEvent.keyDown(outside, { key: 's', ctrlKey: true })).toBe(true)
    outside.remove()

    screen.getByLabelText('搜索并发源数').focus()
    for (const extra of [
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { repeat: true },
      { code: 'KeyJ' },
    ]) {
      expect(fireEvent.keyDown(document, { key: 'k', ctrlKey: true, ...extra })).toBe(true)
    }
    expect(fireEvent.keyDown(document, { key: 'k', ctrlKey: true })).toBe(false)
    expect(document.activeElement).toBe(filterBox(view.container))
  })

  it('⌘/Ctrl+S：条件不满足也先拦浏览器默认，只有合法且脏才真保存', async () => {
    const { settings } = await mountConfigPage()
    // 非法草稿：保存不可点，但「另存网页」也不该弹出来
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: 'abc' } })
    expect(fireEvent.keyDown(document, { key: 's', ctrlKey: true })).toBe(false)
    expect(settings.mutateCalls).toHaveLength(0)

    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '9' } })
    expect(fireEvent.keyDown(document, { key: 's', ctrlKey: true })).toBe(false)
    await waitFor(() => expect(settings.mutateCalls).toHaveLength(1))
    expect(settings.mutateCalls[0]?.ops).toEqual([{ op: 'set', path: ['searchParallel'], value: 9 }])
  })

  it('只读部署的 ⌘/Ctrl+S 同样先拦默认，且一笔都不写', async () => {
    const { settings } = await mountConfigPage(fakeRemoteSettings({ writable: false }))
    expect(fireEvent.keyDown(document, { key: 's', ctrlKey: true })).toBe(false)
    expect(settings.mutateCalls).toHaveLength(0)
  })

  it('带脏字段离开页面：瞬态层留一条「丢了几项」，静默丢弃不再发生', async () => {
    const { view } = await mountConfigPage()
    fireEvent.change(screen.getByLabelText('搜索并发源数'), { target: { value: '8' } })
    view.unmount()
    const entries = transientEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.kind).toBe('error')
    expect(entries[0]?.label).toContain('1 项未保存的修改')
    expect(entries[0]?.label).toContain('丢弃')
  })

  it('没有脏字段离开：不留痕', async () => {
    const { view } = await mountConfigPage()
    view.unmount()
    expect(transientEntries()).toHaveLength(0)
  })
})
