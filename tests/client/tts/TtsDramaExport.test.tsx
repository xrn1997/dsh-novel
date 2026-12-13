// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { ROUTES, ttsDramaExportAudioUrl } from '@dsh-novel/shared/wire.js'
import type { TtsDramaExportView, TtsMode } from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend } from '../../../packages/client/src/app/api.js'
import { TtsDramaExport } from '../../../packages/client/src/tts/TtsDramaExport.js'

/**
 * 整章有声剧导出的设置卡入口：启动 / 进度 / 取消 / 下载四态。文案只出 `tts.export.*`，
 * 组件自己不发合成请求（合成全在 Node 半后台任务里）。
 */

vi.mock('../../../packages/client/src/app/api.js', () => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  apiUpload: vi.fn(),
  apiEventStream: vi.fn(),
  describeError: (error: unknown): string => (error instanceof Error ? error.message : String(error)),
}))

const apiGetMock = vi.mocked(apiGet)
const apiSendMock = vi.mocked(apiSend)

function viewOf(
  patch: Partial<Omit<TtsDramaExportView, 'phase' | 'downloadKey' | 'error' | 'errorCode' | 'finishedAt'>> &
    (
      | { phase?: 'running' }
      | { phase: 'done'; downloadKey: string }
      | { phase: 'failed'; error: string; errorCode: string }
    ) = {},
): TtsDramaExportView {
  const base = {
    id: patch.id ?? 'export-1',
    bookKey: patch.bookKey ?? 'book',
    chapterIndex: patch.chapterIndex ?? 0,
    engineId: patch.engineId ?? 'cordis:speechSynthesis',
    done: patch.done ?? 0,
    total: patch.total ?? 3,
    warnings: patch.warnings ?? [],
    startedAt: patch.startedAt ?? 1,
    ...(patch.fileName === undefined ? {} : { fileName: patch.fileName }),
    ...(patch.mediaType === undefined ? {} : { mediaType: patch.mediaType }),
    ...(patch.byteLength === undefined ? {} : { byteLength: patch.byteLength }),
  }
  if (patch.phase === 'done') return { ...base, phase: 'done', finishedAt: 2, downloadKey: patch.downloadKey }
  if (patch.phase === 'failed') {
    return { ...base, phase: 'failed', finishedAt: 2, error: patch.error, errorCode: patch.errorCode }
  }
  return { ...base, phase: 'running' }
}

function renderExport(over: { pollIntervalMs?: number; mode?: TtsMode | null } = {}): void {
  render(
    createElement(TtsDramaExport, {
      bookKey: 'book',
      chapterIndex: 0,
      engineId: 'cordis:speechSynthesis',
      voice: null,
      ...over,
    }),
  )
}

beforeEach(() => {
  apiGetMock.mockReset()
  apiSendMock.mockReset()
})
afterEach(() => {
  cleanup()
})

describe('TtsDramaExport · 启动与进度', () => {
  it('点击导出 → POST 启动体带书/章/引擎；进度行跟上，完成后出现下载链接', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf())
    apiGetMock.mockResolvedValue({
      job: viewOf({
        phase: 'done',
        done: 3,
        downloadKey: 'export-1',
        fileName: 'chapter-1.wav',
        mediaType: 'audio/wav',
        byteLength: 1234,
      }),
    })
    renderExport({ pollIntervalMs: 5 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    await waitFor(() => expect(apiSendMock).toHaveBeenCalledTimes(1))
    expect(apiSendMock.mock.calls[0]?.[0]).toMatchObject({ method: 'POST', path: ROUTES.ttsDramaExport.path })
    expect(apiSendMock.mock.calls[0]?.[1]).toMatchObject({
      bookKey: 'book',
      chapter: 0,
      engine: 'cordis:speechSynthesis',
    })

    expect(screen.getByText('已合成 0/3 片')).toBeTruthy()
    const link = await screen.findByRole('link', { name: '下载音频' })
    expect(link.getAttribute('href')).toBe(ttsDramaExportAudioUrl('export-1'))
    expect(link.getAttribute('download')).toBe('chapter-1.wav')
    expect(apiSendMock.mock.calls[0]?.[0]).toEqual(ROUTES.ttsDramaExport)
  })

  it('导出启动体带当前朗读模式：缺席会被服务端退回本书 preferredMode', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf())
    renderExport({ pollIntervalMs: 5, mode: 'single' })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    await waitFor(() => expect(apiSendMock).toHaveBeenCalledTimes(1))
    expect(apiSendMock.mock.calls[0]?.[1]).toMatchObject({ mode: 'single' })
  })

  it('运行中会持续轮询；取消成功后确实停止轮询', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf()).mockResolvedValueOnce({ cancelled: true })
    // 轮询拿到的始终是同一份运行中快照：这样才能证明「取消前在轮询、取消后不再轮询」
    apiGetMock.mockResolvedValue({ job: viewOf({ done: 1 }) })
    renderExport({ pollIntervalMs: 5 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    const cancel = await screen.findByRole('button', { name: '取消导出' })
    await waitFor(() => expect(apiGetMock.mock.calls.length, '取消前至少轮询过一次').toBeGreaterThanOrEqual(2))
    fireEvent.click(cancel)
    await waitFor(() => expect(apiSendMock).toHaveBeenCalledTimes(2))
    expect(apiSendMock.mock.calls[1]?.[0]).toEqual(ROUTES.ttsDramaExportCancel)
    expect(await screen.findByText('已取消导出')).toBeTruthy()

    const calls = apiGetMock.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(apiGetMock, '取消后不再轮询').toHaveBeenCalledTimes(calls)
  })

  it('启动失败：可行动原因上屏，不假装在跑', async () => {
    apiGetMock.mockResolvedValue({ job: null })
    apiSendMock.mockRejectedValueOnce(new Error('已有整章有声剧导出任务在运行'))
    renderExport()
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    expect(await screen.findByText('导出失败：已有整章有声剧导出任务在运行')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '取消导出' })).toBeNull()
  })

  it('完成但带告警：告警逐条列出，下载仍可用', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf({ total: 2 }))
    apiGetMock.mockResolvedValue({
      job: viewOf({
        phase: 'done',
        done: 2,
        total: 2,
        downloadKey: 'export-1',
        fileName: 'chapter-1.mp3',
        mediaType: 'audio/mpeg',
        byteLength: 99,
        warnings: ['第 2 片降级为旁白音色：voice rejected', 'MP3 拼接不插入编码静音帧：片间停顿 250ms 已省略'],
      }),
    })
    renderExport({ pollIntervalMs: 5 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    expect(await screen.findByText('第 2 片降级为旁白音色：voice rejected')).toBeTruthy()
    expect(screen.getByText('MP3 拼接不插入编码静音帧：片间停顿 250ms 已省略')).toBeTruthy()
    expect(screen.getByRole('link', { name: '下载音频' })).toBeTruthy()
  })

  it('设置卡重挂：挂载即读状态并接回运行中任务（进度与取消仍在）', async () => {
    apiGetMock.mockResolvedValue({ job: viewOf({ id: 'export-mounted', done: 1, total: 3 }) })
    renderExport({ pollIntervalMs: 10_000 })
    expect(await screen.findByText('已合成 1/3 片')).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消导出' })).toBeTruthy()
  })

  it('挂载时任务已完成（同书同章同引擎）→ 直接给下载链接', async () => {
    apiGetMock.mockResolvedValue({
      job: viewOf({ id: 'export-done', phase: 'done', done: 3, downloadKey: 'export-done', fileName: 'chapter-1.wav' }),
    })
    renderExport()
    const link = await screen.findByRole('link', { name: '下载音频' })
    expect(link.getAttribute('href')).toBe(ttsDramaExportAudioUrl('export-done'))
  })

  it('挂载时状态属于别的章 → 不冒充本章任务', async () => {
    apiGetMock.mockResolvedValue({ job: viewOf({ chapterIndex: 9, phase: 'running', done: 1 }) })
    renderExport({ pollIntervalMs: 10_000 })
    await waitFor(() => expect(apiGetMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: '取消导出' })).toBeNull()
    expect(screen.queryByText('已合成 1/3 片')).toBeNull()
  })

  it('服务端任务消失 → 停止轮询并把「运行中」收口成可行动原因', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf())
    apiGetMock.mockResolvedValueOnce({ job: null }).mockResolvedValueOnce({ job: null })
    renderExport({ pollIntervalMs: 5 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    expect(
      await screen.findByText('导出失败：服务端已没有这次导出任务（可能重启或任务被清理），请重新导出'),
    ).toBeTruthy()
    const calls = apiGetMock.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(apiGetMock, '任务不在后不再轮询').toHaveBeenCalledTimes(calls)
  })

  it('状态回执形状不认 → 按任务不在收口，不拿坏字段渲染', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf())
    apiGetMock.mockResolvedValueOnce({ job: null }).mockResolvedValueOnce({
      job: {
        id: 'bad',
        bookKey: 'book',
        chapterIndex: 0,
        engineId: 'cordis:speechSynthesis',
        phase: 'running',
        done: 0,
        total: 3,
      },
    })
    renderExport({ pollIntervalMs: 5 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    expect(await screen.findByText(/服务端已没有这次导出任务/)).toBeTruthy()
  })

  it('取消返回 cancelled:false（任务其实刚完成）→ 重取状态给出下载，不误报已取消', async () => {
    apiSendMock.mockResolvedValueOnce(viewOf({ id: 'export-race' })).mockResolvedValueOnce({ cancelled: false })
    apiGetMock.mockResolvedValueOnce({ job: null }).mockResolvedValueOnce({
      job: viewOf({ id: 'export-race', phase: 'done', done: 3, downloadKey: 'export-race', fileName: 'chapter-1.wav' }),
    })
    renderExport({ pollIntervalMs: 10_000 })
    fireEvent.click(screen.getByRole('button', { name: '导出本章有声剧' }))
    const cancel = await screen.findByRole('button', { name: '取消导出' })
    fireEvent.click(cancel)
    const link = await screen.findByRole('link', { name: '下载音频' })
    expect(link.getAttribute('href')).toBe(ttsDramaExportAudioUrl('export-race'))
    expect(screen.queryByText('已取消导出')).toBeNull()
  })

  it('browser:local 兜底引擎不渲染导出入口，也不轮询后端状态', () => {
    const view = render(
      createElement(TtsDramaExport, { bookKey: 'book', chapterIndex: 0, engineId: 'browser:local', voice: null }),
    )
    expect(view.container.firstChild).toBeNull()
    expect(apiGetMock).not.toHaveBeenCalled()
  })

  it('切章后立刻清理上一章的完成/报错状态，不把旧下载或报错带到新章', async () => {
    apiGetMock
      .mockResolvedValueOnce({
        job: viewOf({ chapterIndex: 0, phase: 'done', done: 3, downloadKey: 'export-ch0', fileName: 'ch0.wav' }),
      })
      .mockResolvedValueOnce({ job: null })
    const view = render(
      createElement(TtsDramaExport, {
        bookKey: 'book',
        chapterIndex: 0,
        engineId: 'cordis:speechSynthesis',
        voice: null,
        pollIntervalMs: 10_000,
      }),
    )
    expect(await screen.findByRole('link', { name: '下载音频' })).toBeTruthy()

    view.rerender(
      createElement(TtsDramaExport, {
        bookKey: 'book',
        chapterIndex: 1,
        engineId: 'cordis:speechSynthesis',
        voice: null,
        pollIntervalMs: 10_000,
      }),
    )
    await waitFor(() => expect(screen.queryByRole('link', { name: '下载音频' })).toBeNull())
    expect(screen.getByRole('button', { name: '导出本章有声剧' })).toBeTruthy()
  })
})
