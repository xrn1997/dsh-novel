import type { ProbeErrorCode, ProbeResult } from '../../shared/wire.js'
export type { ProbeResult, ProbeErrorCode } from '../../shared/wire.js'
import { detailFieldsOf, hitsOfContexts } from '../bridge.js'
import { fetchSearchPage } from './search-face.js'
import { failureReceiptOf } from './failure.js'
import type { SearchFaceOptions } from './search-face.js'
import type { SourceRequest } from './source-request.js'
import type { SourceRegistry } from './sources.js'
import type { NovelSource } from '../types.js'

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
  source: NovelSource, request: SourceRequest,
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
        const fields = await detailFieldsOf(source, page.subEval, page.body, page.landedUrl,
          { onEmptyInit: 'no-book' })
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
      // 空书名、坏字段、规则来源档与搜索面同一份判据，探针不再自己读首条标题。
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
    return fail('RuleEvalError', rowsSeen
      ? `搜索列表有条目行但一行都装配不成书（关键词${keys.map((k) => `「${k}」`).join('')}均未装配出书目；段 ruleBookName: ${source.rules.ruleBookName}）`
      : `搜索列表 0 命中（关键词${keys.map((k) => `「${k}」`).join('')}均无结果；段 ruleBookList: ${source.rules.ruleBookList}）`, 0)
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

/** 探针结局：`result` 是 wire 面读数（HTTP 响应体原样），`status` 是这次 verdict 写回的源状态。
 *  `ok → verified / broken` 只在 `applyProbeResult` 里算一次；两个投影面只翻译/投影这个 outcome
 *  （HTTP 面写 `result`，工具面投影 `status`），谁也不再抄第二份算式。 */
export interface ProbeOutcome {
  result: ProbeResult
  status: 'verified' | 'broken'
}

/** verdict → status 的唯一写口：单点探针与批量探针共用。
 *  交出 outcome（而不是 void）：verdict→status 的判定只在这里发生一次，调用方读 `status`
 *  即可，不必把 `r.ok ? 'verified' : 'broken'` 再写一遍。 */
export async function applyProbeResult(
  registry: SourceRegistry, id: string, r: ProbeResult,
): Promise<ProbeOutcome> {
  const status = r.ok ? 'verified' : 'broken'
  await registry.edit((tx) => tx.setStatus(id, status, r.error?.message, r.probedAt))
  return { result: r, status }
}
