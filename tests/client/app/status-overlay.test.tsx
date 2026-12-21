// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { ReactNode } from 'react'
import { NovelStatusOverlay } from '../../../packages/client/src/app/views/NovelStatusOverlay.js'
import { SettingsSection } from '../../../packages/client/src/sources/views/SettingsSection.js'
import { refreshJob, requestJobOpen, resetJobSurface, takeJobOpen } from '../../../packages/client/src/app/jobs.js'
import { pushError, resetTransient } from '../../../packages/client/src/app/transient.js'
import { resetSearchSurface, searchSurface } from '../../../packages/client/src/search/search-surface.js'
import type { SearchRoundBrief } from '../../../packages/client/src/search/search-surface.js'
import { createStore, navigate, routeStore, useStore } from '../../../packages/client/src/app/store.js'
import type { Store } from '../../../packages/client/src/app/store.js'
import { resetPanelPresenceForTests, setPanelMounted } from '../../../packages/client/src/app/panel-presence.js'
import { apply } from '../../../packages/client/src/index.js'
import { fakeCtx, fakeHost } from '../fake-host.js'
import { makeDeps } from '../fake-deps.js'
import { deferred } from '../../support/async.js'
import { NOVEL_CSS } from '../../../packages/client/src/styles.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { ROUTES } from '@dsh-novel/shared/wire.js'
import type { JobState, SourcePublic } from '@dsh-novel/shared/wire.js'

/**
 * 常驻状态层（`shell.overlay` 位）的接线钉子。
 * 为什么要存在：`conversation.view` 座位是 list 基数、壳层只渲染当前激活的那一条，状态条若挂在
 * 子视图里，
 * 用户一切 tab 就看不见仍在服务端跑的任务——所以它住常驻层。
 * 本文件钉死常驻层的几件事：自带任务泳道、空闲零占用、点击把用户送回现场并记下要看什么，
 * 以及「送回现场」要真的把小说面板带到前台——用户停在宿主别的界面上点「点此查看」，不能点了没反应。
 */

const runningImport: JobState = {
  id: 'imp1',
  kind: 'import',
  phase: 'running',
  total: 642,
  done: 100,
  stopRequested: false,
  cancelled: false,
  counts: { ok: 90, failed: 5, dupSkipped: 4, replaced: 1, review: 0 },
  issues: [],
  fileErrors: [],
  startedAt: 0,
}
const runningProbe: JobState = { ...runningImport, id: 'prb1', kind: 'batch-probe' }

/** 一条已验源的公开形：源列表非空才够得着行内「试跑」入口（试跑子视图自己没有任务卡） */
const probeRowSource: SourcePublic = {
  id: 'src1',
  name: '示例源',
  baseUrl: 'https://example.com/',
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
}

const depsWith = (job: JobState | null, sources: SourcePublic[] = []) =>
  makeDeps({
    fetchJobStatus: vi.fn(async () => job),
    apiGet: vi.fn(async (path: string) => (path === 'sources' ? sources : null)),
  })

/** 搜索轮次的假读面：常驻层的轮询经 `searchDeps` 注入（生产缺省是 `prodSearchPollDeps`）。 */
const runningSearch = (over: Partial<SearchRoundBrief> = {}): SearchRoundBrief => ({
  id: 's1',
  keyword: '斗罗',
  phase: 'running',
  cancelled: false,
  done: 2,
  total: 5,
  ...over,
})
const searchDepsOf = (round: SearchRoundBrief | null, pollMs = 60) => ({ readRound: vi.fn(async () => round), pollMs })

afterEach(() => {
  cleanup()
  resetJobSurface()
  resetTransient()
  resetSearchSurface()
  resetPanelPresenceForTests()
  navigate({ name: 'shelf' })
  vi.unstubAllGlobals()
})

/** `.novel-status-bar` 条身自己的规则体（行首锚定：`.novel-shell-status .novel-status-bar` 那条
 *  只是 pointer-events 的补充，不是条身） */
const barRule = (): string => (NOVEL_CSS.match(/^\.novel-status-bar \{[\s\S]*?\}/m) ?? [''])[0]

describe('NovelStatusOverlay（视图环之外的常驻状态层）', () => {
  it('停止验证后收尾失败：切走书源面板仍能看到原因，忽略后轮询不重复提示，正常停止不报错', async () => {
    let job: JobState = runningProbe
    const deps = makeDeps({ fetchJobStatus: async () => job, pushError })
    render(<NovelStatusOverlay deps={deps} focusPanel={() => {}} />)
    await screen.findByText('验证中…')
    job = { ...runningProbe, phase: 'failed', finishedAt: 2, stopRequested: true, error: '磁盘写失败' }
    await act(async () => refreshJob())
    expect(await screen.findByText(/磁盘写失败/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '忽略此错误' }))
    await act(async () => refreshJob())
    expect(screen.queryByText(/磁盘写失败/)).toBeNull()
    job = { ...job, id: 'prb2', cancelled: true, error: '用户停止' }
    await act(async () => refreshJob())
    expect(screen.queryByRole('button', { name: '忽略此错误' })).toBeNull()
  })

  it('条身锚右下且非通栏：overlay 层铺满整个 frame，顶部通栏会压住宿主会话顶栏并吃掉那一带的点击', () => {
    const css = barRule()
    expect(css).toContain('bottom:')
    expect(css).toContain('right:')
    expect(css).not.toMatch(/\btop:/)
    // 同时给 left 与 right = 通栏
    expect(css).not.toContain('left:')
    expect(css).toContain('max-width')
  })

  it('任务在跑 → 常驻层里有任务泳道与进度读数（不依赖小说视图任何 tab 在场）', async () => {
    render(<NovelStatusOverlay deps={depsWith(runningImport)} focusPanel={() => {}} />)
    const lane = await screen.findByText('导入中…')
    expect(lane.textContent).toBeTruthy()
    expect(document.querySelector('[data-novel-job-status]')).not.toBeNull()
    expect(document.querySelector('[data-novel-shell-status]')).not.toBeNull()
    expect(lane.parentElement?.parentElement?.textContent).toContain('100/642')
  })

  it('自带样式层与 token 锚点：小说视图卸载后不许剥成裸文字', async () => {
    const { container } = render(<NovelStatusOverlay deps={depsWith(runningImport)} focusPanel={() => {}} />)
    const root = container.querySelector('[data-novel-shell-status]')
    // --novel-* 只定义在 `.novel-root, [data-novel-scope]` 上；overlay 在宿主 overlayLayer 里，
    // 没有 .novel-root 祖先 ⇒ 少了这个属性就整棵取不到值（底色/圆角/z-index 静默失效）
    expect(root?.hasAttribute('data-novel-scope')).toBe(true)
    // 样式层随视图一起卸载，本层必须自己注一份
    expect(root?.querySelector('[data-novel-style]')).not.toBeNull()
  })

  it('空闲（无任务无瞬态条目）→ 整块不渲染，零占用', async () => {
    const { container } = render(<NovelStatusOverlay deps={depsWith(null)} focusPanel={() => {}} />)
    await new Promise((r) => setTimeout(r, 10))
    expect(container.querySelector('[data-novel-status-bar]')).toBeNull()
  })

  it('点任务泳道（import）→ 路由去书源管理，记下「要打开导入弹层」，并把小说面板带到前台', async () => {
    navigate({ name: 'shelf' })
    const focusPanel = vi.fn()
    render(<NovelStatusOverlay deps={depsWith(runningImport)} focusPanel={focusPanel} />)
    fireEvent.click(await screen.findByText('导入中…'))
    expect(routeStore.get().route.name).toBe('sources')
    expect(takeJobOpen()).toBe('import')
    expect(focusPanel).toHaveBeenCalled()
  })

  it('点任务泳道（probe）→ 记的是「看任务卡」，不是弹层', async () => {
    const focusPanel = vi.fn()
    render(<NovelStatusOverlay deps={depsWith(runningProbe)} focusPanel={focusPanel} />)
    fireEvent.click(await screen.findByText('验证中…'))
    expect(takeJobOpen()).toBe('probe')
    expect(focusPanel).toHaveBeenCalled()
  })
})

describe('常驻层的搜索泳道：任何界面都能看见「还在搜」并停下（回看入口归书架条）', () => {
  it('搜索在跑 → 泳道在，读数带关键词与完成源数；点它回到搜索页，且**不带 keyword**（恢复而不是重打）', async () => {
    navigate({ name: 'shelf' })
    const focusPanel = vi.fn()
    render(
      <NovelStatusOverlay deps={depsWith(null)} searchDeps={searchDepsOf(runningSearch())} focusPanel={focusPanel} />,
    )
    const lane = await screen.findByText('搜索中「斗罗」')
    expect(lane.closest('[data-novel-search-status]'), '泳道要自带标记（smoke / 消费端都按它认）').not.toBeNull()
    expect(lane.closest('[data-novel-search-status]')?.textContent).toContain('2/5 家源')
    fireEvent.click(lane)
    expect(routeStore.get().route, '带 keyword 会把还在跑的这一轮顶掉（服务端单槽）').toEqual({ name: 'search' })
    expect(focusPanel).toHaveBeenCalled()
  })

  it('泳道上的「停止」发 cancel、不把用户带走（停止 ≠ 离开）', async () => {
    navigate({ name: 'shelf' })
    const deps = depsWith(null)
    deps.apiSend.mockResolvedValue({ cancelled: true })
    const focusPanel = vi.fn()
    render(<NovelStatusOverlay deps={deps} searchDeps={searchDepsOf(runningSearch())} focusPanel={focusPanel} />)
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.searchJobCancel, { jobId: 's1' }))
    expect(routeStore.get().route.name, '按停止不等于离开现场').toBe('shelf')
    expect(focusPanel).not.toHaveBeenCalled()
  })

  it('泳道换轮后，不把上一轮停止回执的错误报给新轮', async () => {
    navigate({ name: 'shelf' })
    const deps = depsWith(null)
    const receipt = deferred<never>()
    deps.apiSend.mockReturnValue(receipt.promise)
    let current = runningSearch()
    const searchDeps = { readRound: async () => current, pollMs: 20 }
    render(<NovelStatusOverlay deps={deps} searchDeps={searchDeps} focusPanel={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: '停止' }))
    expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.searchJobCancel, { jobId: 's1' })
    current = runningSearch({ id: 's2' })
    await waitFor(() => expect(searchSurface.get().round?.id).toBe('s2'))
    await act(async () => receipt.reject(new Error('旧轮回执丢失')))
    expect(deps.pushError).not.toHaveBeenCalled()
  })

  it('已经站在搜索页 → 不摆搜索泳道（那一页自己就是现场，两块读数会互相打架）', async () => {
    navigate({ name: 'search' })
    setPanelMounted(true)
    render(
      <NovelStatusOverlay deps={depsWith(null)} searchDeps={searchDepsOf(runningSearch())} focusPanel={() => {}} />,
    )
    // 先证镜像里真有这一轮：否则「没有泳道」可能只是「还没读到」
    await waitFor(() => expect(searchSurface.get().round?.id).toBe('s1'))
    expect(document.querySelector('[data-novel-search-status]')).toBeNull()
  })

  it('面板被切走时路由仍停在搜索页 → 泳道照摆（否则宿主别的界面上看不见也停不掉）', async () => {
    navigate({ name: 'search' })
    render(
      <NovelStatusOverlay deps={depsWith(null)} searchDeps={searchDepsOf(runningSearch())} focusPanel={() => {}} />,
    )
    expect(await screen.findByText('搜索中「斗罗」')).toBeTruthy()
    expect(document.querySelector('[data-novel-search-status]')).not.toBeNull()
  })

  it('终态的一轮不摆泳道：常驻层只在「还在跑」时说话，回看入口归书架条', async () => {
    const focusPanel = vi.fn()
    render(
      <NovelStatusOverlay
        deps={depsWith(null)}
        searchDeps={searchDepsOf(runningSearch({ phase: 'done' }))}
        focusPanel={focusPanel}
      />,
    )
    await waitFor(() => expect(searchSurface.get().round?.phase).toBe('done'))
    expect(document.querySelector('[data-novel-search-status]')).toBeNull()
  })

  it('读面抖动 → 泳道如实标「读数失联」，不把最后一帧当成现在', async () => {
    let reads = 0
    const readRound = vi.fn(async () => {
      reads += 1
      if (reads === 1) return runningSearch()
      throw new Error('网络抖动')
    })
    render(<NovelStatusOverlay deps={depsWith(null)} searchDeps={{ readRound, pollMs: 40 }} focusPanel={() => {}} />)
    await screen.findByText('搜索中「斗罗」')
    expect(await screen.findByText('读数失联，重试中')).toBeTruthy()
  })
})

describe('SettingsSection 让位（同一份任务只有一个轮询实例、一处呈现）', () => {
  it('书源管理区内不自带状态条——避免同一条数出现两个住址', async () => {
    const { container } = render(<SettingsSection deps={depsWith(runningImport)} />)
    await new Promise((r) => setTimeout(r, 20))
    expect(container.querySelector('[data-novel-status-bar]')).toBeNull()
    expect(container.querySelector('.novel-status-host')).toBeNull()
  })
})

/** 宿主壳层最小模型（照宿主契约）：侧栏选中哪个 id，main keyed 槽就渲染哪个面板；
 *  shell.overlay 常驻不随选中卸载。面板本体用「现场标记」代位——路由 → 视图的呈现归
 *  接线套件（`wiring-*`）的钉子，此处只裁一件事：用户被送到的现场在不在眼前。 */
function HostFrame({ panel, overlay }: { panel: Store<{ id: string }>; overlay: unknown }): ReactNode {
  const { id } = useStore(panel)
  const { route } = useStore(routeStore)
  return (
    <>
      {id === '@xrn1997/dsh-novel.panel' ? <div>小说现场：{route.name}</div> : <div>宿主界面：{id}</div>}
      {createElement(overlay as never)}
    </>
  )
}

describe('任务泳道 = 跨界面的「去现场」（小说面板不在前台也必须走得到）', () => {
  it('宿主别的界面上点「点此查看」→ 小说面板被带到前台、书源管理现场呈现在眼前', async () => {
    // 走 apply 注册的真实常驻层（生产接线），取数边界换成 fetch 桩（信封形状归 wire 契约）。
    // 按**路径**分流：常驻层现在盯两条槽（写任务 + 搜索轮次），桩若对每个路径都回同一份 job，
    // 搜索镜像就会把写任务读成「一轮搜索」（两份读数、两颗「点此查看」）。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: unknown) =>
          new Response(
            JSON.stringify({
              ok: true,
              value: { job: String(url).includes(ROUTES.searchJobStatus.path) ? null : runningProbe },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    )
    const host = fakeHost()
    apply(fakeCtx(host) as never)
    const overlay = host.registrations.find((r) => r.name === 'shell.overlay')?.component
    const panel = createStore<{ id: string }>({ id: 'plugins' })
    host.layout.selectPanel.mockImplementation((id: string | null) => panel.set({ id: id ?? 'conversation' }))
    navigate({ name: 'shelf' })
    render(<HostFrame panel={panel} overlay={overlay} />)
    fireEvent.click(await screen.findByText('点此查看 →'))
    expect(await screen.findByText('小说现场：sources')).toBeTruthy()
    expect(host.layout.selectPanel).toHaveBeenCalledWith('@xrn1997/dsh-novel.panel')
  })
})

/**
 * 状态层点任务泳道后的**消费半**：overlay 只把 running probe 喂进 `jobSurface`，`SettingsSection`
 * 消费「看任务卡」意图时，滚动必须落在**已经挂载**的卡片根节点上（不许靠一次性探针够着）。
 * jsdom 没有排版引擎，`scrollIntoView` 用替身量调用次数、落点与参数。
 */
describe('任务卡去现场（消费半：喂现场 → 消费意图 → 滚动）', () => {
  const cardIn = async (container: HTMLElement): Promise<HTMLElement> => {
    await waitFor(() => {
      expect(
        container.querySelector('[data-novel-run-card]'),
        'running probe 的任务卡未渲染——现场没被 overlay 喂进镜像？',
      ).not.toBeNull()
    })
    const card = container.querySelector('[data-novel-run-card]')
    if (card === null) throw new Error('waitFor 已判过，这里只为类型收窄')
    return card as HTMLElement
  }

  it("running probe + requestJobOpen('probe') → 卡片根节点滚动恰好一次（居中），意图取走即空", async () => {
    const deps = depsWith(runningProbe)
    render(<NovelStatusOverlay deps={deps} focusPanel={() => {}} />)
    const section = render(<SettingsSection deps={deps} />)
    const card = await cardIn(section.container)
    const into = vi.fn()
    card.scrollIntoView = into

    act(() => requestJobOpen('probe'))

    await waitFor(() => expect(into).toHaveBeenCalledTimes(1))
    expect(into.mock.instances[0], '滚动落点必须是卡片根节点').toBe(card)
    expect(into).toHaveBeenCalledWith({ block: 'center' })
    expect(takeJobOpen()).toBeNull()
  })

  it('在试跑子视图里点「点此查看」→ 先退回源列表、再滚到任务卡（恰好一次、居中）', async () => {
    const deps = depsWith(runningProbe, [probeRowSource])
    // 卡片随「退回列表」这一拍才挂载，scrollIntoView 在同一次 commit 的 effect 里就已被调用 ⇒
    // 替身必须先上原型（单卡赋值赶不上）；`mock.instances` 记 `this`，落点仍是卡片本身。
    const proto = Element.prototype as unknown as { scrollIntoView?: (arg?: unknown) => void }
    const originalInto = proto.scrollIntoView
    const into = vi.fn()
    proto.scrollIntoView = into
    try {
      render(<NovelStatusOverlay deps={deps} focusPanel={() => {}} />)
      const section = render(<SettingsSection deps={deps} />)
      fireEvent.click(await screen.findByLabelText('更多动作 示例源'))
      fireEvent.click(screen.getByRole('menuitem', { name: '试跑 trace' }))
      expect(await screen.findByRole('button', { name: '返回源列表' }), '没进试跑子视图').toBeTruthy()

      act(() => requestJobOpen('probe'))

      const card = await cardIn(section.container)
      await waitFor(() => expect(into).toHaveBeenCalledTimes(1))
      expect(into.mock.instances[0], '滚动落点必须是任务卡根节点').toBe(card)
      expect(into).toHaveBeenCalledWith({ block: 'center' })
      expect(screen.queryByRole('button', { name: '返回源列表' }), '意图到达后应已退回源列表、不在子视图里').toBeNull()
      expect(takeJobOpen()).toBeNull()
    } finally {
      if (originalInto === undefined) delete proto.scrollIntoView
      else proto.scrollIntoView = originalInto
    }
  })

  it("requestJobOpen('import') 打开导入弹层（运行中的导入任务从状态层回到弹层）", async () => {
    const deps = depsWith(runningImport)
    render(<NovelStatusOverlay deps={deps} focusPanel={() => {}} />)
    render(<SettingsSection deps={deps} />)

    act(() => requestJobOpen('import'))

    expect(await screen.findByText('导入书源'), '导入弹层没开 = 意图没被消费').toBeTruthy()
    expect(takeJobOpen()).toBeNull()
  })
})
