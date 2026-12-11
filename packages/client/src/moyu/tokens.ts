/** 摸鱼输入卡里的 token 着色。
 *
 *  宿主 composer 有两层「文字换色」：`draft-editor.ts` 的 CommandChip 把激活的命令画成
 *  一枚整词 chip（`ReferenceChip.module.css` 的 business 色），`decorations.ts` 的
 *  `scanTextRefs` 把草稿里命中的 `/名称`、`@路径` 纯文本引用也染成同一色。
 *  摸鱼这台输入卡是 textarea——CSS 不能只染几个字——所以像素归镜面层画：本模块只算
 *  「哪几段是 token」，渲染在 `MoyuStage` 的 mirror 里。
 *
 *  判据照抄宿主（正则语义与边界必须一致，否则同一行字在宿主变色、在摸鱼不变）：
 *  - 触发符在草稿开头或空白之后（`x/name` 不算），名字是 `[\w-]+`，不跨行；
 *  - `/name` 必须以空白或草稿结尾收口（`/name/x` 是路径、`/name。` 是正文）；
 *  - `@path` 带分隔符或扩展名才算路径；闭合引号整段收口，开口引号收到最后一个 `/`；
 *  - 裸 `@名称`、`/名称` 还要命中热词表（宿主输入触发器按会话聚合的那份名单）才算引用；
 *    热词表缺席时只剩语法可认的 `@路径`，与宿主的空表行为一致。
 */

/** 热词表：键是触发符，值是宿主那边认得的名字。 */
export type MoyuLexicon = ReadonlyMap<'/' | '@', readonly string[]>

/** 草稿里一枚待着色的区间。 */
export interface MoyuTokenRange {
  readonly start: number
  readonly end: number
  /** `command`＝领头的激活命令（宿主那枚 CommandChip）；`reference`＝纯文本引用。 */
  readonly kind: 'command' | 'reference'
}

/** 镜面层的一段：要么原样、要么是一枚 token。 */
export interface MoyuDraftSegment {
  readonly text: string
  readonly kind: 'plain' | 'command' | 'reference'
}

/** 草稿里已知的引用出现位（宿主的 Occurrence 子集，坐标是剪贴板播报文本）。 */
export interface MoyuOccurrenceSpan {
  readonly offset: number
  readonly length: number
}

const TEXT_REF_RE = /(^|\s)([/@])([\w-]+)/g
const PATH_TOKEN_RE = /(^|\s)(@(?:"[^"\n]*"?|[^\s"]\S*))/g
/** 结束句子而不是路径的标点（宿主 ui-reference 的 `@` 规则同一份）。 */
const TRAILING_PUNCTUATION = new Set('.,;:!?，。；：！？')
/** 不带分隔符 / 扩展名的 `@name` 不算路径，等热词表来认。 */
const PATH_LIKE_RE = /^@.*[/\\.]/u
/** `/name` 之后只许空白或草稿结尾，`/nfs-hg/xxx`、`/plan.md`、`/plan。` 都是正文。 */
const SLASH_TOKEN_END_RE = /^(?:\s|$)/

/**
 * `@path` 整枚 token 的结尾（与宿主一字不差）：闭合引号收到引号；不带引号的路径丢掉
 * 句末标点；开口引号（还在下钻目录）收到最后一个 `/`。
 * @param draft - 草稿全文。
 * @param start - token 里 `@` 的下标。
 * @param token - `start` 起的路径 token。
 * @returns 结束下标；不像路径时 undefined。
 */
function pathEnd(draft: string, start: number, token: string): number | undefined {
  if (!token.startsWith('@"')) {
    let length = token.length
    while (TRAILING_PUNCTUATION.has(token.charAt(length - 1))) length -= 1
    return PATH_LIKE_RE.test(token.slice(0, length)) ? start + length : undefined
  }
  if (token.length > 3 && token.endsWith('"')) return start + token.length
  const slash = token.lastIndexOf('/')
  if (slash < 0) return undefined
  let next = start + slash + 1
  while (TRAILING_PUNCTUATION.has(draft.charAt(next))) next += 1
  return next === draft.length || /\s/u.test(draft.charAt(next)) ? start + slash + 1 : undefined
}

/**
 * 扫草稿里的纯文本引用 token（宿主 `scanTextRefs` 的移植）。
 * @param draft - 草稿全文。
 * @param lexicon - 热词表；缺席的触发符不认任何名字。
 * @returns 按起点排好序的区间。
 */
export function scanMoyuPlainTokens(
  draft: string,
  lexicon: MoyuLexicon | undefined,
): Array<{ start: number; end: number; trigger: '/' | '@' }> {
  if (draft === '') return []
  // 热词表缺席只是「没有名字可认」，语法可认的 `@路径` 照旧（宿主拿空表也是这个结果）。
  const names: MoyuLexicon = lexicon ?? new Map()
  const out: Array<{ start: number; end: number; trigger: '/' | '@' }> = []
  TEXT_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TEXT_REF_RE.exec(draft)) !== null) {
    const trigger = match[2] === '/' ? '/' : '@'
    const name = match[3] ?? ''
    if (trigger === '/' && !SLASH_TOKEN_END_RE.test(draft.slice(match.index + match[0].length))) continue
    if (names.get(trigger)?.includes(name) !== true) continue
    const start = match.index + (match[1]?.length ?? 0)
    out.push({ start, end: start + 1 + name.length, trigger })
  }
  PATH_TOKEN_RE.lastIndex = 0
  let path: RegExpExecArray | null
  while ((path = PATH_TOKEN_RE.exec(draft)) !== null) {
    const start = path.index + (path[1]?.length ?? 0)
    const end = pathEnd(draft, start, path[2] ?? '')
    if (end !== undefined && !out.some((range) => range.start < end && range.end > start)) {
      out.push({ start, end, trigger: '@' })
    }
  }
  return out.sort((left, right) => left.start - right.start)
}

/**
 * 草稿上所有该着色的区间：领头的激活命令压过一切，宿主给的引用出现位次之，
 * 纯文本引用最后；重叠的只留优先级最高的那枚（不切开、不叠加）。
 * @param draft - 草稿全文。
 * @param options.commandToken - 激活命令的 claim token（带参数分隔符，如 `/goal `）。
 * @param options.occurrences - 宿主投影出来的引用出现位。
 * @param options.lexicon - 热词表。
 * @returns 按起点排序、互不重叠的区间。
 */
export function moyuDraftTokens(
  draft: string,
  options: {
    readonly commandToken?: string | undefined
    readonly occurrences?: readonly MoyuOccurrenceSpan[] | undefined
    readonly lexicon?: MoyuLexicon | undefined
  },
): readonly MoyuTokenRange[] {
  const ranked: Array<MoyuTokenRange & { readonly priority: number }> = []
  const command = options.commandToken?.trimEnd() ?? ''
  if (command !== '' && draft.startsWith(command)) {
    ranked.push({ start: 0, end: command.length, kind: 'command', priority: 0 })
  }
  for (const occurrence of options.occurrences ?? []) {
    const start = occurrence.offset
    const end = start + occurrence.length
    if (occurrence.length <= 0 || start < 0 || end > draft.length) continue
    if (start < command.length && command !== '') continue
    ranked.push({ start, end, kind: 'reference', priority: 1 })
  }
  for (const plain of scanMoyuPlainTokens(draft, options.lexicon)) {
    ranked.push({ start: plain.start, end: plain.end, kind: 'reference', priority: 2 })
  }
  ranked.sort((left, right) => left.start - right.start || left.priority - right.priority)
  const kept: MoyuTokenRange[] = []
  for (const range of ranked) {
    const previous = kept[kept.length - 1]
    if (previous !== undefined && range.start < previous.end) continue
    kept.push({ start: range.start, end: range.end, kind: range.kind })
  }
  return kept
}

/**
 * 把草稿切成镜面层要渲染的段（相邻同色不合并成一份判据，纯按区间切）。
 * @param draft - 草稿全文。
 * @param tokens - `moyuDraftTokens` 的结果（有序、不重叠）。
 * @returns 覆盖整份草稿的段序列；空草稿给空表。
 */
export function moyuDraftSegments(draft: string, tokens: readonly MoyuTokenRange[]): readonly MoyuDraftSegment[] {
  if (draft === '') return []
  const segments: MoyuDraftSegment[] = []
  let cursor = 0
  for (const token of tokens) {
    if (token.start > cursor) segments.push({ text: draft.slice(cursor, token.start), kind: 'plain' })
    segments.push({ text: draft.slice(token.start, token.end), kind: token.kind })
    cursor = token.end
  }
  if (cursor < draft.length) segments.push({ text: draft.slice(cursor), kind: 'plain' })
  return segments
}
