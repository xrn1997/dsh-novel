import { PROBE_ERROR_KINDS } from '@dsh-novel/shared/wire.js'
import type { ProbeErrorCode, ProbeResult, SourceStatus } from '@dsh-novel/shared/wire.js'
export type { ProbeResult, ProbeErrorCode } from '@dsh-novel/shared/wire.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { detailFieldsOf, hitsOfContexts } from '../bridge.js'
import { fetchSearchPage } from './search-face.js'
import { failureReceiptOf } from './failure.js'
import type { SearchFaceOptions } from './search-face.js'
import type { SourceRequest } from './source-request.js'
import type { SourceRegistry } from './sources.js'
import type { NovelSource, ProbeReview } from '../types.js'

/** 探针关键词序列：单字「书」在个别站会被搜索程序停用（对「书」恒 0 命中、换个词即命中的形态
 *  库里有，口径见矩阵行 `k-probe`）——首词 0 命中时逐词重试，任一命中即 verified；全部 0 命中才判 broken。 */
const PROBE_KEYS = ['书', '小说', '的'] as const

/**
 * search 面探针：真发一次搜索请求（关键词按 PROBE_KEYS 逐词重试），
 * ruleBookList ≥1 条目行且至少一条装配成书 → ok（空书名行按「非命中」换词，与搜索面同判据）；
 * 引擎/抓取错误按类归 code
 * 如实透出（message 用 e.message——引擎错误已含段级定位）；不吞错。
 * 只有「请求成功但 0 命中」换词重试——网络/规则异常立即返回，不多打请求。
 *
 * 请求语义全部走搜索面（search-face.ts）：模板解析/请求组装/超时/解码与聚合搜索同一实现——
 * timeoutMs 缺省时探针与搜索同认 ReadingService 的 searchTimeoutMs，不要退到 fetcher 的固定默认值。
 *
 * 取消是**例外路径**：抓取层能中止的路径上（HTTP），`signal` 已中止时由抓取层抛 `signal.reason`；
 * 换词之间也会先查一次。webView 支线没有取消面（见 `source-request.ts` 的 `ReadFetchOptions`），
 * 可能跑完这次导航才发现取消——写终态前的最后一道检查归门面（`ReadingService.probe`）。半截探针
 * 是被调用方掐掉的，不是站点给的结论——把它翻成 broken 等于用一次没跑完的读数写源的持久状态。
 */
export async function probeSource(
  source: NovelSource,
  request: SourceRequest,
  opts?: SearchFaceOptions,
): Promise<ProbeResult> {
  try {
    // 源自带校验关键词（`ruleSearch.checkKeyWord`）时先打它：「只搜得到自家书名」的站
    // 对通用词恒 0 命中，会被误判坏源（现量按 `DSH_PARSE_CENSUS=1` 的 `probeKeyword` 行重算）。
    // （存量 sources.json 缺键与 null 同路。）
    const own = source.rules.probeKeyword ?? null
    const keys = own === null || own.trim() === '' ? [...PROBE_KEYS] : [own, ...PROBE_KEYS]
    let rowsSeen = false
    for (const key of keys) {
      // 换词重试之间查一次：取消了就不再多打一个关键词（每次重试都是一次真实站点请求）
      opts?.signal?.throwIfAborted()
      const page = await fetchSearchPage(source, key, request, opts)
      if (!page.ok) return fail('RuleMissing', page.message, 0)
      if (page.shape === 'info' && page.via === 'pattern') {
        // 搜索响应即详情页（bookUrlPattern 命中）：书名走**详情规则**，与聚合搜索的 info 形态
        // 同一实现（bridge.detailFieldsOf，含 init 换根）。拿 ruleBookName 在详情页上求值会读出
        // 链接文字，或干脆 Miss 把好源判成坏源。
        const fields = await detailFieldsOf(source, page.subEval, page.body, page.landedUrl, { onEmptyInit: 'no-book' })
        const title = fields === null ? null : fields.title
        if (title === null || title.trim() === '') {
          return fail('RuleEvalError', `详情页书名为空（段 ruleDetailName: ${source.rules.ruleDetailName}）`, 0)
        }
        return { ok: true, itemCount: 1, firstTitle: title, probedAt: Date.now() }
      }
      // empty-list 回落来的 info 与 0 条目同义：那个词可能被站点停用了，换下一词再打
      if (page.shape === 'info' || page.contexts.length === 0) continue
      rowsSeen = true
      // 书名规则缺失是搜索面的 RuleMissing（此处为类型收窄）；条目装配一律交 `hitsOfContexts`——
      // 首行可能没有书名，后面仍有可读条目。只检查首行会把能搜到书的源误判为坏源。
      // 逐行装配会多跑脚本，但只验书名会计入搜索因其他字段出错而跳过的行。
      if (source.rules.ruleBookName === null) return fail('RuleMissing', '源未声明 ruleBookName', 0)
      const hits = await hitsOfContexts(source, 'search', page.subEval, page.contexts, page.landedUrl)
      // 有行但一行都装配不成书：与 0 条同路，换下一个关键词；全部词都没有书目才 broken。
      if (hits.length === 0) continue
      const first = hits[0]
      if (first === undefined) continue
      return { ok: true, itemCount: hits.length, firstTitle: first.title, probedAt: Date.now() }
    }
    // 诊断主语必须指对段：行在而装配全被拒 ≠ 列表取不到行——前者是条目字段（ruleBookName 一族），
    // 后者才是 ruleBookList（宁炸不猜：失败回执要能回查到出事的那段）。
    return fail(
      'RuleEvalError',
      rowsSeen
        ? `搜索列表有条目行但一行都装配不成书（关键词${keys.map((k) => `「${k}」`).join('')}均未装配出书目；段 ruleBookName: ${source.rules.ruleBookName}）`
        : `搜索列表 0 命中（关键词${keys.map((k) => `「${k}」`).join('')}均无结果；段 ruleBookList: ${source.rules.ruleBookList}）`,
      0,
    )
  } catch (e) {
    // 取消优先于归类：中止时抓取层抛的是 signal.reason（或包装过的 AbortError），
    // 不先查 signal 会把它当成一次站点失败返回。
    opts?.signal?.throwIfAborted()
    return { ok: false, itemCount: 0, firstTitle: null, error: failureReceiptOf(e), probedAt: Date.now() }
  }
}

function fail(code: ProbeErrorCode, message: string, itemCount: number): ProbeResult {
  return { ok: false, itemCount, firstTitle: null, error: { code, message }, probedAt: Date.now() }
}

/**
 * 并发口径：
 * - 单源探针内**串行**：关键词逐个重试（`PROBE_KEYS`），同一时刻只打一发站点请求。
 * - 批量验证 **5 路**（`import-job.ts` 的 `PROBE_CONCURRENCY`）；重探门 8 workers 用的是显式单源探针。
 * - 写回只在 `registry.edit` 的**同步 recipe** 里做读-判-写。**「上次状态」来自 `SourceProber.begin` 的启动快照**
 *   （不是写回时的注册表值——那时它已是 `probing`），快照由托管探针原样交回；同源并发写回按调用序末写胜、
 *   无字段混写（`probe-state.test.ts`）。`SourceProber.abort` 只在源仍停在自己这代的 `probing` 时回退，不覆盖后来者
 *   已落定的结论；「代」由 `importedAt` 与 `status='probing'` 两个事实共同判定——源在在途被同址重导入替换
 *   （复用旧 id、`importedAt` 刷新）时，旧快照一律判不适用：既不写回也不回退新源的状态。
 */

/** 复核退避档：第一轮 10 分钟、第二轮 60 分钟。`attempts` 语义 = **已完成**的复核轮数：
 *  非 `review` 源首次网络类失败 → `attempts=0` + 10 分钟后做第一轮复核；`review` 源复核失败 →
 *  `attempts=1` + 60 分钟；`attempts=REVIEW_MAX_ROUNDS` → `nextAt=null`（停自动排期）。 */
export const REVIEW_BACKOFF_MS = [10 * 60_000, 60 * 60_000] as const
/** 复核轮数上限：**由退避档数派生**（两档 ⇒ 两轮），改档自动跟随；`reviewDueOf` 与分档都读它，不写字面量。 */
export const REVIEW_MAX_ROUNDS = REVIEW_BACKOFF_MS.length

/** 复核是否到期：**只有**「`review` 且排了未来时刻」才挡批量验证。
 *  缺键（旧库/未排期）视为立刻可跑；`nextAt=null`（两轮用尽）不再自动排期；非 `review` 一律可跑——
 *  批量验证是「用户点了一次验证」，不是自动复探，手动重验任何源都允许（显式单源探针完全不看这条）。 */
export function reviewDueOf(s: Pick<NovelSource, 'status' | 'probeReview'>, now: number): boolean {
  if (s.status !== 'review') return true
  const nextAt = s.probeReview?.nextAt
  if (nextAt === undefined) return true
  if (nextAt === null) return false
  return nextAt <= now
}

/** 一次探针启动前的结论快照：**必须原样交回同一发探针的结算/回退**。 */
interface ProbeSnapshot {
  status: SourceStatus
  statusDetail?: string
  /** 启动前已完成的复核轮数（这一发失败后据此决定是第几轮退避） */
  probeReview?: ProbeReview
  /** 启动时的入库代次：`SourceRegistry.replace` 每次替换都刷新。写回/回退前先比它。 */
  importedAt: number
}

interface InflightProbeEntry {
  readonly baseline: ProbeSnapshot
  readonly active: Set<ProbeSnapshot>
}

/** 探针结局：wire 面读数 + 落定后的源状态（`status: null` = 不适用，源在在途被同 id 新规则替换）。 */
export interface ProbeOutcome {
  result: ProbeResult
  status: SourceStatus | null
  skipped?: 'source-replaced'
}

/** 一次 verdict 的落定决定（纯数据）：`probeReview === undefined` = 不动旧排期、`null` = 删除、对象 = 写入。 */
interface ProbeDecision {
  status: SourceStatus
  statusDetail?: string
  probeReview: ProbeReview | null | undefined
}

/** 状态迁移表的**唯一实现**（纯函数）：上次状态 × 本次 verdict → 落定状态。 */
function decideProbe(prev: SourceStatus, prevReview: ProbeReview | undefined, r: ProbeResult): ProbeDecision {
  if (r.ok) return { status: 'verified', probeReview: null }
  const code = r.error?.code ?? 'Error'
  const message = r.error?.message ?? '探针未通过'
  const kind = r.error === undefined ? 'network' : PROBE_ERROR_KINDS[code]
  if (kind === 'rule') return { status: 'broken', statusDetail: message, probeReview: null }
  const reason = `${code}：${message}`
  if (prev === 'verified') {
    // 上一次可用结论还成立：网络类失败不推翻它，只把这次失败留在 detail 上。
    return { status: 'verified', statusDetail: `沿用上次可用结论（网络类失败）：${reason}`, probeReview: undefined }
  }
  // 首次网络类失败：先给 10 分钟那一档做第一轮复核；已是 review 才消耗 60 分钟档并累计轮数。
  if (prev !== 'review') {
    return {
      status: 'review',
      statusDetail: `待复核（网络类失败，${REVIEW_BACKOFF_MS[0] / 60_000} 分钟后首次复核）：${reason}`,
      probeReview: { attempts: 0, nextAt: r.probedAt + REVIEW_BACKOFF_MS[0] },
    }
  }
  const attempts = Math.min((prevReview?.attempts ?? 0) + 1, REVIEW_MAX_ROUNDS)
  const exhausted = attempts >= REVIEW_MAX_ROUNDS
  return {
    status: 'review',
    statusDetail: exhausted
      ? `复核两轮未成（维持待复核）：${reason}`
      : `复核第 ${attempts}/${REVIEW_MAX_ROUNDS} 轮未成：${reason}`,
    probeReview: { attempts, nextAt: exhausted ? null : r.probedAt + REVIEW_BACKOFF_MS[1] },
  }
}

/** 探针网络/规则适配器入参：只做一次搜索面探针（不碰注册表、不包运行时）。 */
export interface SourceProberDeps {
  registry: SourceRegistry
  execute(source: NovelSource, opts: { signal?: AbortSignal }): Promise<ProbeResult>
  now?: () => number
  /** 落盘失败策略（缺省只 retainWriteFailure 并把 writeError 交回调用方）。 */
  onWriteError?: (error: unknown) => void
}

export interface SourceProbeRun {
  outcome: ProbeOutcome
  /** 落定后的状态（写盘失败时取内存现值）。 */
  finalStatus: SourceStatus
  /** 落盘失败原因（状态已在内存落定，磁盘侧由注册表 writer 记账）。 */
  writeError?: unknown
}

/**
 * 托管探针（唯一入口）：开始写 `probing` · 源操作帧（同源多次求值复用一枚 worker）· 网络探针 ·
 * 取消/异常回退 · verdict 写回与落盘失败策略。调用方不再手搓 begin/abort/apply，也不再共改一张全局在途表。
 */
export class SourceProber {
  private readonly deps: SourceProberDeps
  /** 按源 id 的在途探针账：同源并发启动继承首个未结算探针的基准快照。 */
  private readonly inflight = new Map<string, InflightProbeEntry>()

  constructor(deps: SourceProberDeps) {
    this.deps = deps
  }

  /**
   * 托管一次探针：源不存在返回 `null`（与 setStatus 的 no-op 同语义）；
   * 探针异常 / 取消时先回退本次 `probing` 再原样抛出；写盘失败不抛，交回 `writeError`。
   */
  async probe(
    id: string,
    opts: { signal?: AbortSignal; onWriteError?: (error: unknown) => void; retainWriteError?: boolean } = {},
  ): Promise<SourceProbeRun | null> {
    const source = this.deps.registry.get(id)
    if (source === undefined) return null
    const prev = await this.begin(id, this.deps.now?.() ?? Date.now())
    let r: ProbeResult
    try {
      opts.signal?.throwIfAborted()
      r = await withSourceRuntime(() =>
        this.deps.execute(source, opts.signal === undefined ? {} : { signal: opts.signal }),
      )
      opts.signal?.throwIfAborted()
    } catch (e) {
      await this.abort(id, prev)
      throw e
    }
    const { outcome, writeError } = await this.apply(id, r, prev)
    if (writeError !== undefined) {
      if (opts.retainWriteError !== false) this.deps.registry.retainWriteFailure(writeError)
      const onWriteError = opts.onWriteError ?? this.deps.onWriteError
      onWriteError?.(writeError)
    }
    const finalStatus = outcome.status ?? this.deps.registry.get(id)?.status ?? 'unverified'
    return {
      outcome,
      finalStatus,
      ...(writeError === undefined ? {} : { writeError }),
    }
  }

  /** 探针启动：写 `probing`、保留旧 `statusDetail`、盖章 `lastProbedAt`，交回启动前的结论快照。
   *  同源并发启动继承首个未结算探针的基准快照；落盘失败只转 `retainWriteFailure`、不抛。 */
  private async begin(id: string, now: number): Promise<ProbeSnapshot | null> {
    let prev: ProbeSnapshot | null = null
    const undo: { fn: (() => void) | null } = { fn: null }
    try {
      await this.deps.registry.edit((tx) => {
        const s = this.deps.registry.get(id)
        if (s === undefined) return
        const existing = this.inflight.get(id)
        const before =
          existing === undefined
            ? undefined
            : ({ baseline: existing.baseline, active: new Set(existing.active) } satisfies InflightProbeEntry)
        if (existing !== undefined && s.status === 'probing' && existing.baseline.importedAt === s.importedAt) {
          prev = snapshotOf(existing.baseline)
          existing.active.add(prev)
        } else {
          prev = snapshotOf(s)
          this.inflight.set(id, { baseline: snapshotOf(prev), active: new Set([prev]) })
        }
        undo.fn = () => {
          if (before === undefined) this.inflight.delete(id)
          else this.inflight.set(id, before)
        }
        tx.setStatus(id, 'probing', prev.statusDetail, now)
      })
    } catch (e) {
      undo.fn?.()
      this.deps.registry.retainWriteFailure(e)
    }
    return prev
  }

  /** 取消 / 中断回退：退回启动前结论（`lastProbedAt` 不回退）；只在源仍停在自己这代的 `probing`、
   *  且同代没有其它在途探针时回退。落盘失败只转 `retainWriteFailure`、不抛。 */
  private async abort(id: string, prev: ProbeSnapshot | null): Promise<void> {
    if (prev === null) return
    try {
      await this.deps.registry.edit((tx) => {
        const cur = this.deps.registry.get(id)
        const entry = this.inflight.get(id)
        if (cur === undefined || cur.status !== 'probing') {
          if (entry !== undefined && (cur === undefined || entry.baseline.importedAt === prev.importedAt)) {
            entry.active.delete(prev)
            if (entry.active.size === 0) this.inflight.delete(id)
          }
          return
        }
        if (cur.importedAt !== prev.importedAt) return
        if (entry !== undefined && entry.baseline.importedAt === prev.importedAt) {
          if (!entry.active.has(prev)) return
          entry.active.delete(prev)
          if (entry.active.size > 0) return
          this.inflight.delete(id)
        }
        // lastProbedAt 取内存现值：begin 已盖过章，回退只退状态与原因，不退「探过」这件事。
        tx.setStatus(id, prev.status, prev.statusDetail, cur.lastProbedAt)
      })
    } catch (e) {
      this.deps.registry.retainWriteFailure(e)
    }
  }

  /** verdict → status 的唯一写口（读-判-写全在 edit 同步 recipe 内；代次守卫拒绝把旧快照写到新规则上）。 */
  private async apply(
    id: string,
    r: ProbeResult,
    prev: ProbeSnapshot | null,
  ): Promise<{ outcome: ProbeOutcome; writeError?: unknown }> {
    const state: { decided: ProbeDecision | null; replaced: boolean } = { decided: null, replaced: false }
    let writeError: unknown
    try {
      await this.deps.registry.edit((tx) => {
        const cur = this.deps.registry.get(id)
        const entry = this.inflight.get(id)
        if (prev !== null && cur !== undefined && cur.importedAt !== prev.importedAt) {
          if (entry !== undefined && entry.baseline.importedAt === prev.importedAt) {
            entry.active.delete(prev)
            if (entry.active.size === 0) this.inflight.delete(id)
          }
          state.replaced = true
          return
        }
        if (prev !== null && entry !== undefined && entry.baseline.importedAt === prev.importedAt) {
          entry.active.delete(prev)
          if (entry.active.size === 0) this.inflight.delete(id)
        }
        const baseline = prev === null && cur?.status === 'probing' ? entry?.baseline : undefined
        const settledSince =
          prev !== null && cur !== undefined && cur.importedAt === prev.importedAt && cur.status !== 'probing'
        const d = decideProbe(
          settledSince ? cur.status : (prev?.status ?? baseline?.status ?? cur?.status ?? 'unverified'),
          settledSince ? cur.probeReview : (prev?.probeReview ?? baseline?.probeReview ?? cur?.probeReview),
          r,
        )
        state.decided = d
        tx.setStatus(id, d.status, d.statusDetail, r.probedAt, d.probeReview)
      })
    } catch (e) {
      writeError = e
    }
    if (state.replaced) {
      return {
        outcome: { result: r, status: null, skipped: 'source-replaced' },
        ...(writeError === undefined ? {} : { writeError }),
      }
    }
    if (writeError !== undefined) {
      // 写盘失败时状态只落在内存（或源已不在）：落定读数以注册表现值为准，不拿未持久化的判定冒充结论。
      const status = this.deps.registry.get(id)?.status ?? 'unverified'
      return { outcome: { result: r, status }, writeError }
    }
    const outcome: ProbeOutcome =
      state.decided === null
        ? { result: r, status: this.deps.registry.get(id)?.status ?? null }
        : { result: r, status: state.decided.status }
    return { outcome }
  }
}

function snapshotOf(s: Pick<NovelSource, 'status' | 'statusDetail' | 'probeReview' | 'importedAt'>): ProbeSnapshot {
  return {
    status: s.status,
    ...(s.statusDetail === undefined ? {} : { statusDetail: s.statusDetail }),
    ...(s.probeReview === undefined
      ? {}
      : { probeReview: { attempts: s.probeReview.attempts, nextAt: s.probeReview.nextAt } }),
    importedAt: s.importedAt,
  }
}
