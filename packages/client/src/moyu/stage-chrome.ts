/** 舞台的非状态几何 / 键序 / 计时件：盒量法、Esc 层序表、过程组时长与摘要。
 *  从 `views/MoyuStage.tsx` 原样搬出（只搬家、不改行为），住特性根（与 `stream.ts` / `geometry.ts` 同层；
 *  视图件仍住 `views/`，去掉了原先 `chrome/` 这层未写进目录规则的子目录）。舞台与测试继续从舞台模块
 *  取同名 re-export，公开面不变。 */
import type { Translate } from '../copy/index.js'
import { isPinnedToTail } from './stream.js'

export type MoyuMenuKey =
  | 'add'
  | 'more'
  | 'views'
  | 'workspace'
  | 'preset'
  | 'permission'
  | 'model'
  | 'dockAdd'
  | 'filesMore'
  | 'chapterList'
  | 'chapterDetail'
  | 'readingStats'
  | 'listen'
  | null

export interface MoyuStageRect {
  left: number
  top: number
  width: number
  height: number
}

/** 舞台盒只量插件主内容区（宿主左侧栏与顶栏不归本插件）；测量结果由视图写回行内样式。 */
export function measureMoyuStageRect(root: Element): MoyuStageRect | null {
  const port = root.closest<HTMLElement>('[data-novel-main]')
  if (port === null) return null
  const rect = port.getBoundingClientRect()
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

/** 章尾判据（状态坞读数的第二个「读完」出口）：贴在可视底上、且真的滚过一段。
 *  `scrollTop > 0` 把「短章撑不出滚动」那一档排除在外——那时读者仍在章首，按探针段首报比例
 *  才对，不能因为没得滚就说「本章已读完」。比例合成住 `metrics.ts` 的 `chapterFractionForView`。 */
export function isAtMoyuChapterTail(scroller: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): boolean {
  return scroller.scrollTop > 0 && isPinnedToTail(scroller)
}

/* ── 键盘层序（D20 / I12 共用一张表）────────────────────────────────────────
   单击 Esc 逐层收起：菜单 → 事件详情浮层 → 文档预览 tab（回「文件」tab）→ 文件搜索
   （先清词、再收框）→ 退舞台。
   双击 Esc＝停止生成（补完当前章）只在流式中认，且不打乱单击层序。 */

export interface MoyuEscState {
  menuOpen: boolean
  quickOpen: boolean
  detailOpen: boolean
  previewOpen: boolean
  searchOpen: boolean
  filter: string
}

/** Esc 只读原始开关。若菜单、详情和预览的可见性在按键处再算一遍，切换标签后
 *  隐藏的面板也可能先吃掉 Esc。输入框自己维护弹层，按键时再一并判断。 */
export interface MoyuLayerSource {
  menu: MoyuMenuKey
  ctxOpen: boolean
  quickOpen: boolean
  detailSelected: string | null
  activeTab: 'chat' | 'trajectory'
  dockOpen: boolean
  activeDockTab: string
  searchOpen: boolean
  filter: string
}

export function deriveMoyuEscState(source: MoyuLayerSource, composerOpen: boolean): MoyuEscState {
  return {
    menuOpen: source.menu !== null || source.ctxOpen || composerOpen,
    quickOpen: source.quickOpen,
    detailOpen: source.detailSelected !== null && source.activeTab === 'trajectory',
    previewOpen: source.dockOpen && source.activeDockTab !== 'files',
    searchOpen: source.searchOpen,
    filter: source.filter,
  }
}

export type MoyuEscAction = 'menu' | 'quick-open' | 'detail' | 'preview' | 'search-clear' | 'search-close' | 'exit'

export function escLayerOf(state: MoyuEscState): MoyuEscAction {
  if (state.menuOpen) return 'menu'
  if (state.quickOpen) return 'quick-open'
  if (state.detailOpen) return 'detail'
  if (state.previewOpen) return 'preview'
  if (state.searchOpen && state.filter !== '') return 'search-clear'
  if (state.searchOpen) return 'search-close'
  return 'exit'
}

/** 两次独立 Esc 的 500ms 窗口（宿主 stopSequenceMs 缺省）；只在流式中命中。 */
export class EscStopSequence {
  /** 「没有上一次按键」用 -Infinity 表示，不用 0：`0` 是一个合法的单调时钟读数（假定时器、
   *  performance.now 起点），拿它当哨兵会让那一次按键被算成双击的第二次。 */
  private deadline = Number.NEGATIVE_INFINITY

  press(now: number, streaming: boolean): boolean {
    if (!streaming) {
      this.deadline = Number.NEGATIVE_INFINITY
      return false
    }
    const hit = now <= this.deadline
    this.deadline = now + 500
    return hit
  }

  reset(): void {
    this.deadline = Number.NEGATIVE_INFINITY
  }
}

/* ── 计时（宿主 message-chrome `formatRunDuration` 的进位口径）：X 分 X 秒 ── */

export interface DurationPart {
  text: string
  numeric: boolean
}

export function durationParts(totalSeconds: number, t: Translate): DurationPart[] {
  const total = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  const parts: DurationPart[] = []
  if (hours > 0)
    parts.push({ text: String(hours), numeric: true }, { text: t('reader.moyu.duration.hour'), numeric: false })
  if (total >= 60)
    parts.push({ text: String(minutes), numeric: true }, { text: t('reader.moyu.duration.minute'), numeric: false })
  parts.push({ text: String(seconds), numeric: true }, { text: t('reader.moyu.duration.second'), numeric: false })
  return parts
}

/* ── 过程组摘要（宿主 ChatGroupSeat `processTitle` 的口径）：收起＝动词短语连缀，
      运行＝「正在X · 摘要」。 ── */

export function processTitleOf(kinds: readonly ('think' | 'read' | 'search')[], t: Translate): string {
  const labels = kinds.slice(0, 3).map((kind) => t(`reader.moyu.step.${kind}.done`))
  const first = labels[0]
  if (first === undefined) return t('reader.moyu.step.think.done')
  const shared = t('reader.moyu.step.sharedPrefix')
  const continuation = (label: string): string =>
    shared !== '' && label.startsWith(shared) ? label.slice(shared.length) : label
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) return t('reader.moyu.step.joinTwo', { first, second: continuation(second) })
  const title = [first, ...labels.slice(1).map(continuation)].join(t('reader.moyu.step.comma'))
  return kinds.length > 3 ? t('reader.moyu.step.more', { title }) : title
}
