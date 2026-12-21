import { hasProgress } from '@dsh-novel/shared/reading-position.js'
import { describeError } from '../app/api.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { anchorTop, locateChapter } from './progress.js'

import { prefsStore } from '../app/store.js'

import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { type ReaderSessionDeps, type ReaderRestoreTarget, type ReaderPort } from './reader-session-types.js'
import { ReaderViewport, BACKFILL_MAX_CHAPTERS } from './reader-viewport.js'
export type * from './reader-session-types.js'

/** 恢复位预约：目录已发布但存档章还没问回来时，预取会先抢走在途槽、整条恢复丢失。
 *  所以目录一发布就占槽到存档章落定（打点见 `load()` 的 early-return）。 */
const RESTORE_SLOT = -1

export class ReaderSession extends ReaderViewport {
  private bookKey = ''
  private sourceId = ''
  /** 当前在途槽是不是后台预取：显式跳章 / 翻页可抢占它，不让慢源预取卡住读者操作。 */
  private inflightPrefetch = false
  /** 在途载入序号：被抢占的旧回包凭它作废（不改 generation——同一本书的会话仍然有效）。 */
  private loadSeq = 0
  private loadAbort: AbortController | null = null

  get onShelf(): 'unknown' | 'on' | 'off' {
    return this.onShelfNow
  }

  constructor(deps: ReaderSessionDeps, port: ReaderPort, saveDebounceMs = 2000, t: Translate = zhTranslate) {
    super(deps, port, saveDebounceMs, t, (...args) => this.load(...args))
  }
  /** 进入一本书：目录 → 存档恢复；无存档/书架拉不到 → 从头。`relocation` = 「回阅读器」的
   *  章级站定（可选）：替代存档 progress 当恢复目标，恢复路径只站定不写，精确段由随后的
   *  `reveal` 落位。越界章夹回目录范围。 */
  async open(sourceId: string, bookKey: string, relocation: ReaderRestoreTarget | null = null): Promise<void> {
    const gen = ++this.generation // 换书/重开：上一代的一切在途续作自此作废
    this.cancelPendingFrame() // 上一代的挂起视口帧同样作废
    this.lastVisibleBeforePrefs = null // 上一本的采点不带到这一本（旧快照只会量成 null 或误跳）
    this.modeAnchor = null // 上一本的模式锚不带到这一本
    this.lastReadingMode = prefsStore.get().readingMode // 开书时模式已定：第一次 prefs 变化才采锚
    // 采点订阅挂在同步头部：它只对 `setPref` 的同步栈负责，与目录是否到货无关；重开幂等（守卫只订一次）。
    this.subscribePrefs()
    this.sourceId = sourceId
    this.bookKey = bookKey
    this.tocNow = null
    this.navigationNow = null
    this.chaptersNow = []
    this.mountedSet.clear()
    this.anchorsNow = []
    this.position = { chapterIndex: 0, offsetRatio: 0 }
    this.trialPosition = null
    this.inflight = null
    this.inflightPrefetch = false
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingPrefetch = null
    this.failedIndex = null
    this.returnStack = []
    this.pendingScrollFixes = []
    // 待跳目标是上一本的现场：重开复用同一实例时留着它，会早退视口读数或真跳到旧目标章
    this.pendingJumpNow = null
    this.pendingPagedJump = null
    this.pendingReveal = null
    this.holdViewport = false
    this.viewportSeen = false
    this.restoring = false
    this.modeSwitchScrollLock = null
    this.backfillBudget = BACKFILL_MAX_CHAPTERS
    this.onShelfNow = 'unknown' // 换书即重问：上一本的在架状态不带到这一本
    this.save.cancel()
    this.domRevision += 1
    this.store.set({
      toc: null,
      navigation: null,
      chapters: [],
      loadingIdx: null,
      error: null,
      domRevision: this.domRevision,
      currentChapter: 0,
      returnDepth: 0,
    })
    try {
      const nav = await this.deps.fetchNavigation(sourceId, bookKey)
      if (gen !== this.generation) return
      // 线性序列与展示树是同一份读面的两列表：章数/进度/导出按 chapters，抽屉与高亮按 items
      const toc = nav.chapters
      this.tocNow = toc
      this.navigationNow = nav.items
      const blank = new Array<ChapterContent | null>(toc.length).fill(null)
      // 先预约槽再发布目录：从这一刻到存档章落定之间没有别的 await，预取插不进来
      this.inflight = RESTORE_SLOT
      this.publishChapters(blank, { toc, navigation: nav.items })
      let restoreIndex = 0
      let restoreRatio = 0
      let restore = false
      // 「回阅读器」的听书重定位**优先于**存档 progress，同一个出口（commit('restore') 站定不写），
      // 不另开跳章路径；章号夹回目录范围。
      if (relocation !== null && toc.length > 0) {
        const at = Number.isFinite(relocation.chapterIndex) ? Math.trunc(relocation.chapterIndex) : 0
        restoreIndex = Math.min(Math.max(0, at), toc.length - 1)
        restoreRatio = Number.isFinite(relocation.offsetRatio) ? Math.min(1, Math.max(0, relocation.offsetRatio)) : 0
        restore = true
      }
      try {
        const shelf = await this.deps.fetchShelf()
        if (gen !== this.generation) return
        const mine = shelf.find((b) => b.bookKey === bookKey)
        // 同一次查询顺手记下在架读数：它是这条链上唯一问得到「这本书在不在架上」的时刻
        this.onShelfNow = mine === undefined ? 'off' : 'on'
        if (mine !== undefined) {
          if (typeof mine.totalChapters !== 'number') this.deps.saveTotalChapters(toc.length)
          // 存档判据单点归 `shared/reading-position.ts` 的 `hasProgress`；越界/负下标夹回目录范围，
          // **空目录没有可恢复目标**——夹不到章时 `load` 直接返回，而那是下面 `restoring` 闸的前提。
          if (!restore && hasProgress(mine.progress) && toc.length > 0) {
            restoreIndex = Math.min(Math.max(0, mine.progress.chapterIndex), toc.length - 1)
            restoreRatio = mine.progress.offsetRatio
            restore = true
          }
        }
      } catch {
        /* 书架拉不到：从头读，不阻断进入 */
      }
      if (gen !== this.generation) return
      this.inflight = null
      this.commit('restore', restoreIndex, restoreRatio) // 站定：位置 = 存档值，不写回
      // 有存档 → 载入后走双帧落位（含比例 0：不落位的话，回溯补载的前插会让视口落进上一章）；
      // 落位完成前视口读数是进入前的旧值。闸跟着「这一趟真会载入」走：目标载不动时双帧永不发生，
      // 闸要是照落，此后每次视口读数都在 handleViewportChange 顶部被吞。
      this.restoring = restore && !this.paged && this.inRange(restoreIndex)
      await this.load(restoreIndex, restoreRatio, restore ? { restore: true } : undefined)
    } catch (e) {
      if (gen !== this.generation) return
      this.store.set({ error: toErrorInfo(e, this.t) })
    }
  }

  /** 加载某章（单在途槽：同章并发/滚动风暴去重）；`opts.restore` = 双帧后按锚点定位。
   *  `keepViewport` = 前插（回溯补载）：新章加在已载窗口**上方**，渲染后按实测位移下移滚动位。 */
  async load(
    index: number,
    restoreRatio = 0,
    opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean },
  ): Promise<void> {
    const toc = this.tocNow
    if (toc === null || index < 0 || index >= toc.length) return
    const wantsPrefetch = opts?.prefetch === true
    if (this.inflight !== null) {
      // 后台预取排队（等这一发收尾再补）；前台载入单槽去重；同章前台接管在途预取（不重发请求）。
      if (wantsPrefetch || this.inflight === index || !this.inflightPrefetch) return
      // 显式载入换到别的章：允许抢占后台预取，不让慢源预取卡住读者跳转（旧发凭 loadSeq 作废）。
    }
    const loadToken = ++this.loadSeq
    this.loadAbort?.abort()
    const ctrl = new AbortController()
    this.loadAbort = ctrl
    const gen = this.generation
    // 读者可以在预取途中翻到该章、切换模式或又离开。以回包时尚未结算的意图判定错误归属。
    const isTarget = (): boolean =>
      this.pendingPagedJump === index ||
      this.pendingJumpNow?.index === index ||
      this.pendingReveal?.index === index ||
      (this.paged && this.position.chapterIndex === index)
    // 预取可转为前台，跳章或重试也可能在读者切走后转为后台。
    const followsTarget = wantsPrefetch || isTarget()
    const isBackground = (): boolean => followsTarget && !isTarget()
    this.inflight = index
    this.inflightPrefetch = wantsPrefetch
    this.store.set({ loadingIdx: index })
    let failed = false
    try {
      const content = await this.deps.fetchChapter(this.sourceId, this.bookKey, index, ctrl.signal)
      // 迟到（换书/卸载/被显式载入抢占）的正文什么都不做：不落位、不落盘、不碰在途槽（finally 同一条闸）
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      // 前插的高度要等 DOM 提交才量得到：先记账，afterRender 里补 scrollTop（长文回溯不跳屏）
      if (opts?.keepViewport === true && this.pendingJumpNow === null) {
        const first = this.anchorsNow[0]
        this.pendingScrollFixes.push({
          kind: 'prepend',
          index,
          keep: first === undefined ? null : { index: first.index, start: first.start },
        })
      }
      const next = [...this.chaptersNow]
      next[index] = content
      this.mountedSet.add(index)
      const background = isBackground()
      if (this.pendingPagedJump === index) this.pendingPagedJump = null
      if (background) this.publishChapters(next)
      else {
        this.failedIndex = null
        this.publishChapters(next, { error: null })
      }
      this.pruneToViewport() // 跳章目标到货：窗口跟着视口收口（不串章）
      if (opts?.restore === true && this.paged) {
        this.restoring = false // 翻页模式没有滚动落位，首屏归 BookStage 摆
      } else if (opts?.restore === true) {
        this.deps.afterFrames(() => {
          if (gen !== this.generation) return
          this.recalcAnchors()
          this.deps.afterFrames(() => {
            if (gen !== this.generation) return
            const at = anchorTop(this.anchorsNow, index, restoreRatio, this.port.scrollHeight(), this.port.viewHeight())
            // 让出顶条：恢复点落在**看得见**的顶，而不是被顶条盖住的那一行（听书写的 progress 是段首）。
            // 向上取整防 Chromium 对小数 scrollTop 向下截断后，contentTop 落在章前 <1px 处引发跨章倒退。
            this.port.setScrollTop(Math.ceil(Math.max(0, at - this.topInset)))
            // 落位帧之后 scrollTop 才是真实视口：从这里开始才允许预取/位置/补载读它
            this.restoring = false
            this.viewportSeen = true
            // 恢复落位是异步双帧：挂起的精确段落位要等这一帧之后才敢量，补一拍让绑定重测。
            if (this.pendingReveal !== null) {
              this.domRevision += 1
              this.store.set({ domRevision: this.domRevision })
            }
          })
        })
      }
    } catch (e) {
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      failed = true
      // 恢复章拉取失败：落位不会发生，别把会话钉在「等待落位」里
      if (opts?.restore === true) this.restoring = false
      if (isBackground()) {
        // 无人等待的预取失败只挡自动重试，不能覆盖读者正在看的错误与重试目标。
        if (this.state.error === null) this.failedIndex = index
        return
      }
      this.failedIndex = index
      // 跳章失败 → 撤销意图：commit('jump') 已把「读到第 N 章」写进存档，而第 N 章从未渲染——不回退就是拿没见过的章当位置。
      const jump = this.pendingJumpNow
      if (jump !== null && jump.index === index) this.pendingJumpNow = null
      // 段号落位与跳章同一失败半径：目标章没载进来，这一发就不再等（别留成挡住视口读数的死目标）。
      if (this.pendingReveal?.index === index) this.pendingReveal = null
      // 翻页模式没有滚动视口，载章失败只清在途槽，不拿旧锚点重记位置（ADR-0101）
      if (!this.paged && this.position.chapterIndex === index) {
        // 视口 = 「读者实际在哪儿」的证据（与 handleViewportChange 同一读取口径）
        this.recalcAnchors()
        if (this.anchorsNow.length > 0) {
          const at = locateChapter(this.anchorsNow, this.contentTop())
          this.commit('cross', at.chapterIndex, at.offsetRatio)
        }
      }
      this.store.set({ error: toErrorInfo(e, this.t) })
    } finally {
      if (gen === this.generation && loadToken === this.loadSeq) {
        // 作废的续作不许碰在途槽（那已是新会话或被抢占的新发）
        this.inflight = null
        this.inflightPrefetch = false
        if (this.loadAbort === ctrl) this.loadAbort = null
        this.store.set({ loadingIdx: null })
        this.settlePendingLoad(failed)
        // 恢复那一趟的 finally 不补载：落位由双帧负责（测试里 afterFrames 可能同步落定）。
        // 成功那趟换了已载表、DOM 还没提交，补载交给 afterRender；这里只兜表没变的失败那趟。
        // 翻页模式没有视口读数，不做滚动回补；预取也不生产回补（否则可能顺带拉上一章）。
        if (opts?.restore !== true && opts?.prefetch !== true && !this.paged) this.checkBackfill()
      }
    }
  }

  /** 成功后听书定位由 afterRender 处理。失败没有新 DOM 提交，在途槽释放时要补拉。 */
  private settlePendingLoad(failed: boolean): void {
    const jump = this.pendingJumpNow ?? (failed ? this.pendingReveal : null)
    if (jump !== null) {
      if (jump.index === this.failedIndex) return
      if (!this.mounted(jump.index)) void this.load(jump.index)
      return
    }
    const pagedIndex = this.pendingPagedJump
    if (pagedIndex !== null && !this.mounted(pagedIndex)) {
      // 当前章失败时把在途槽留给显式重试。旧页排队的邻章不再有用。
      if (pagedIndex === this.failedIndex) this.pendingPrefetch = null
      else void this.load(pagedIndex)
      return
    }
    const prefetch = this.pendingPrefetch
    if (prefetch === null) return
    this.pendingPrefetch = null
    if (this.inRange(prefetch) && !this.mounted(prefetch) && prefetch !== this.failedIndex) {
      void this.load(prefetch, 0, { prefetch: true })
    }
  }

  /** 重试最近一次失败：章加载失败 → 重拉该章；进入/目录失败 → 重开。成功路径会清 error。 */
  retry(): void {
    if (this.failedIndex !== null) {
      void this.load(this.failedIndex)
      return
    }
    void this.open(this.sourceId, this.bookKey)
  }

  /** 入架和进度补写只对本次打开生效。换书或退场时，旧场景不得取新书位置或跳回书架。 */
  async joinShelf(addSeat: () => Promise<void>): Promise<boolean> {
    const gen = this.generation
    await addSeat()
    while (gen === this.generation) {
      const at = this.trialPosition
      if (at === null) {
        this.onShelfNow = 'on'
        return true
      }
      await this.deps.saveProgress(at.chapterIndex, at.offsetRatio)
      // 写入期间若又翻页，只补写最新一笔。失败保留原位置供重试。
      if (this.trialPosition === at) this.trialPosition = null
    }
    return false
  }

  /** 退出阅读器：先作废在途续作（代际 +1），再把防抖窗口里的进度 flush 落盘（flush 不 cancel，
   *  cancel 会静默丢最后一段章内偏移）。在途槽一并复位：**同一实例还会被下一次 open 复用**，
   *  留着旧槽会让那次加载被无声挡下。 */
  dispose(): void {
    this.generation++
    this.cancelPendingFrame()
    this.prefsUnsub?.() // 采点订阅随会话结束：此后 setPref 不读节点
    this.prefsUnsub = null
    this.lastVisibleBeforePrefs = null
    this.modeAnchor = null
    this.inflight = null
    this.inflightPrefetch = false
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingPagedJump = null
    this.pendingScrollFixes = []
    this.restoring = false
    this.save.flush()
  }
}

function toErrorInfo(e: unknown, t: Translate = zhTranslate): { code?: string; message?: string } {
  const err = e as { code?: unknown } | null
  return {
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    message: describeError(e, t),
  }
}
