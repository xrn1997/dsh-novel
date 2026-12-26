// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { useSearchLanding } from '../../../packages/client/src/search/search-landing.js'
import type { AddAllReceipt, RowRef } from '../../../packages/client/src/search/search-view-model.js'
import { paramOps, type SearchHit, type ShelfBook } from '@dsh-novel/shared/wire.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { deferred } from '../../support/async.js'

/**
 * 搜索落架缝：落架现场与两条加架入口的排队都住在 `useSearchLanding`，`SearchView` 只做接线。
 * 仅替换网络写口，走真实的 `addShelfSeat`，
 * 只钉状态与顺序：落成的架位进本轮账、整本只补没落过的行、零加成不报成功、在途读数逐本记。
 * 「账住在行之上、收起再展开不洗掉」与回执的措辞/通道都不在这一层——那要真的整页折叠才证得出，
 * 归 `tests/client/wiring-search.test.tsx`（「收起再展开：已在架的行仍显示已在书架」那一条）。
 */

function hit(partial: Partial<SearchHit> & { title: string }): SearchHit {
  return {
    author: null,
    url: null,
    coverUrl: null,
    intro: null,
    lastChapterName: null,
    kind: null,
    wordCount: null,
    ...partial,
  }
}
const row = (url: string | null, sourceId = 's1'): RowRef => ({ sourceId, hit: hit({ title: 'a', url }) })

beforeEach(resetPanelShelf)

describe('useSearchLanding', () => {
  it('落成的架位进本轮账：同址两条 hit 都认得，写口只发过一发', async () => {
    const apiSend = vi.fn().mockResolvedValue(shelfEntry({ bookKey: 'u1' }))
    const { result } = renderHook(() => useSearchLanding({ apiSend }))
    await act(async () => {
      await result.current.add(row('u1'))
    })
    expect(result.current.isLanded(hit({ title: 'a', url: 'u1' }))).toBe(true)
    expect(result.current.isLanded(hit({ title: '同一本', url: 'u1' }))).toBe(true)
    expect(apiSend).toHaveBeenCalledTimes(1)
  })

  it('整本一发一行：逐行幂等 PUT，回执按架位分三笔（新落 / 仍缺 / 无地址）', async () => {
    const apiSend = vi
      .fn()
      .mockResolvedValueOnce(shelfEntry({ bookKey: 'u1' }))
      .mockResolvedValueOnce(shelfEntry({ bookKey: 'u1', sourceId: 's2' }))
      .mockRejectedValue(new Error('nope'))
    const rows = [row('u1'), row('u1', 's2'), row('u2'), row(null)]
    const { result } = renderHook(() => useSearchLanding({ apiSend }))
    let receipt: AddAllReceipt | undefined
    await act(async () => {
      receipt = await result.current.addAll('b1', rows)
    })
    expect(receipt).toEqual({ newly: ['u1'], stillMissing: 1, noAddress: 1 })
    // 同址两行各发一发幂等 PUT（`wiring-search` 的「同一家同一地址」
    // 与「两家源给同一个地址」两条各钉着两发）；`newly` 按架位去重，不数 PUT。
    expect(apiSend).toHaveBeenCalledTimes(3)
  })

  it('先单加一条再点都加架：只补本轮没落过的那条，落过的不重发', async () => {
    const apiSend = vi
      .fn()
      .mockResolvedValueOnce(shelfEntry({ bookKey: 'u1' }))
      .mockResolvedValueOnce(shelfEntry({ bookKey: 'u2' }))
    const { result } = renderHook(() => useSearchLanding({ apiSend }))
    await act(async () => {
      await result.current.add(row('u1'))
    })
    let receipt: AddAllReceipt | undefined
    await act(async () => {
      receipt = await result.current.addAll('b1', [row('u1'), row('u2')])
    })
    expect(apiSend.mock.calls).toEqual([
      [paramOps.shelfPut.at('u1'), expect.anything()],
      [paramOps.shelfPut.at('u2'), expect.anything()],
    ])
    expect(receipt).toEqual({ newly: ['u2'], stillMissing: 0, noAddress: 0 })
  })

  it('零加成不给成功回执：整行都没落成时 newly 空、仍缺照数', async () => {
    const apiSend = vi.fn().mockRejectedValue(new Error('nope'))
    const { result } = renderHook(() => useSearchLanding({ apiSend }))
    let receipt: AddAllReceipt | undefined
    await act(async () => {
      receipt = await result.current.addAll('b1', [row('u1')])
    })
    expect(receipt?.newly).toEqual([])
    expect(receipt?.stillMissing).toBe(1)
  })

  it('在途读数逐本记，不是一把全局闸：没点过的行照样能点', async () => {
    const write = deferred<ShelfBook>()
    const apiSend = vi.fn().mockReturnValue(write.promise)
    const { result } = renderHook(() => useSearchLanding({ apiSend }))
    let pending!: Promise<AddAllReceipt>
    act(() => {
      pending = result.current.addAll('b1', [row('u1')])
    })
    expect(result.current.adding.has('b1')).toBe(true)
    expect(result.current.adding.has('b2')).toBe(false)
    await act(async () => {
      write.resolve(shelfEntry({ bookKey: 'u1' }))
      await pending
    })
    expect(result.current.adding.has('b1')).toBe(false)
  })

  it('落架账跨挂载保留：卸载重挂后仍认得已落的架位（面板期投影）', async () => {
    const apiSend = vi.fn().mockResolvedValue(shelfEntry({ bookKey: 'u1' }))
    const first = renderHook(() => useSearchLanding({ apiSend }))
    await act(async () => {
      await first.result.current.add(row('u1'))
    })
    first.unmount()
    const second = renderHook(() => useSearchLanding({ apiSend }))
    expect(second.result.current.isLanded(hit({ title: 'a', url: 'u1' }))).toBe(true)
  })
})
