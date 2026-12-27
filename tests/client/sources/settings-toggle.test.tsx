// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { rowAnchorOf, SourceList } from '../../../packages/client/src/sources/views/SettingsSourceList.js'
import { makeDeps } from '../fake-deps.js'
import type { FakeSettingsDeps, DepsOverrides } from '../fake-deps.js'
import { resetSourceListUi, UNGROUPED } from '../../../packages/client/src/sources/source-list.js'
import { pushError, pushOk, resetTransient, transientEntries } from '../../../packages/client/src/app/transient.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'
import { bodies, paramOps } from '@dsh-novel/shared/wire.js'
import { pick } from '../../support/fixture.js'

/**
 * 接线层交互测试：启停开关的「乐观翻转 → 在途 → 失败即刻回滚
 * → error 泳道挂行锚点」整条时序。这一族时序的坑是乐观态无人清零——开关会永久停在
 * 错误态；而视图若硬 import 真实现就驱动不了它，所以整条经 deps seam 注入假 adapter
 * （桩工厂统一到 tests/client/fake-deps.ts）。
 */

const src: SourcePublic = {
  id: 's1',
  name: '源A',
  baseUrl: 'https://a.com',
  enabled: true,
  aiSearch: false,
  groups: ['小说'],
  type: 'text',
  status: 'verified',
  importedAt: 0,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities: DEFAULT_CAPABILITIES,
}

const view = (deps: FakeSettingsDeps): ReactNode => (
  <SourceList sources={[src]} job={null} onChanged={() => {}} onProbe={() => {}} onImport={() => {}} deps={deps} />
)

const checked = (): string | null => screen.getByRole('switch').getAttribute('aria-checked')

beforeEach(() => {
  resetSourceListUi()
  resetTransient()
}) // 模块级现场一次复位
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetTransient()
})

/** 缺省 `pushError`/`pushOk` 是空 `vi.fn()`——真实瞬态层从未被写，`transientEntries()` 那条
 *  「在途不进泳道」的锁因此恒真（空断言）。这组替身**转发到真实模块**：调用数仍可断言，
 *  条目也真的落进 store，泳道读数与行内红边才是被测对象。 */
const realTransient = () => ({ pushError: vi.fn(pushError), pushOk: vi.fn(pushOk) })

describe('SourceList 启停开关接线（deps seam 驱动）', () => {
  it('滚出可视区仍保留失败行的定位锚点和未提交的权限草稿', async () => {
    type Notify = (
      entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting' | 'boundingClientRect'>[],
    ) => void
    const observers = new Map<Element, Notify>()
    class Observer {
      readonly notify: Notify
      constructor(notify: Notify) {
        this.notify = notify
      }
      observe(target: Element) {
        observers.set(target, this.notify)
      }
      unobserve(target: Element) {
        observers.delete(target)
      }
      disconnect() {
        observers.clear()
      }
    }
    vi.stubGlobal('IntersectionObserver', Observer)
    const scroll = (isIntersecting: boolean) =>
      act(() => {
        for (const [target, notify] of observers) {
          notify([{ target, isIntersecting, boundingClientRect: target.getBoundingClientRect() }])
        }
      })
    const sources = Array.from({ length: 65 }, (_, i) => ({ ...src, id: `s${i}`, name: `源${i}` }))
    const deps = makeDeps({ apiSend: vi.fn().mockRejectedValue(new Error('boom')), ...realTransient() })
    render(
      <SourceList
        sources={sources}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={deps}
      />,
    )
    scroll(true)
    fireEvent.click(screen.getByRole('switch', { name: '停用 源25' }))
    await waitFor(() => expect(deps.pushError).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByLabelText('更多动作 源45'))
    fireEvent.click(screen.getByRole('menuitem', { name: /权限/ }))
    fireEvent.click(screen.getByLabelText('允许启动浏览器（WebView）'))
    scroll(false)
    expect(document.querySelector(rowAnchorOf('s25'))?.getAttribute('data-novel-source-error')).toBe('true')
    scroll(true)
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(true)
  })

  it('rowAnchorOf：行锚点选择器与行内 data 属性同源（错误条「定位 →」与行内红边共用）', () => {
    expect(rowAnchorOf('x9')).toBe('[data-novel-source-row="x9"]')
  })

  it('成功路径：点击即乐观翻转（请求未回已是新态），回包后保持且静默', async () => {
    let resolveSend: (v: unknown) => void = () => {
      /* replaced below */
    }
    const deps = makeDeps({
      apiSend: vi.fn(
        () =>
          new Promise((res) => {
            resolveSend = res
          }),
      ),
      ...realTransient(),
    })
    render(view(deps))
    expect(checked()).toBe('true') // 初始：已启用（按钮语义=停用）

    fireEvent.click(screen.getByRole('switch', { name: '停用 源A', checked: true }))
    expect(checked()).toBe('false') // 乐观翻转：请求还没回，展示已切

    resolveSend({})
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('switch', { name: '启用 源A', checked: false })).toBeTruthy())
    expect(deps.pushError).not.toHaveBeenCalled() // 成功静默：开关翻转本身即反馈
    expect(deps.pushOk).not.toHaveBeenCalled()
    expect(transientEntries()).toEqual([]) // 真 store 里也没有回执条
  })

  it('失败路径：即刻回滚到服务端原态 + error 泳道挂行锚点', async () => {
    const deps = makeDeps({
      apiSend: vi.fn(() => Promise.reject(new Error('boom'))),
      ...realTransient(),
    })
    render(view(deps))
    expect(checked()).toBe('true')

    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => expect(deps.pushError).toHaveBeenCalledTimes(1))

    expect(checked()).toBe('true') // 回滚：不许永久停在错误的乐观态
    // 假依赖束把上报口声明成 `Mock`（参数面是 any）：用例在这里判形一次，之后就是有名字的字符串
    const [label, anchor] = pick(deps.pushError.mock.calls, 0) as [message: string, anchor: string]
    expect(label).toContain('启停失败')
    expect(label).toContain('boom')
    expect(anchor).toBe('[data-novel-source-row="s1"]') // 全局条「定位 →」与行内红边共用的选择器
    expect(document.querySelector(anchor)?.getAttribute('data-novel-source-row')).toBe('s1')
    // 真瞬态层读数：只有那一枚 error（带行锚点），没有多余条目
    const entries = transientEntries()
    expect(entries).toHaveLength(1)
    expect(pick(entries, 0).kind).toBe('error')
    expect(pick(entries, 0).label).toContain('启停失败')
    expect(pick(entries, 0).anchor).toBe('[data-novel-source-row="s1"]')
    // 行内红边由同一个真实 store 驱动（错误条与行内装饰不是两套判据）
    await waitFor(() => {
      expect(document.querySelector(anchor)?.getAttribute('data-novel-source-error')).toBe('true')
    })
  })

  it('在途不进瞬态泳道（闪烁回归锁：秒级操作零占用，在途只有行内装饰）', async () => {
    let settle: (v: unknown) => void = () => {
      /* replaced below */
    }
    const deps = makeDeps({
      apiSend: vi.fn(
        () =>
          new Promise((res) => {
            settle = res
          }),
      ),
      ...realTransient(),
    })
    render(view(deps))
    fireEvent.click(screen.getByRole('switch'))
    // 请求在途：真瞬态层里没有任何条目，也没有错误（空断言靠的是真 store，不是空桩）
    expect(transientEntries()).toEqual([])
    expect(deps.pushError).not.toHaveBeenCalled()
    expect(screen.queryByRole('progressbar')).toBeNull()
    settle({})
    await waitFor(() => expect(checked()).toBe('false'))
    expect(transientEntries()).toEqual([]) // 成功静默，不在真 store 里补条
  })

  it('乐观值随服务端值让位：reload 落地即以服务端为准（粘滞乐观态不许顶住显示）', async () => {
    // 乐观值必须随服务端值让位：另一入口（selbar 批量停用 / AI 工具）改了服务端后，
    // reload 落地即以服务端为准，残留的 optimistic 不得顶住显示（key={s.id} 稳定，SourceRow 跨 reload 存活）。
    const deps = makeDeps() // apiSend 缺省成功
    const off: SourcePublic = { ...src, enabled: false }
    const panel = (sources: SourcePublic[]): ReactNode => (
      <SourceList
        sources={sources}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={deps}
      />
    )
    const { rerender } = render(panel([off]))
    expect(checked()).toBe('false') // 初始：停用

    fireEvent.click(screen.getByRole('switch'))
    expect(checked()).toBe('true') // 乐观翻转：请求未回已是新态
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))

    rerender(panel([{ ...off, enabled: true }])) // reload 落地：服务端确认新态
    await waitFor(() => expect(checked()).toBe('true'))

    rerender(panel([{ ...off, enabled: false }])) // 另一入口在服务端停用了它 → reload 再落地
    await waitFor(() => expect(checked()).toBe('false')) // 行跟随服务端，不被残留乐观值顶住
  })
})

describe('SourceList AI 搜索勾选接线（与启停正交：只改工具面参与集）', () => {
  /** 行内 AI 控制是原生 checkbox；aria-label 随勾选/停用态换，名字仍是唯一入口。
   *  默认视图里 checkbox 只有这一枚（编辑态的「选择」复选框只在编辑模式出现）。 */
  const aiCheck = (name: string): HTMLInputElement => screen.getByRole<HTMLInputElement>('checkbox', { name })

  it('点击即乐观翻转，请求带 aiSearch；成功静默', async () => {
    let resolveSend: (v: unknown) => void = () => {
      /* replaced below */
    }
    const deps = makeDeps({
      apiSend: vi.fn(
        () =>
          new Promise((res) => {
            resolveSend = res
          }),
      ),
      ...realTransient(),
    })
    render(view(deps))
    const off = aiCheck('加入 AI 搜索 源A')
    expect(off.checked).toBe(false)
    fireEvent.click(off)
    // 乐观翻转：请求未回已换成「移出」语义
    expect(aiCheck('移出 AI 搜索 源A').checked).toBe(true)
    expect(deps.apiSend).toHaveBeenCalledWith(paramOps.sourceAiSearch.at('s1'), bodies.aiSearch(true))
    resolveSend({})
    await waitFor(() => expect(deps.pushError).not.toHaveBeenCalled())
    expect(aiCheck('移出 AI 搜索 源A').checked).toBe(true)
    expect(transientEntries()).toEqual([]) // 成功静默：勾翻转本身即反馈
  })

  it('失败：即刻回滚 + error 泳道挂行锚点', async () => {
    const deps = makeDeps({
      apiSend: vi.fn(() => Promise.reject(new Error('boom'))),
      ...realTransient(),
    })
    render(view(deps))
    fireEvent.click(aiCheck('加入 AI 搜索 源A'))
    await waitFor(() => expect(deps.pushError).toHaveBeenCalledTimes(1))
    expect(aiCheck('加入 AI 搜索 源A').checked).toBe(false)
    const [label, anchor] = pick(deps.pushError.mock.calls, 0) as [message: string, anchor: string]
    expect(label).toContain('AI 搜索标记失败')
    expect(label).toContain('boom')
    expect(anchor).toBe('[data-novel-source-row="s1"]')
  })

  it('未标记 + 停用：勾仍可点，但停用源的勾不冒充「已加入」', () => {
    const off: SourcePublic = { ...src, enabled: false }
    render(
      <SourceList
        sources={[off]}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={makeDeps()}
      />,
    )
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
    expect(aiCheck('加入 AI 搜索 源A').checked).toBe(false)
  })

  it('停用 + 已标记：告知标记会保留，仍可预标记；点击请求 aiSearch:false', async () => {
    const deps = makeDeps({ apiSend: vi.fn(() => Promise.resolve({})) })
    const offMarked: SourcePublic = { ...src, enabled: false, aiSearch: true }
    render(
      <SourceList
        sources={[offMarked]}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={deps}
      />,
    )
    const check = aiCheck('移出 AI 搜索（源已停用） 源A')
    expect(check.checked).toBe(true)
    expect(screen.getByTitle(/标记会保留/)).toBeTruthy()
    expect(check.disabled).toBe(false)
    fireEvent.click(check)
    expect(aiCheck('加入 AI 搜索 源A').checked).toBe(false)
    await waitFor(() =>
      expect(deps.apiSend).toHaveBeenCalledWith(paramOps.sourceAiSearch.at('s1'), bodies.aiSearch(false)),
    )
  })
})

/** 停用 ≠ 免验（用户裁定）：停用只摘掉「参与聚合搜索」这一件事——行内验证入口
 *  按状态出，不随 enabled 消失，否则停用源点不动单源验证，却照样出现在待办收件箱的
 *  批量重验 id 集里，两个入口口径打架。 */
describe('SourceList 行内验证入口与启停正交（编排收进 jobs.ts 领域动作）', () => {
  const panel = (
    over: Partial<SourcePublic>,
    depsOver: DepsOverrides = {},
  ): {
    node: ReactNode
    deps: FakeSettingsDeps
    onChanged: ReturnType<typeof vi.fn>
  } => {
    const deps = makeDeps(depsOver)
    const onChanged = vi.fn()
    const node = (
      <SourceList
        sources={[{ ...src, ...over }]}
        job={null}
        onChanged={onChanged}
        onProbe={() => {}}
        onImport={() => {}}
        deps={deps}
      />
    )
    return { node, deps, onChanged }
  }

  /** 行内动作已收进「⋯」：验证/重验、试跑、登录态、删除都从菜单进 */
  const openRowMenu = (name = '源A'): void => {
    fireEvent.click(screen.getByLabelText(`更多动作 ${name}`))
  }

  it('停用 + 未验证 → 菜单仍有「验证」，点击只验这一源；提交成功不就地重取源列表', async () => {
    const { node, deps, onChanged } = panel({ enabled: false, status: 'unverified' })
    render(node)
    openRowMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '验证' }))
    await waitFor(() => expect(deps.startBatchProbeJob).toHaveBeenCalledWith(['s1']))
    // 验证起任务 → 读任务：命中任务的出口是 refreshJob，不走 onChanged（后者属改源的口径，
    // 与待办/批量入口一致）；提交成功后「催任务读面」这条钉在 jobs-verify.test.ts
    // （缺省 refresh = refreshJob → 轮询立刻重拉）。
    await new Promise((r) => setTimeout(r, 20))
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('行内验证失败 → 与其余入口同一份反馈文案「启动验证失败：…」（文案单点）', async () => {
    const { node, deps } = panel(
      { status: 'unverified' },
      {
        startBatchProbeJob: vi.fn(async () => {
          throw new Error('boom')
        }),
      },
    )
    render(node)
    openRowMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '验证' }))
    await waitFor(() => expect(deps.pushError).toHaveBeenCalledTimes(1))
    expect(String(pick(pick(deps.pushError.mock.calls, 0), 0))).toContain('启动验证失败')
    expect(String(pick(pick(deps.pushError.mock.calls, 0), 0))).toContain('boom')
  })

  it('停用 + 坏源 → 菜单仍有「重验」（异常还在，停用不是免验理由）', () => {
    render(panel({ enabled: false, status: 'broken' }).node)
    openRowMenu()
    expect(screen.getByRole('menuitem', { name: '重验' })).toBeTruthy()
  })

  it('已验证源仍有「重验」菜单项（重验不是异常态专属；单源复查不必走批量）', () => {
    render(panel({ enabled: false, status: 'verified' }).node)
    openRowMenu()
    expect(screen.getByRole('menuitem', { name: '重验' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: '验证' })).toBeNull()
  })

  it('review 源的行内「重验」走显式单源探针（批量验证按复核退避会跳过，不能是死按钮）；落定后重取源列表', async () => {
    const { node, deps, onChanged } = panel({ status: 'review' })
    render(node)
    openRowMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '重验' }))
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledWith(paramOps.sourceProbe.at('s1')))
    expect(deps.startBatchProbeJob).not.toHaveBeenCalled()
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1)) // 单源探针不经任务，自己重取列表
  })

  it('非 review 源的行内「重验」仍提交批量验证任务（同一领域动作，不走单源探针）', async () => {
    const { node, deps } = panel({ status: 'broken' })
    render(node)
    openRowMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '重验' }))
    await waitFor(() => expect(deps.startBatchProbeJob).toHaveBeenCalledWith(['s1']))
    expect(deps.apiSend).not.toHaveBeenCalled()
  })
})

/** 分组下拉「未分组」伪选项：无分组源不属于任何真实组——没有这个入口就定位不到 */
describe('SourceList 分组下拉「未分组」伪选项', () => {
  const ungrouped: SourcePublic = { ...src, id: 's2', name: '源B', baseUrl: 'https://b.com', groups: [] }
  const renderWith = (sources: SourcePublic[]): HTMLSelectElement => {
    render(
      <SourceList
        sources={sources}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={makeDeps()}
      />,
    )
    return screen.getByLabelText<HTMLSelectElement>('按分组过滤')
  }

  it('有无分组源 → 出现「未分组（n）」选项；选中后只显示无分组源', () => {
    const sel = renderWith([src, ungrouped])
    expect([...sel.options].find((o) => o.value === UNGROUPED)?.textContent).toBe('未分组（1）')

    fireEvent.change(sel, { target: { value: UNGROUPED } })
    expect(screen.getByText('源B')).toBeTruthy() // 无分组源入选
    expect(screen.queryByText('源A')).toBeNull() // 有分组源被排除
  })

  it('计数为 0 → 不渲染该选项（不添噪声）', () => {
    const sel = renderWith([src])
    expect([...sel.options].some((o) => o.value === UNGROUPED)).toBe(false)
  })
})
