import type { EngineValue, Facet, Segment, SegmentLoc } from './types.js'
import { RegexDeadlineError, RuleEvalError } from './errors.js'
import { compileUserRegex, guardedMatchAll } from './regex-guard.js'

/**
 * AllInOne 整页正则（口径：二维不压平）。
 *
 * - 对整页文本全局扫描（自动补 `g`）；每个匹配 → 一行 `rows`，行内是 **group 0 + 捕获组 1..n**；
 *   无捕获组 → 单元素行 `[fullMatch]`；未参与的 `(x)?` 组落 `''`。
 * - 产物 `rows: string[][]` 永不压平——字段映射按组号由调用方做（`service`/工具层走 `bridge.rowParts`：
 *   条目 = 组 1..n，group 0 只供字段规则的 `$n` 绑定，见 `regex-row.ts`）。
 * - 零匹配 → `List{items:[]}`（整页扫不到的合法零条目，区别于段级 Miss）。
 * - 非法正则 → RuleEvalError（hits=0，段级定位）；零长度匹配强制 `lastIndex++` 前进防死循环。
 * - `-` 反序前缀与首 `:` 由 parse/evaluate 层处理，此处不参与。
 *
 * **多阶段 `&&`**（阶段取元素与输入格式同序）：非末段把该阶段全部匹配的 group(0) 按文档序拼接，
 * 作为下一阶段的输入文本；末段每条匹配产一行 group0..groupN（不退化成「只取首匹配」）。任一段零匹配
 * → 空 List：阶段链短路，不把空串喂给下一段正则（那会把「这一阶段没有」读成「下一阶段扫了空页」）。
 * 裸切后一个可执行阶段都没有（pattern 只是 `&&`）→ 带段级定位的 `RuleEvalError`：空结果冒充失败是本仓
 * 的最高罪，不静默空 List。
 */

/**
 * 阶段切分单点：**裸切**（逐段 trim、滤空，不做字符类/引号/正则字面量防护）。词法感知的切分会造第二语义：
 * 同一个 `&&` 在「正则内部」与「阶段分隔」两处读法不同，书源无从判断。
 */
function stagesOf(pattern: string): string[] {
  return pattern.split('&&').map((stage) => stage.trim()).filter((stage) => stage !== '')
}

/** 单阶段编译 + 整页扫描：非法正则/死线都包成带段级定位的 RuleEvalError（档位与既有单正则路径相同）。 */
function matchStage(
  pattern: string, flags: string, text: string, loc: SegmentLoc, facet: Facet,
): string[][] {
  let re: RegExp
  try {
    // 版首 Java 行内标志（`(?s)` / `(?i)`…）由 regex-guard 的唯一构造口归一化并入 flags，本文件不另剥一份
    re = compileUserRegex(pattern, flags.includes('g') ? flags : `g${flags}`)
  } catch (e) {
    throw new RuleEvalError(
      `AllInOne 正则非法：${(e as Error).message}（模式: ${JSON.stringify(pattern)}）`,
      { ...loc, facet, hits: 0 },
    )
  }
  // 整页扫描走死线守卫：合法但病态的正则只许废掉这一条规则，不许把主线程钉住（见 regex-guard）
  try {
    return guardedMatchAll(re, text)
  } catch (e) {
    if (!(e instanceof RegexDeadlineError)) throw e
    throw new RuleEvalError(
      `AllInOne 正则求值超时（疑似灾难性回溯）：${pattern}`,
      { ...loc, facet, hits: 0 },
    )
  }
}

export function evalAllInOne(
  seg: Extract<Segment, { kind: 'allinone' }>,
  page: string,
  loc: SegmentLoc,
  facet: Facet,
): EngineValue {
  // 单阶段保留快路径：规则里没有 `&&` 时 pattern 一字不动（含首尾空白），行为与抬版前逐字节相同
  if (!seg.pattern.includes('&&')) {
    const rows = matchStage(seg.pattern, seg.flags, page, loc, facet)
    return rows.length > 0 ? { kind: 'matches', rows } : { kind: 'list', items: [] }
  }

  const stages = stagesOf(seg.pattern)
  // 裸切后没有可执行阶段（pattern 只是 `&&` 分隔符）：阶段链一次都没跑 → **不静默空 List**（宁炸不猜，
  // 空结果冒充失败是本仓最高罪），带段级定位抛 RuleEvalError
  if (stages.length === 0) {
    throw new RuleEvalError(
      `AllInOne 阶段切分后没有可执行阶段（模式: ${JSON.stringify(seg.pattern)}）`,
      { ...loc, facet, hits: 0 },
    )
  }
  let cur = page
  for (const [index, stage] of stages.entries()) {
    const rows = matchStage(stage, seg.flags, cur, loc, facet)
    if (index === stages.length - 1) {
      return rows.length > 0 ? { kind: 'matches', rows } : { kind: 'list', items: [] }
    }
    if (rows.length === 0) return { kind: 'list', items: [] }
    cur = rows.map((row) => row[0] ?? '').join('')
  }
  return { kind: 'list', items: [] }
}
