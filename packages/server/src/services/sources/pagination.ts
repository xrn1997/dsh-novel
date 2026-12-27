/** 翻页闸跟进（目录/正文共用）：「判到底」即停机必归五态之一（`FollowResult.stoppedBy`），口径见 `followPages` 的注。 */
import { listValue } from '../bridge.js'
import type { Page, SubRuleEval } from '../bridge.js'
import { isSameChapterPage } from './chapter-page.js'
import { absUrlKeepOption, canonUrl, requestKey, splitUrlOption } from '../http/request.js'
import type { Facet } from '@dsh-novel/engine/index.js'

/** 防环用的规范化键：URL 归一再拼回 `,{...}` 选项后缀（选项不同的两条是两块内容，不能折叠成同一页）。 */
function seenKeyOf(url: string): string {
  const { url: bare, suffix } = splitUrlOption(url)
  return `${canonUrl(bare)}${suffix ?? ''}`
}

export interface FollowOptions {
  maxPages: number
  /** 正文分页专用：入口章地址——候选下一页必须仍属本章，否则停（防串章启发式，无目录知识时的兜底） */
  sameChapterBase?: string
  /** 目录已知章节地址（防串章的正判据）：候选 == 其他章节 URL → 停。
   *  提供时**取代**启发式——「下一页」指向 `?id=..&cid=..&page=2` 这类非页码键分页地址时，
   *  启发式会误拦（误拦的表现就是「一章只解析出一页」，钉子见 `tests/server/services/sources/pagination.test.ts` 的目录知识那组），
   *  而目录知识是正判据。
   *  调用方用 `requestKey` 建索引，避免逐章转换整表。 */
  stopUrls?: ReadonlySet<string>
  /** `stopUrls` 里要放行的一项（当前章地址，已规范化）——避免每章复制整表来排除当前章。 */
  stopUrlExcept?: string
}
export interface FollowResult<T> {
  items: T[]
  pages: number
  stoppedBy: 'end' | 'zero-new' | 'loop' | 'cap' | 'chapter-boundary'
}

interface QueueEntry {
  url: string
  chain: boolean
}

/**
 * 翻页跟进：
 * - **next 规则按取值用途求值、结果按列表形状处理**（逐项绝对化 + 去重 + 丢空）：
 *   两用途只在链尾裸词上分岔（取值用途读成属性名、列表用途读成选择器）——现库该形态 0 条、
 *   分岔不可观测（现量按 `DSH_PARSE_CENSUS=1` 重数）。1 个候选 → 链式跟进
 *   （每页继续求值 next）；多个候选 → 全部抓取但**不递归翻页**（多候选意味着这一页已把
 *   同章各分页列全，再翻会越界）；
 * - 防环按 **URL 已见**，条目去重按 keyOf；
 * - 判到底五态（见 `FollowResult.stoppedBy`）：本页 0 条 → zero-new
 *   （空页之后的页不可信）；本页有条目但 0 新增 → loop
 *   （**部分重复不停**——目录翻页只按 URL 防环、条目最后统一去重，站点页间重叠是常态；
 *   若按「出现重复条目即停」，会把重叠的真实页截断）；上限 → cap；
 *   **zero-new / loop 两闸只在链式单候选那侧生效**：多候选那侧一次列出的同组分页彼此重叠是常态，
 *   队列点完才叫到底（`end`）。
 * - 串章闸：stopUrls（目录知识：下一页 == 下一章 URL → 停）优先，
 *   无目录知识才回退路径启发式 isSameChapterPage（判不准宁漏页不串章）。
 */
export async function followPages<T>(
  startUrl: string,
  fetchPage: (url: string) => Promise<Page>,
  extract: (page: Page) => Promise<T[]>,
  nextRule: string,
  keyOf: (item: T) => string,
  opts: FollowOptions,
  facet: Facet,
  subEval: SubRuleEval,
): Promise<FollowResult<T>> {
  const items: T[] = []
  const seenKeys = new Set<string>()
  const seenUrls = new Set<string>()
  const stopSet = opts.stopUrls
  const queue: QueueEntry[] = [{ url: startUrl, chain: true }]
  let pages = 0
  let stoppedBy: FollowResult<T>['stoppedBy'] = 'end'
  outer: while (queue.length > 0) {
    const entry = queue.shift()
    // 循环条件已保证队列非空：这一判只让类型跟上那个证明，取不到就按追页收尾
    if (entry === undefined) break
    // 防环按规范化 URL：主机大小写 / 缺省端口 / 路径点段这类书写差异不算新页（`,{...}` 选项后缀单列，不并入归一化）。
    const entryKey = seenKeyOf(entry.url)
    if (seenUrls.has(entryKey)) continue
    if (pages >= opts.maxPages) {
      stoppedBy = 'cap'
      break
    }
    seenUrls.add(entryKey)
    const page = await fetchPage(entry.url)
    pages++
    const pageItems = await extract(page)
    let newCount = 0
    for (const it of pageItems) {
      const k = keyOf(it)
      if (seenKeys.has(k)) continue
      seenKeys.add(k)
      items.push(it)
      newCount++
    }
    // 多候选（非链式）那侧先走：这一页零新增只说明它和别的候选重叠，不是「判到底」。
    // 一次列出同组各分页时重叠是常态（入口页与第一页常同内容），拿链式那两闸去拦会把队列里
    // 其余分页一起丢掉（目录被截掉缺章）。这一侧逐条全抓、条目最后统一去重。
    if (!entry.chain) continue
    if (pageItems.length === 0) {
      stoppedBy = 'zero-new'
      break
    } // 零新增闸：空页不追 next
    if (newCount === 0) {
      stoppedBy = 'loop'
      break
    } // 回环闸：整页零新增 = 到底/软404
    // next 规则：取值用途求值（`'value'`）+ 列表形状处理（逐项绝对化 + 去重 + 丢空）
    const nv = await subEval(nextRule, { html: page.body, json: page.json, baseUrl: page.url }, facet, 'value')
    const rawList = listValue(nv, facet) ?? []
    const nexts: string[] = []
    for (const href of rawList) {
      const cand = absUrlKeepOption(href, page.url)
      if (cand === null || cand === '' || seenUrls.has(seenKeyOf(cand)) || nexts.includes(cand)) continue
      nexts.push(cand)
    }
    // 串章闸：目录知识优先（候选 == 其他章节 URL → 边界）；启发式只在无目录知识时兜底。
    // 链式单候选撞到边界按既有口径当场停机；多候选只剔除边界项——列表末项常挂「下一章」，
    // 一刀切停机会把前面合法的同章续页一起丢掉。
    const chain = nexts.length === 1
    const kept: string[] = []
    let boundary = false
    for (const cand of nexts) {
      if (stopSet !== undefined) {
        const canon = requestKey(cand)
        if (canon !== opts.stopUrlExcept && stopSet.has(canon)) {
          boundary = true
          continue
        }
      } else if (opts.sameChapterBase !== undefined && !isSameChapterPage(cand, opts.sameChapterBase)) {
        boundary = true
        continue
      }
      kept.push(cand)
    }
    if (chain && boundary) {
      stoppedBy = 'chapter-boundary'
      break outer
    }
    if (boundary && kept.length === 0 && queue.length === 0) {
      stoppedBy = 'chapter-boundary'
      break
    }
    for (const cand of kept) queue.push({ url: cand, chain })
  }
  return { items, pages, stoppedBy }
}
