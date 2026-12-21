// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement, Fragment } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { NovelStatusOverlay } from '../../../packages/client/src/app/views/NovelStatusOverlay.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetJobSurface } from '../../../packages/client/src/app/jobs.js'
import { resetTransient } from '../../../packages/client/src/app/transient.js'
import { resetSourceInboxUi } from '../../../packages/client/src/sources/source-inbox-ui.js'
import { resetSourceListUi } from '../../../packages/client/src/sources/source-list.js'
import { resetSearchSurface } from '../../../packages/client/src/search/search-surface.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import type { JobState, SourceCapabilities, SourcePublic } from '@dsh-novel/shared/wire.js'
import { must } from '../../support/fixture.js'

/**
 * 面板级集成（只拦网络边界）：书源管理 tab 的整条用户线——导入 → 列表出现 → 改权限并保存 →
 * 行内启停 → 验证任务跑到终态 → 删除。渲染的是 `NovelView`（整块面板）加上宿主 `shell.overlay`
 * 位置的常驻状态层：轮询单实例本来就在常驻层（`useJobPolling`），任务终态与成功/失败回执都只在
 * 那一层可见——不把它一起挂上，测到的就是一棵生产里不存在的树。
 *
 * 断言面一律是屏幕可见结果：行的有无、开关的 aria-label、状态徽章、状态条泳道。内部 store 只做
 * 用例间的复位，不作断言。
 */

const baseSource = (over: Partial<SourcePublic> & { id: string; name: string }): SourcePublic => ({
  baseUrl: 'https://source.example',
  enabled: true,
  aiSearch: false,
  groups: [],
  type: 'text',
  status: 'unverified',
  importedAt: 0,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities: DEFAULT_CAPABILITIES,
  ...over,
})

const baseJob = (over: Partial<JobState> & Pick<JobState, 'id' | 'kind' | 'phase'>): JobState => ({
  total: 1,
  done: 1,
  stopRequested: false,
  cancelled: false,
  counts: { ok: 1, failed: 0, dupSkipped: 0, replaced: 0, review: 0 },
  issues: [],
  fileErrors: [],
  startedAt: 0,
  ...over,
})

const ok = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
const envelopeError = (message: string): Response =>
  new Response(JSON.stringify({ ok: false, error: { code: 'ReadFailed', message } }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  })

/** RequestInfo 三形态 → URL 串；直接 String() 会把 Request 变 `[object Object]`。 */
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** 写体里的 ids：服务端读面只认字符串数组，坏形状按空集（用例自己造的 body，不蒙）。 */
/** 写体 → JSON：本仓客户端只发字符串 body；其它形态如实当没有（假服务端不为用例造不出的形状作保）。 */
const bodyOf = (init?: RequestInit): unknown => {
  const raw: unknown = init?.body
  return typeof raw === 'string' ? JSON.parse(raw) : undefined
}

const idsOf = (body: unknown): string[] => {
  const raw = asRecord(body).ids
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []
}

/** 假服务端：内存里的源清单 + 单任务槽。写口落地后 GET 读面才回得出新值——界面必须重新取数才跟上。 */
interface SourcesServer {
  sources: SourcePublic[]
  job: JobState | null
  importNames: string[]
  enabledWrites: Array<{ id: string; enabled: boolean }>
  capabilityWrites: Array<{ id: string; patch: Record<string, unknown> }>
  probeWrites: string[][]
  deleteWrites: string[][]
  /** 探针 POST 之后的第几拍状态读面：第一拍回 running（运行卡可见），第二拍才落终态。 */
  probePolls: number
}

function installServer(options: { sourcesReadFailure?: string } = {}): SourcesServer {
  const server: SourcesServer = {
    sources: [baseSource({ id: 's-old', name: '老源', status: 'verified', baseUrl: 'https://old.example' })],
    job: null,
    importNames: [],
    enabledWrites: [],
    capabilityWrites: [],
    probeWrites: [],
    deleteWrites: [],
    probePolls: 0,
  }
  let sourcesReadPending = options.sourcesReadFailure
  /** 探针任务的状态读面：POST 之后的第一拍仍是 running（运行泳道可见），第二拍服务端把源验成可用。 */
  const advanceProbe = (): void => {
    if (server.job?.kind !== 'batch-probe' || server.job.phase !== 'running') return
    server.probePolls += 1
    if (server.probePolls < 2) return
    server.sources = server.sources.map((s) => (s.id === 's-new' ? { ...s, status: 'verified' } : s))
    server.job = baseJob({ id: 'prb1', kind: 'batch-probe', phase: 'done', total: 1, done: 1 })
  }
  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input)
    const method = init?.method ?? 'GET'
    const path = new URL(url, 'http://novel.test').pathname.replace('/novel-api/', '')
    const segments = path.split('/')
    const body = bodyOf(init)

    if (path === 'sources' && method === 'GET') {
      if (sourcesReadPending !== undefined) {
        const message = sourcesReadPending
        sourcesReadPending = undefined
        return envelopeError(message)
      }
      return ok(server.sources.map((s) => ({ ...s })))
    }
    if (path === 'sources/job-status') {
      advanceProbe()
      return ok({ job: server.job })
    }
    // 常驻状态层还盯着搜索读槽：这一层不关心它，如实回「没有轮次」。
    if (path === 'search/job-status') return ok({ job: null })
    if (path === 'sources/import' && method === 'POST') {
      const files = asRecord(body).files
      const names = Array.isArray(files) ? files.map((f) => String(asRecord(f).name)) : []
      server.importNames = names
      server.sources = [
        ...server.sources,
        baseSource({ id: 's-new', name: '新导入源', baseUrl: 'https://new.example', status: 'unverified' }),
      ]
      server.job = baseJob({ id: 'imp1', kind: 'import', phase: 'done' })
      return ok({ jobId: 'imp1' })
    }
    if (path === 'sources/batch-probe' && method === 'POST') {
      const ids = idsOf(body)
      server.probeWrites.push(ids)
      server.probePolls = 0
      server.job = baseJob({
        id: 'prb1',
        kind: 'batch-probe',
        phase: 'running',
        total: ids.length,
        done: 0,
        counts: { ok: 0, failed: 0, dupSkipped: 0, replaced: 0, review: 0 },
      })
      return ok({ jobId: 'prb1' })
    }
    if (path === 'sources/batch-delete' && method === 'POST') {
      const ids = idsOf(body)
      server.deleteWrites.push(ids)
      server.sources = server.sources.filter((s) => !ids.includes(s.id))
      return ok({ removed: ids.length })
    }
    if (segments[0] === 'sources' && segments.length === 3 && segments[2] === 'enabled' && method === 'POST') {
      const id = must(segments[1], '启停路由的源 id')
      const enabled = asRecord(body).enabled === true
      server.enabledWrites.push({ id, enabled })
      server.sources = server.sources.map((s) => (s.id === id ? { ...s, enabled } : s))
      return ok({ enabled })
    }
    if (segments[0] === 'sources' && segments.length === 3 && segments[2] === 'capabilities' && method === 'POST') {
      const id = must(segments[1], '权限路由的源 id')
      const patch = asRecord(body)
      server.capabilityWrites.push({ id, patch })
      let next: SourceCapabilities = DEFAULT_CAPABILITIES
      server.sources = server.sources.map((s) => {
        if (s.id !== id) return s
        next = { ...s.capabilities, ...patch }
        return { ...s, capabilities: next }
      })
      return ok(next)
    }
    throw new Error(`未预期的请求：${method} ${url}`)
  }
  vi.stubGlobal('fetch', vi.fn(handle))
  return server
}

/** 整块面板 + 宿主常驻状态层（生产里两处同批挂载）。 */
const renderPanel = (): ReturnType<typeof render> =>
  render(
    createElement(
      Fragment,
      null,
      createElement(NovelView),
      createElement(NovelStatusOverlay, {
        focusPanel: () => {
          /* 假宿主：不带面板到前台 */
        },
      }),
    ),
  )

beforeEach(() => {
  resetJobSurface()
  resetTransient()
  resetSourceInboxUi()
  resetSourceListUi()
  resetSearchSurface()
  resetPanelShelf()
  routeStore.set({ route: { name: 'shelf' } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  navigate({ name: 'shelf' })
})

const rowOf = (id: string): HTMLElement =>
  must(document.querySelector<HTMLElement>(`[data-novel-source-row="${id}"]`), `源行 ${id}`)

describe('面板级书源链路（真实 api 层 + fetch 边界）', () => {
  it('导入 → 改权限保存 → 启停 → 验证终态 → 删除：每一步都落在屏幕上', async () => {
    const server = installServer()
    renderPanel()

    // ① 进「书源管理」tab：已有的源从读面来
    fireEvent.click(await screen.findByRole('button', { name: '书源管理' }))
    await screen.findByText('老源')

    // ② 导入：弹层 → 选文件 → 任务落地后列表出现新源（导入弹层提交后即关，结果经任务终态回流）
    fireEvent.click(screen.getByRole('button', { name: '＋ 导入书源' }))
    const fileInput = must(document.querySelector('input[type="file"]'), '导入弹层的文件输入')
    const file = new File(
      [JSON.stringify([{ bookSourceName: '新导入源', bookSourceUrl: 'https://new.example' }])],
      'new-source.json',
      {
        type: 'application/json',
      },
    )
    fireEvent.change(fileInput, { target: { files: [file] } })
    // 任务终态回流后列表重新取数：行按 id 出现（名字同时出现在待办卡与行里，故按行定位）。
    await waitFor(() => expect(document.querySelector('[data-novel-source-row="s-new"]')).not.toBeNull())
    expect(server.importNames).toEqual(['new-source.json'])

    // ③ 编辑保存：行内「⋯ → 权限…」改授权位并保存，成功回执出现在常驻状态条
    fireEvent.click(screen.getByRole('button', { name: '更多动作 新导入源' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '权限…' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '允许访问局域网' }))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    await waitFor(() => expect(server.capabilityWrites).toEqual([{ id: 's-new', patch: { net: 'private' } }]))
    expect(await screen.findByText(/已保存权限/)).toBeTruthy()

    // ④ 启停：行内开关翻转，服务端写口落地后开关的可访问名跟着换向
    fireEvent.click(screen.getByRole('switch', { name: '停用 新导入源' }))
    await waitFor(() => expect(server.enabledWrites).toEqual([{ id: 's-new', enabled: false }]))
    await screen.findByRole('switch', { name: '启用 新导入源' })

    // ⑤ 探针任务：先看见在跑（常驻状态条的泳道），终态落地后行内状态徽章改成「可用」
    fireEvent.click(screen.getByRole('button', { name: '更多动作 新导入源' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '验证' }))
    await waitFor(() => expect(server.probeWrites).toEqual([['s-new']]))
    await waitFor(
      () => {
        expect(document.querySelector('[data-novel-job-status]'), '任务运行泳道未出现').not.toBeNull()
      },
      { timeout: 3000 },
    )
    await waitFor(
      () => {
        expect(within(rowOf('s-new')).getByText('可用')).toBeTruthy()
      },
      { timeout: 4000 },
    )
    expect(document.querySelector('[data-novel-job-status]'), '终态后运行泳道应撤掉').toBeNull()

    // ⑥ 删除：统一模态二次确认 → 行消失，服务端收到的是这一枚 id
    fireEvent.click(screen.getByRole('button', { name: '更多动作 新导入源' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }))
    fireEvent.click(await screen.findByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(document.querySelector('[data-novel-source-row="s-new"]')).toBeNull())
    expect(server.deleteWrites).toEqual([['s-new']])
    expect(await screen.findByText(/已删除 1 个源/)).toBeTruthy()
  }, 20_000)

  it('漏掉导入终帧：历史缓存只留终态，陈旧的运行帧不挡住新导入', async () => {
    const server = installServer()
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: '书源管理' }))
    await screen.findByText('老源')
    fireEvent.click(screen.getByRole('button', { name: '＋ 导入书源' }))
    // 弹层开着时导入起跑：常驻轮询把运行帧送进来，弹层里变成运行卡（带停止钮）
    server.job = baseJob({ id: 'imp-old', kind: 'import', phase: 'running', total: 5, done: 1 })
    await screen.findByRole('button', { name: '停止任务' }, { timeout: 4000 })

    // 两次轮询之间导入结束、任务槽又被验证结果顶掉：客户端的下一拍只读到「验证已完成」
    server.job = baseJob({ id: 'prb-new', kind: 'batch-probe', phase: 'done', total: 1, done: 1 })
    await waitFor(
      () => {
        expect(screen.queryByRole('button', { name: '停止任务' }), '陈旧的运行卡应撤掉').toBeNull()
      },
      { timeout: 4000 },
    )
    expect(await screen.findByText(/选择或拖入 legado 书源文件/)).toBeTruthy() // 拖放区回来：新导入不被堵

    // 可以立刻发起新导入
    const input = must(document.querySelector('input[type="file"]'), '导入弹层的文件输入')
    const file = new File(['[{"bookSourceName":"再导入","bookSourceUrl":"https://again.example"}]'], 'again.json', {
      type: 'application/json',
    })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(server.importNames).toEqual(['again.json']))
  }, 15_000)

  it('源列表读面失败：显式说失败，不折成「还没有书源」的空态，导入入口照样可达', async () => {
    installServer({ sourcesReadFailure: 'boom' })
    routeStore.set({ route: { name: 'sources' } })
    render(createElement(NovelView, null))

    await screen.findByText(/源列表加载失败：boom/)
    expect(screen.queryByText(/还没有书源/)).toBeNull() // 读失败 ≠ 空表
    expect(screen.getByRole('button', { name: '＋ 导入书源' })).toBeTruthy()
  }, 15_000)
})
