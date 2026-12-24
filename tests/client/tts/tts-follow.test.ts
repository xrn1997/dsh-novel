import { describe, expect, it, vi } from 'vitest'
import { classifyFollow, createFollowController } from '../../../packages/client/src/tts/follow-controller.js'
import type { FollowLive } from '../../../packages/client/src/tts/follow-controller.js'

/**
 * 跟读策略的行为网（零 React / 零 DOM）：只钉「什么时候 reveal、用哪个 target、
 * 要不要写位置」；阅读器视图与会话的接线另有整页用例。
 */
const live = (over: Partial<FollowLive> = {}): FollowLive => ({
  active: true,
  bookKey: 'k1',
  chapterIndex: 0,
  paragraphIndex: 1,
  ...over,
})

function make() {
  const reveal = vi.fn()
  const cancel = vi.fn()
  const controller = createFollowController({ bookKey: 'k1', reveal, cancel })
  return { controller, reveal, cancel }
}

describe('classifyFollow：三种阅读模式共用的推进分类', () => {
  it('首拍 / 同一段 / 同章下一段 / 下一章开头 / 其余显式跳转', () => {
    const at = (index: number, paragraphIndex: number) => ({ index, paragraphIndex })
    expect(classifyFollow(null, at(0, 3)), '首拍没有上一拍，按显式落位').toBe('explicit')
    expect(classifyFollow(at(0, 3), at(0, 3))).toBe('same')
    expect(classifyFollow(at(0, 3), at(0, 4))).toBe('next-paragraph')
    expect(classifyFollow(at(0, 3), at(1, 0))).toBe('next-chapter')
    expect(classifyFollow(at(0, 3), at(1, 2)), '跨章但不在章首：显式跳转').toBe('explicit')
    expect(classifyFollow(at(1, 0), at(0, 9)), '回退：显式跳转').toBe('explicit')
    expect(classifyFollow(at(0, 3), at(0, 9)), '同章回退：显式跳转').toBe('explicit')
  })
})

describe('跟读 controller：跟随 / 让位 / 重接', () => {
  it('起播第一次落位是显式顶对齐；同一段不重复落，推进后才转跟读', () => {
    const { controller, reveal } = make()
    controller.onPlayback(live(), 40)
    expect(reveal).toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 1 },
      { mode: 'locate', write: true, bottomInset: 40 },
    )
    reveal.mockClear()
    controller.onPlayback(live(), 40)
    expect(reveal, '同一段再拍不再制造一次落位').not.toHaveBeenCalled()
    controller.onPlayback(live({ paragraphIndex: 2 }), 40)
    expect(reveal).toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 2 },
      { mode: 'follow', write: true, bottomInset: 40 },
    )
    reveal.mockClear()
    controller.onPlayback(live({ paragraphIndex: 5 }), 40)
    expect(reveal, '滑杆/回退这类非下一段跳转：显式顶对齐').toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 5 },
      { mode: 'locate', write: true, bottomInset: 40 },
    )
    reveal.mockClear()
    controller.onPlayback(live({ active: false }), 0)
    controller.onPlayback(live({ bookKey: 'other' }), 0)
    expect(reveal).not.toHaveBeenCalled()
  })

  it('滚动模式跨章仍是显式顶对齐：next-chapter 只归翻页 / 摸鱼的跟随策略', () => {
    const { controller, reveal } = make()
    controller.onPlayback(live({ paragraphIndex: 9 }), 0)
    reveal.mockClear()
    controller.onPlayback(live({ chapterIndex: 1, paragraphIndex: 0 }), 0)
    expect(reveal).toHaveBeenCalledWith(
      { index: 1, paragraphIndex: 0 },
      { mode: 'locate', write: true, bottomInset: 0 },
    )
  })

  it('回阅读器的段快照只消费一次：先按它顶对齐且不写位置，下一拍才跟 live', () => {
    const { controller, reveal } = make()
    controller.onRelocation({ index: 1, paragraphIndex: 2 })
    controller.onPlayback(live({ chapterIndex: 1, paragraphIndex: 3 }), 0)
    expect(reveal).toHaveBeenLastCalledWith(
      { index: 1, paragraphIndex: 2 },
      { mode: 'locate', write: false, bottomInset: 0 },
    )
    controller.onPlayback(live({ chapterIndex: 1, paragraphIndex: 3 }), 0)
    expect(reveal).toHaveBeenLastCalledWith(
      { index: 1, paragraphIndex: 3 },
      { mode: 'follow', write: true, bottomInset: 0 },
    )
  })

  it('读者接管即让位并撤销在途落位；定位按钮重新接上并顶对齐', () => {
    const { controller, reveal, cancel } = make()
    controller.takeOver()
    expect(cancel).toHaveBeenCalledTimes(1)
    controller.onPlayback(live({ paragraphIndex: 4 }), 0)
    expect(reveal).not.toHaveBeenCalled()

    controller.onLocate(live({ paragraphIndex: 5 }), 12)
    expect(reveal).toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 5 },
      { mode: 'locate', write: true, bottomInset: 12 },
    )
    reveal.mockClear()
    controller.onPlayback(live({ paragraphIndex: 6 }), 0)
    expect(reveal).toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 6 },
      { mode: 'follow', write: true, bottomInset: 0 },
    )
  })

  it('会话撤场丢掉过期 relocation；再起播不拿旧书目标落位', () => {
    const { controller, reveal } = make()
    controller.onRelocation({ index: 1, paragraphIndex: 2 })
    controller.onSessionChange(false)
    controller.onPlayback(live({ active: false }), 0)
    expect(reveal).not.toHaveBeenCalled()

    controller.onPlayback(live({ chapterIndex: 0, paragraphIndex: 0 }), 0)
    expect(reveal).toHaveBeenCalledWith(
      { index: 0, paragraphIndex: 0 },
      { mode: 'locate', write: true, bottomInset: 0 },
    )
  })

  it('换书后旧 relocation 也丢掉：现场不是本书时不消费', () => {
    const { controller, reveal } = make()
    controller.onRelocation({ index: 1, paragraphIndex: 2 })
    controller.onPlayback(live({ bookKey: 'other' }), 0)
    controller.onPlayback(live(), 0)
    expect(reveal).toHaveBeenLastCalledWith(
      { index: 0, paragraphIndex: 1 },
      { mode: 'locate', write: true, bottomInset: 0 },
    )
  })
})

describe('跟读 controller：让位状态机是三种阅读方式共用的一个（视图只订阅它）', () => {
  it('takeOver / resume 翻转 yielded，并只在翻转时通知订阅者', () => {
    const { controller } = make()
    const seen: boolean[] = []
    const off = controller.subscribe(() => {
      seen.push(controller.getSnapshot())
    })
    expect(controller.getSnapshot(), '默认跟随（未让位）').toBe(false)

    controller.takeOver()
    expect(controller.getSnapshot()).toBe(true)
    controller.takeOver()
    expect(seen, '重复接管不再通知').toEqual([true])

    controller.resume()
    expect(controller.getSnapshot()).toBe(false)
    controller.resume()
    expect(seen).toEqual([true, false])

    off()
    controller.takeOver()
    expect(seen, '退订后不再收到').toEqual([true, false])
  })

  it('resume 只接回状态、不落位：落位动作归各模式自己的载体', () => {
    const { controller, reveal } = make()
    controller.takeOver()
    reveal.mockClear()
    controller.resume()
    expect(reveal, 'resume 不替视图落位').not.toHaveBeenCalled()
    expect(controller.getSnapshot()).toBe(false)
  })

  it('会话换书 / 换场也把让位清掉（新会话默认跟随）', () => {
    const { controller } = make()
    controller.takeOver()
    controller.onSessionChange(true)
    expect(controller.getSnapshot()).toBe(false)
    controller.takeOver()
    controller.onRelocation({ index: 0, paragraphIndex: 2 })
    expect(controller.getSnapshot(), '回阅读器的重定位同样接回跟随').toBe(false)
  })
})

describe('跟读 controller：章级同步决策（翻页 / 摸鱼共用）', () => {
  const syncLive = (
    chapterIndex: number,
    paragraphIndex = 0,
    over: Partial<{
      currentChapter: number | null
      chapterCount: number | null
      active: boolean
      bookKey: string
    }> = {},
  ) => ({
    active: true,
    bookKey: 'k1',
    chapterIndex,
    paragraphIndex,
    currentChapter: 0,
    ...over,
  })

  it('显式 seek 在同一拍接回跟随并给出跳章目标（不读视图的 yielded 快照）', () => {
    const { controller } = make()
    controller.takeOver()
    expect(controller.syncPlayback(syncLive(0, 0))).toEqual({ follow: false, explicit: false, jumpTo: null })
    const decision = controller.syncPlayback(syncLive(2, 0))
    expect(decision).toEqual({ follow: true, explicit: true, jumpTo: 2 })
    expect(controller.getSnapshot(), 'resume 已生效，视图下一次订阅快照看到未让位').toBe(false)
  })

  it('自然推进不把已让位的跟随拉回来；跟随中跨章给跳章目标', () => {
    const { controller } = make()
    expect(controller.syncPlayback(syncLive(0, 0))).toEqual({ follow: true, explicit: false, jumpTo: null })
    expect(controller.syncPlayback(syncLive(1, 0))).toEqual({ follow: true, explicit: false, jumpTo: 1 })
    controller.takeOver()
    expect(controller.syncPlayback(syncLive(2, 0))).toEqual({ follow: false, explicit: false, jumpTo: null })
  })

  it('目录未就绪 / 越界不跳；null 与换书清掉上一拍基线', () => {
    const { controller } = make()
    expect(controller.syncPlayback(syncLive(0, 0, { chapterCount: null }))).toEqual({
      follow: true,
      explicit: false,
      jumpTo: null,
    })
    expect(controller.syncPlayback(syncLive(1, 0, { chapterCount: 2 })).jumpTo).toBe(1)
    expect(controller.syncPlayback(syncLive(2, 0, { chapterCount: 2 })).jumpTo).toBeNull()
    controller.syncPlayback(null)
    // 基线已清：下一拍不把跨章当显式跳转
    controller.takeOver()
    expect(controller.syncPlayback(syncLive(3, 0, { currentChapter: 2 }))).toEqual({
      follow: false,
      explicit: false,
      jumpTo: null,
    })
  })
})
