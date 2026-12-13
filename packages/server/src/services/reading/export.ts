import { chapterTitleOrFallback } from '@dsh-novel/shared/chapter-text.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'

/**
 * 范围导出核心：串行逐章 + 章间节流 + 失败即停 + abort 即停。范围**由调用方裁好**
 * （判据单点在 `services/reading/export.ts` 的 `exportRange`），本 module 只在越界时抛——见
 * `ExportOptions.from` 注。
 * 限流敬畏是第一原则——绝不并行抓章；getChapter 缓存优先语义即天然断点续传。
 */
/** 范围导出的章间节流（缺省 300ms）。**这个数是唯一主人**：缺省装配处 `src/config.ts` 的 schema `.default()`
 *  与 `api/dispatch.ts` 的回退都引它。为什么要有节流：限流敬畏是第一原则——导出是**逐章真抓**，
 *  不睡就是拿用户的 IP 去打目标站点。 */
export const DEFAULT_EXPORT_DELAY_MS = 300

export interface ExportDeps {
  getToc(sourceId: string, bookKey: string): Promise<ChapterEntry[]>
  getChapter(sourceId: string, bookKey: string, index: number, signal?: AbortSignal): Promise<string>
  /** 测试注入假 sleep；生产缺省真实 setTimeout */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}
export interface ExportOptions {
  /** 用于章节头《书名》与路由层文件名 */
  title: string
  /** 章间节流毫秒（配置 exportDelayMs） */
  delayMs: number
  /** 起始章（1 基含端）。**必须已裁剪**：越界裁剪与「缺省 = 全本」是 `services/reading/export.ts` 的
   *  `exportRange` 的策略单点（它要在首包前交回区间两端与段内章数——路由拿它们写
   *  `x-novel-total-chapters` / `x-novel-range`，故区间先于流定案），本 module 不再抄第二份判据——
   *  两边各写一份裁剪与「导出范围非法」会让判据分叉。越界只可能来自新调用方，故按前置条件抛，
   *  不静默产废包。 */
  from: number
  /** 结束章（1 基含端）。同 `from`。 */
  to: number
  signal?: AbortSignal
}

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

const isAborted = (signal?: AbortSignal): boolean => signal?.aborted === true

export async function* exportBook(
  deps: ExportDeps,
  sourceId: string,
  bookKey: string,
  opts: ExportOptions,
): AsyncGenerator<string> {
  const sleep = deps.sleep ?? realSleep
  yield '\uFEFF' // BOM：Windows 记事本兼容
  if (isAborted(opts.signal)) return
  const toc = await deps.getToc(sourceId, bookKey)
  if (isAborted(opts.signal)) return
  const { from, to } = opts
  // 空目录 / 越界 / 倒置合起来判：它们说的是同一件事——[from, to] 不是 toc 的一段。
  // 不要给这两类留静默出口（空目录只发 BOM、倒置靠 clip 折回来）：
  // 越界继续往下跑会印出「《书名》· undefined」的废包，那比抛错坏得多。
  if (from < 1 || to > toc.length || from > to) {
    throw new Error(`导出范围越界：[${from}, ${to}] 不在 [1, ${toc.length}] 内（裁剪归门面 exportRange）`)
  }
  for (let i = from - 1; i <= to - 1; i++) {
    if (isAborted(opts.signal)) return
    const chapter = toc[i]
    // 区间已由上面那道门夹在目录界内；取不到与「越界」同一件事，仍按越界抛（不给一个空章名）
    if (chapter === undefined) {
      throw new Error(`导出范围越界：[${from}, ${to}] 不在 [1, ${toc.length}] 内（裁剪归门面 exportRange）`)
    }
    const chapterName = chapterTitleOrFallback(chapter.name, i)
    let text: string
    try {
      text = await deps.getChapter(sourceId, bookKey, i, opts.signal)
    } catch (e) {
      if (isAborted(opts.signal)) return
      // 失败即停：HTTP 首包后状态码不可改，用文本标记告知文件不完整；重跑只补缺章。
      // 章号用绝对 i+1（不是段内序号）——与目录、阅读器进度同一套坐标
      const reason = e instanceof Error ? e.message.split('\n')[0] : String(e)
      yield `\n[导出中断于第 ${i + 1} 章《${chapterName}》：${reason}]\n`
      return
    }
    if (isAborted(opts.signal)) return
    yield `《${opts.title}》· ${chapterName}\n\n${text}\n\n`
    if (i < to - 1) await sleep(opts.delayMs, opts.signal) // 段内 k-1 次：段末章后不睡
  }
}

/** 一次导出的执行计划：区间两端（1 基含端）与段内章数由门面裁好，`stream` 是 `exportBook` 组装的实际流。
 *  路由拿这三个数写响应头、再逐块搬流——头必须仍先于**首块**写出，故区间在拿到流之前就得定案。 */
export type ExportPlan = {
  from: number
  to: number
  totalInRange: number
  stream: AsyncGenerator<string>
}

/** 范围导出的 outcome 判别联合：两条失败结局是**值**不是异常——路由翻成 422 EmptyToc / BadRange。
 *  `bad-range` 带**裁剪后**的两个数：路由文案模板原样用它们，裁剪只在门内发生一次。 */
export type ExportOutcome =
  | { kind: 'empty-toc' }
  | { kind: 'bad-range'; from: number; to: number }
  | { kind: 'plan'; plan: ExportPlan }

/** 范围导出的**深动词**：一次目录读数定案——空目录、裁剪后的区间、以及由 `exportBook` 组装的实际流。
 *  缺省全本、越界裁剪与裁剪后倒置是同一判据（`ADR-0052`；`ADR-0036` 的导出条款随此窄翻案）。
 *  两条失败结局交回值，路由翻成 422；门内不写头、不碰状态码、不读配置。
 *  `exportBook` 自己的越界即抛仍是前置校验。`ExportPlan` / `ExportOutcome` 同住本文件：只由本动词产出。 */
export async function planExportRange(
  deps: ExportDeps,
  sourceId: string,
  bookUrl: string,
  from: number | null,
  to: number | null,
  opts: { title: string; delayMs: number; signal: AbortSignal },
): Promise<ExportOutcome> {
  const toc = await deps.getToc(sourceId, bookUrl)
  if (toc.length === 0) return { kind: 'empty-toc' }
  const clip = (n: number): number => Math.min(Math.max(n, 1), toc.length)
  const start = clip(from ?? 1)
  const end = clip(to ?? toc.length)
  if (start > end) return { kind: 'bad-range', from: start, to: end }
  return {
    kind: 'plan',
    plan: {
      from: start,
      to: end,
      totalInRange: end - start + 1,
      stream: exportBook(
        {
          getToc: () => Promise.resolve(toc),
          getChapter: (...args) => deps.getChapter(...args),
        },
        sourceId,
        bookUrl,
        {
          title: opts.title,
          delayMs: opts.delayMs,
          from: start,
          to: end,
          signal: opts.signal,
        },
      ),
    },
  }
}
