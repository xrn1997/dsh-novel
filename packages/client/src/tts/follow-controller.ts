/**
 * 跟读策略：播放推进是否带视口、读者何时接管、定位何时重新接上，以及「回阅读器」的一次性段落 target
 * 要不要先消费。**零 React / 零 DOM / 零 store 读取**——调用方交播放现场与 reveal / cancel 依赖，
 * 策略可在一张假表上单测。从视图搬出来：原先散在四个 ref、几段 effect 与一个拍点回调里，
 * 次序契约只活在注释；这里只保留「什么时候 reveal、用哪个 target、要不要写位置」三件事。
 */
import type { ReaderRevealTarget } from '../reader/reader-session.js'
import { listenScopeOf } from './listen-scope.js'

/** 策略需要的播放现场：只认会话在、书对不对、当前章段；不读 store，也不认 TTS 类型。 */
export interface FollowLive {
  active: boolean
  bookKey: string | null
  chapterIndex: number
  paragraphIndex: number
}

/** 一次 reveal 的策略结果：`mode` = 显式顶对齐还是跟读翻页；`write` = 这一跳算不算阅读动作。 */
export interface FollowRevealOptions {
  mode: 'locate' | 'follow'
  write: boolean
  bottomInset: number
}

/** 播放位置的一步：章号 + 段号。三种阅读模式都用这一对判「自然推进」。 */
export interface FollowStep {
  index: number
  paragraphIndex: number
}

/** 摸鱼舞台的跟读窄口（`ADR-0128`）：视图只执行动作，让位状态与章级同步都归 controller。 */
export interface MoyuFollowPort {
  readonly yielded: boolean
  readonly takeOver: () => void
  readonly resume: () => void
  readonly syncPlayback: (live: FollowSyncInput | null) => FollowSyncDecision
}

/**
 * 播放推进的**唯一分类**：同一段 / 同章下一段 / 下一章开头 / 其余显式跳转。
 * 三种阅读模式共用这一条事实，各自只决定拿它怎么动视口（`ADR-0084` / `ADR-0115`）。
 */
export type FollowAdvance = 'same' | 'next-paragraph' | 'next-chapter' | 'explicit'

export function classifyFollow(prev: FollowStep | null, next: FollowStep): FollowAdvance {
  if (prev === null) return 'explicit'
  if (prev.index === next.index && prev.paragraphIndex === next.paragraphIndex) return 'same'
  if (prev.index === next.index && next.paragraphIndex === prev.paragraphIndex + 1) return 'next-paragraph'
  if (next.index === prev.index + 1 && next.paragraphIndex === 0) return 'next-chapter'
  return 'explicit'
}

/** 章级同步一拍的现场：播放位置 + 视图当前章（判跳章意图）。 */
export interface FollowSyncInput extends FollowLive {
  /** 视图当前章：用来判要不要跟章跳转；`null` / 省略 = 不判。 */
  currentChapter?: number | null
  /** 目录总章数：`null` = 目录未就绪（不跳章）；省略 = 不设上限。 */
  chapterCount?: number | null
}

/** 章级同步的决策：视图只执行，不自己再判一次。 */
export interface FollowSyncDecision {
  /** 这一拍是否跟随（读者未让位，或本次显式跳转已接回）。 */
  follow: boolean
  /** 相对上一拍是显式跳转（跳段 / 跳章 / 拖滑杆）：视图据此校准落位。 */
  explicit: boolean
  /** 应请求跳到的章号（需跟章且与视图当前章不同）；`null` = 不用跳。 */
  jumpTo: number | null
}

export interface FollowControllerDeps {
  /** 本书书键：只有现场是这本书时才跟随。 */
  bookKey: string
  /** 落位动作（生产是 `ReaderSession.reveal`；测试是记录器）。 */
  reveal(target: ReaderRevealTarget, opts: FollowRevealOptions): void
  /** 让位时撤销在途落位（生产是 `ReaderSession.cancelJump`）。 */
  cancel(): void
}

export interface FollowController {
  /** 播放推进 / 首拍：起播第一次与回阅读器把视口顶对齐到当前段；之后的推进只在翻页时顶对齐。 */
  onPlayback(live: FollowLive, bottomInset: number): void
  /** 读者按了「定位到正在念的段」：重新接上跟随，并顶对齐当前段（滚动模式的落位动作；另两种模式
   *  自己用 `resume()` 接回、再按自己的载体落位）。 */
  onLocate(live: FollowLive, bottomInset: number): void
  /** 读者把视口带走（手动滚动 / 目录 / 内链 / 翻页 / 摸鱼跳章）：让位，撤销在途落位。
   *  三种阅读方式都只调这一枚——让位是同一个判据，落位动作才各按载体。
   *  这三枚按**函数值**声明（不是方法）：视图会把它们交给 `useSyncExternalStore` / 塞进
   *  子组件的窄口，方法值一离开对象就有 `this` 归属问题。 */
  readonly takeOver: () => void
  /** 定位 / 重新起播 / 新会话：重新接上跟随。落位动作归各模式自己的载体。 */
  readonly resume: () => void
  /** 已让位（= 播放推进不再带视口）。视图订阅它决定渲染与 effect 门。 */
  readonly getSnapshot: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** 「回阅读器」的一次性 target：等下一次 playback 拍消费（不写 progress）。 */
  onRelocation(target: ReaderRevealTarget): void
  /** 听书会话开始 / 结束 / 换书：跟随回到默认开；会话不在时丢掉过期 relocation。 */
  onSessionChange(active: boolean): void
  /**
   * 播放现场推进一拍（翻页 / 摸鱼共用）：记住上一拍位置、显式跳转（跳段 / 跳章 / 拖滑杆）自动接回
   * 跟随、按视图当前章判跟章跳转意图。`null` / 现场不是本书 = 清掉基线。
   * 返回值读的是**此刻**的跟随状态——`resume()` 之后同一拍立刻生效，不经过 React 快照
   * （旧实现读渲染期 `yielded` 快照会在显式 seek 后丢掉跨章跳转）。
   */
  syncPlayback(live: FollowSyncInput | null): FollowSyncDecision
}

export function createFollowController(deps: FollowControllerDeps): FollowController {
  let following = true
  /** 让位状态一变就通知订阅者（React 侧 `useSyncExternalStore` 读它决定渲染与 effect 门）。 */
  const listeners = new Set<() => void>()
  const setFollowing = (next: boolean): void => {
    if (following === next) return
    following = next
    for (const listener of [...listeners]) listener()
  }
  let relocation: ReaderRevealTarget | null = null
  /** 最近一次落位过的段：同一段不重复落；`null` = 下一次落位算起播/定位的显式顶对齐。 */
  let placed: ReaderRevealTarget | null = null
  /** 章级同步的上一拍位置（翻页 / 摸鱼共用）：会话结束 / 换书清空。 */
  let chapterBaseline: FollowStep | null = null

  const usable = (live: FollowLive): boolean => listenScopeOf(live, deps.bookKey).showing

  return {
    onPlayback(live, bottomInset) {
      // 会话不在 / 换了书：现场不是这本书，过期的 relocation 一并丢掉，别留到下一次起播。
      if (!usable(live)) {
        relocation = null
        placed = null
        return
      }
      if (!following) return
      const pending = relocation
      relocation = null
      if (pending !== null) {
        // 回阅读器：落到点击那一刻的段，且这一跳不写 progress。
        placed = pending
        deps.reveal(pending, { mode: 'locate', write: false, bottomInset })
        return
      }
      const target = { index: live.chapterIndex, paragraphIndex: live.paragraphIndex }
      const advance = classifyFollow(placed, target)
      if (advance === 'same') return
      // 滚动模式只把「同一章里的下一段」当自然播放推进；跨章、回退、拖动滑杆这类跳转一律显式顶对齐——
      // 用户要知道自己跳到了哪一句。翻页 / 摸鱼共用同一条分类，但各自把 next-chapter 当自然推进。
      const sequential = advance === 'next-paragraph'
      placed = target
      deps.reveal(target, { mode: sequential ? 'follow' : 'locate', write: true, bottomInset })
    },

    onLocate(live, bottomInset) {
      if (!usable(live)) return
      setFollowing(true)
      relocation = null
      const target = { index: live.chapterIndex, paragraphIndex: live.paragraphIndex }
      placed = target
      deps.reveal(target, { mode: 'locate', write: true, bottomInset })
    },

    takeOver() {
      setFollowing(false)
      relocation = null
      placed = null
      deps.cancel()
    },

    resume() {
      setFollowing(true)
      relocation = null
      placed = null
    },

    getSnapshot() {
      return !following
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    onRelocation(target) {
      relocation = target
      setFollowing(true)
      placed = null
    },

    onSessionChange(active) {
      setFollowing(true)
      placed = null
      chapterBaseline = null
      if (!active) relocation = null
    },

    syncPlayback(live) {
      if (live === null || !usable(live)) {
        chapterBaseline = null
        return { follow: false, explicit: false, jumpTo: null }
      }
      const next: FollowStep = { index: live.chapterIndex, paragraphIndex: live.paragraphIndex }
      const prev = chapterBaseline
      chapterBaseline = next
      let explicit = false
      if (prev !== null) {
        explicit = classifyFollow(prev, next) === 'explicit'
        // 显式 seek / 跳段 / 跳章是「重新接上」：清掉让位；自然推进不清。
        if (explicit) setFollowing(true)
      }
      const follow = following
      let jumpTo: number | null = null
      if (follow && typeof live.currentChapter === 'number' && live.chapterIndex !== live.currentChapter) {
        const count = live.chapterCount
        const inRange = count === undefined || (count !== null && live.chapterIndex >= 0 && live.chapterIndex < count)
        if (inRange) jumpTo = live.chapterIndex
      }
      return { follow, explicit, jumpTo }
    },
  }
}
