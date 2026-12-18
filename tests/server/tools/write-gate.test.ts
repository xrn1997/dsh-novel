import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '@dsh-novel/server/config.js'
import { createAgentGate, capabilityOf } from '@dsh-novel/server/tools/write-gate.js'
import { buildTools } from '@dsh-novel/server/tools/tools.js'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { must } from '../../support/fixture.js'

function setup() {
  const removeBook = vi.fn(async () => ({ removed: true }))
  const shelfList = vi.fn(() => [])
  const request = vi
    .fn<(input: { callId: string; displayReason: { zh: string } }) => Promise<string>>()
    .mockResolvedValue('allowed-once')
  const gate = createAgentGate(resolveConfig({ agentTools: 'always' }), () => ({ request }), vi.fn())
  const tools = buildTools({ removeBook, shelfList } as unknown as ReadingService, (tool, checkAction) =>
    gate.protect(tool, () => true, checkAction),
  )
  const byName = (name: string) =>
    must(
      tools.find((tool) => tool.name === name),
      name,
    )
  const shelf = byName('dshnovel_shelf')
  const exec = { agent: { id: 'a' }, signal: new AbortController().signal, callId: 'c' }
  const remove = () => shelf.execute({ action: 'remove', bookKey: 'local:a\nB' }, exec as never)
  return { removeBook, shelfList, request, gate, shelf, exec, remove, byName }
}
describe('Agent 执行授权', () => {
  it('按动作和来源判定，未知动作无授权项', () => {
    for (const [tool, actions] of Object.entries({
      shelf: {
        list: 'agentShelfRead',
        add: 'agentShelfWrite',
        save_progress: 'agentShelfWrite',
        remove: 'agentShelfRemove',
      },
      source: {
        list: 'agentSourceRead',
        probe: 'agentSourceProbe',
        remove: 'agentSourceRemove',
        enable: 'agentSourceToggle',
        disable: 'agentSourceToggle',
        'ai-enable': 'agentSourceAiToggle',
        'ai-disable': 'agentSourceAiToggle',
      },
    })) {
      for (const [action, key] of Object.entries(actions))
        expect(capabilityOf('dshnovel_' + tool, { action })).toBe(key)
      expect(capabilityOf('dshnovel_' + tool, { action: 'unexpected' })).toBeUndefined()
    }
    expect(capabilityOf('dshnovel_read', { sourceId: '__local__' })).toBe('agentLocalRead')
    expect(capabilityOf('dshnovel_read', { sourceId: 'online' })).toBe('agentRead')
    expect(capabilityOf('dshnovel_toc', { sourceId: '__local__' })).toBe('agentLocalRead')
    expect(capabilityOf('dshnovel_import_source', {})).toBe('agentImport')
  })
  it('无效目标与缺参在审批前拒绝，不会写入', async () => {
    const w = setup()
    for (const [name, input] of [
      ['dshnovel_shelf', { action: 'remove' }],
      ['dshnovel_shelf', { action: 'remove', bookKey: '   ' }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0 }],
      ['dshnovel_shelf', { action: 'unexpected' }],
      ['dshnovel_shelf', {}],
      ['dshnovel_source', { action: 'remove' }],
      ['dshnovel_source', { action: 123 }],
      ['dshnovel_source', { action: 'ai-enable', sourceId: '' }],
      ['dshnovel_read', { sourceId: '__local__', bookKey: 'a', chapterIndex: -1 }],
      ['dshnovel_read', { sourceId: 'online', bookKey: 'a', chapterIndex: -1 }],
      ['dshnovel_toc', { sourceId: '__local__' }],
      ['dshnovel_toc', { sourceId: 'online' }],
      ['dshnovel_search', { keyword: '   ' }],
      ['dshnovel_import_source', { sourceJson: '{bad' }],
      ['dshnovel_import_source', { sourceJson: '[]' }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0, offsetRatio: 2 }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0, offsetRatio: -0.1 }],
      ['dshnovel_shelf', { action: 'remove', bookKey: 'a', extra: true }],
    ] as const) {
      await expect(w.byName(name).execute(input, w.exec as never)).rejects.toMatchObject({ name: 'ToolArgsError' })
      expect(w.request, name).not.toHaveBeenCalled()
      expect(w.removeBook).not.toHaveBeenCalled()
    }
    await expect(w.shelf.execute(null, w.exec as never)).rejects.toMatchObject({ name: 'ToolArgsError' })
    await expect(w.shelf.execute([], w.exec as never)).rejects.toMatchObject({ name: 'ToolArgsError' })
  })
  it('审批等待期间调用方修改输入，不能把批准用于另一目标', async () => {
    const w = setup()
    const input = { action: 'remove', bookKey: 'first' }
    w.request.mockImplementationOnce(async () => {
      input.bookKey = 'second'
      return 'allowed-once'
    })
    await w.shelf.execute(input, w.exec as never)
    expect(w.request.mock.calls[0]?.[0].displayReason.zh).toContain('first')
    expect(w.removeBook).toHaveBeenCalledWith('first')
  })
  it('同一工具的查看可免审，移除每次审批，非一次性批准不执行', async () => {
    const w = setup()
    await w.shelf.execute({ action: 'list' }, w.exec as never)
    expect(w.request).not.toHaveBeenCalled()
    w.request.mockResolvedValueOnce('rejected')
    await expect(w.remove()).rejects.toThrow()
    expect(w.removeBook).not.toHaveBeenCalled()
    await w.remove()
    expect(w.request).toHaveBeenCalledTimes(2)
    expect(w.request.mock.calls[1]?.[0].callId).toBe('c')
    expect(w.request.mock.calls[1]?.[0].displayReason.zh).toContain('local:a B')
    expect(w.removeBook).toHaveBeenCalledOnce()
  })
  it('撤权使在途批准失效，缺少 Agent 身份的目录调用也拒绝', async () => {
    const w = setup()
    w.request.mockImplementationOnce(async () => {
      w.gate.invalidate()
      return 'allowed-once'
    })
    await expect(w.remove()).rejects.toThrow()
    expect(w.removeBook).not.toHaveBeenCalled()
    await expect(w.shelf.execute({ action: 'list' }, {} as never)).rejects.toThrow()
    expect(w.shelfList).not.toHaveBeenCalled()
  })
})
