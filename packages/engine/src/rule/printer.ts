import { appendTail, braceRegion, jsRegionEnd, putRegionEnd } from '../grammar.js'
import { maskRegions, TEMPLATE_MARK } from './constants.js'
import { branchStartsWithAtInlineJs } from './cst.js'
import type { BranchIR, ReplaceIR, RuleIR } from './ir.js'
import type { CstNode } from './parser.js'

/**
 * 规则打印（书源规则编译前端的双模式出口）：**CST → 原串**（无损回写）与 **IR → 规范串**（可重读）。
 *
 * 两个模式的合同（property 门按此判）：
 *
 * - `printLossless(cst)`：先序遍历全部叶（带 `text` 且无子节点者）的 `text` 顺序拼接，**逐字节**等于原串。
 *   CST 是 trivia / 受保护区 / `@@` 折叠都保留的无损树，故这条对任意串恒成立；不重排、不裁剪。
 * - `printCanonical(ir, modeHint?)`：按 IR 构词成一条「重读同一 IR」的串。规范形会换串——链首 `-` 显式化、
 *   list 用途的 `+` 不再回写（IR 无此信息）、`##` 尾按两两配对重建、OnlyOne 收口成尾 `###`、顶层字面 `@`
 *   折叠成 `@@`——所以判据不是字节等价，而是「打印串重读的 IR 去 span 投影深等于原 IR」+ 幂等
 *   （`lower(ir)` 的 Plan 深等价由 conformance 门承担）。
 *   **`modeHint` 必须与 `analyze` 的同一形参一致**：`RuleIR.mode` 恒为 `'compat'`、IR 不携带 JSON 模式，
 *   而 JSON 模式的 jsonpath 支 `raws` 是**支文本原文**（`@json:` 前缀、`@` 开头都属原文）；compat 的
 *   `@@` 折叠在 raws 上与之同形。不给同一 `modeHint` 就会把 JSON 支当 compat 重编码，产出静默错串
 *   （raws 变、不幂等，`@@` 每轮翻倍）。
 *
 * 构词分工（尾的唯一拼串规则仍是 `grammar.appendTail`，不另造一套）：
 *
 * | 去向 | 规范形 | 判据 |
 * | --- | --- | --- |
 * | 组合符 | `||` / `&&` / `%%` 逐支连写；空支丢光后仍回写 `&&`/`%%` | `RuleIR.combinator` |
 * | 反序 | 链首一个 `-` | `RuleIR.reverse` |
 * | 段文本 | 逐段 `raws` 原样（受保护区文本不重编码） | `BranchIR.raws`（错误定位合同，见下） |
 * | 段间分隔 | 单个 `@`；模板态分支无分隔符（`@` 是字面） | 重读的段切分判据 |
 * | 顶层字面 `@` | 折叠成 `@@`（重读仍得一个 `@`） | `@@` 折叠口径 |
 * | 净化尾 | 每步 `##pattern##replacement`；空替换且 pattern 尾 `#` 时省略尾 `##`（`##pattern`） | `appendTail` 的 round-trip 自校验 + `###` 前瞻 |
 * | OnlyOne | 尾 `###`；尾文本已以 `#` 串结尾时只补一个 `#`（见 `onlyOneTail`） | `RuleIR.onlyOne` + `parseTails` 的剥一 `#` 口径 |
 * | AllInOne / regexRow | 整支原文（`pattern`/`raw` 取支文本而非元素 raw） | `BranchIR.raws` |
 * | JSON 模式 | `modeHint:'json'` 时 jsonpath 支整支原文；compat 时顶层字面 `@` 照常折成 `@@` | `jsonBranchOf` 的 raws + 调用方 modeHint |
 * | 片级尾 | 逐片 `printChain` + 逐片尾，**片间无分隔符**（边界由 JS 区文本承载）；`onlyOne` 仍只对最后一片收口 | `RuleIR.pieces`（单片则用根字段） |
 *
 * 为什么段文本取 `raws` 而不是按语义字段重排：IR 的 raws 是**错误定位合同**（与 segments 一一对应、
 * 逐字保留原文），**raws 进等价判据**（去 span 深等与 `lower` 深等均含 raws）；
 * 而同一段语义可对应多种原文形（`tag.a.-2` 与 `tag.a[-2]` 同为位置索引 -2；`@css:.x` 与 `css:.x`
 * 同为 css 段）。按字段重排必然改 raws，round-trip 就不再深等价；因此「规范形」落在分隔符与链级构词上，
 * **段文本取 raw 原样、不按语义字段重排**（doctor 那种「归一展示」是另一层）。段内原文只在需要时重编码
 * （顶层字面 `@`）。重读方（`lex → parseCst → analyze`）与构词方共用同一套词法边界判据（保护区端点取
 * `grammar` 的既有符号）。
 */
export function printLossless(cst: CstNode): string {
  const leaves: string[] = []
  // 叶的定义是「带 `text` 且无子节点」；空 `branch`/`tail`/`chain` 是没有 `text` 的结构节点，贡献零字符
  const walk = (node: CstNode): void => {
    if (node.children.length === 0) {
      if (node.text !== undefined) leaves.push(node.text)
      return
    }
    for (const child of node.children) walk(child)
  }
  walk(cst)
  return leaves.join('')
}

/** `RuleIR.combinator` → 规则文法里的组合符（无组合符时 IR 取 `first`，单支不打印）。 */
const COMBINATOR_TOKEN = {
  first: '||',
  and: '&&',
  zip: '%%',
} as const satisfies Record<RuleIR['combinator'], string>

/** 空白判据（与 lexer 的 trivia 同为 `\s`）：判断规范串首字符会不会被重读方的根级 trim 当 trivia 剥走。 */
const BLANK = /\s/

/**
 * 规范打印入口。`modeHint` 与 `analyze` 的同一形参同值（见文件头）；单参调用按 compat 处理。
 */
export function printCanonical(ir: RuleIR, modeHint?: 'json'): string {
  // 片级尾：逐片拼（片间不加分隔符——下一片的文本本身就是 JS 区，切分器按它断片）。片 2 起若以 `@js:`
  // 段打头，它前面那个 `@` 是**段界**（片边界），段的 raw 不含它；补回一个 `@` 才能让重读仍按 JS 区断片。
  if (ir.pieces !== undefined) {
    let text = ''
    for (let index = 0; index < ir.pieces.length; index++) {
      const piece = ir.pieces[index]
      if (piece === undefined) throw new Error('RuleIR.pieces 有空槽（合同被破坏）')
      const printed = printPiece(piece, modeHint)
      text += index > 0 && branchStartsWithAtInlineJs(piece.branches[0]) ? `@${printed}` : printed
    }
    return text
  }
  return printPiece(ir, modeHint)
}

/** 规范打印所需的一片字段（`RuleIR` 与 `RulePieceIR` 都满足）。 */
interface PrintablePiece {
  branches: BranchIR[]
  combinator: RuleIR['combinator']
  reverse: boolean
  replaces: ReplaceIR[]
  onlyOne: boolean
}

/** 一片（或单片规则）：链体 → 反序 → 逐尾 → OnlyOne 收口。 */
function printPiece(piece: PrintablePiece, modeHint?: 'json'): string {
  let text = printChain(piece, modeHint)
  if (piece.reverse) text = `-${text}`
  for (const step of piece.replaces) text = printTail(text, step)
  if (piece.onlyOne) text += onlyOneTail(text)
  return text
}

/**
 * OnlyOne 收口：默认叠尾 `###`。但 `parseTails` 的判据是「整串先看末三字符是否 `###`，再剥掉末位一个 `#`
 * 才切 `##`」——若文本本身已以 `#` 串结尾（只可能是 pattern 尾 `#` 的空替换尾，见 `printTail`），再叠三个 `#`
 * 会把这串里的 `#` 当分隔符从最左处左移切分（pattern 尾 `#` 被吃掉、空替换翻成「pattern 换 `#`」）。
 * 尾 `#` 串长度 ≥3 时它已构成末位三位 `###`，只需补一个 `#`：剥掉末位后恰好回到原文本，重扫同形。
 * 长度 2 时这串是空替换的分隔符 `##`（不是 pattern 内容），叠 `###` 只多出等价空尾片，保持现状。
 * 长度 1 时两条都不成立（`##` 与 `###` 必粘连），文法无法表出该 IR，按破合同抛。
 */
function onlyOneTail(text: string): string {
  const hashes = trailingHashRun(text)
  if (hashes === 0) return '###'
  if (hashes === 1) {
    throw new Error(
      `规范打印：OnlyOne 与以 # 结尾的 pattern 尾不可兼得（尾部 # 串长度 1，文法无法表出）：${JSON.stringify(text)}`,
    )
  }
  return hashes >= 3 ? '#' : '###'
}

/** 文本末尾连续 `#` 的长度（OnlyOne 标志拼串的边界判据）。 */
function trailingHashRun(text: string): number {
  let count = 0
  for (let index = text.length - 1; index >= 0; index--) {
    if (text.charAt(index) !== '#') break
    count++
  }
  return count
}

/**
 * 链体：各支按 `combinator` 连写。空支会在语义分析里被丢弃，故「`and`/`zip` 却只剩一支（或零支）」也是
 * 可达 IR：为保 round-trip，组合符照写（`||` 与缺省同档，`first` 不写）。
 */
function printChain(ir: { branches: BranchIR[]; combinator: RuleIR['combinator'] }, modeHint?: 'json'): string {
  if (ir.branches.length === 0) {
    return ir.combinator === 'first' ? '' : COMBINATOR_TOKEN[ir.combinator]
  }
  let out = ''
  for (let index = 0; index < ir.branches.length; index++) {
    const branch = ir.branches[index]
    if (branch === undefined) throw new Error('RuleIR 分支数组有空槽（合同被破坏）')
    if (index > 0) out += COMBINATOR_TOKEN[ir.combinator]
    out += printBranch(branch, modeHint)
  }
  if (ir.branches.length === 1 && ir.combinator !== 'first') out += COMBINATOR_TOKEN[ir.combinator]
  // 分支首 raw 以前导空白开头（探针 `@\tcss:.x`：段界 `@` 之后第一个 raw 是 `\tcss:.x`）时，链体首字符就是
  // 那段空白：重读方的根级 trim 会把串首空白当 trivia 剥走（链首 `-` 则先被 prefix 区的 trim 吃掉），raws
  // 随之变形、round-trip 不再深等。这里补回一个段界 `@`——链首 `@` 只产出一个空段界、不产段，空白因此留在
  // 段内；其余可达 IR 的首字符都不是空白，规范形不变（幂等）。
  if (out !== '' && BLANK.test(out.charAt(0))) out = `@${out}`
  return out
}

/**
 * 一条分支：`raws` 与 `segments` 一一对应是 IR 合同；段文本取 `raws`，只在顶层字面 `@` 处折叠重编码。
 * 模板态分支的 `@` 是字面、段只在保护区边界断开，故支内元素之间不加分隔符。
 */
function printBranch(branch: BranchIR, modeHint?: 'json'): string {
  if (branch.raws.length !== branch.segments.length) {
    throw new Error(
      `BranchIR 的 raws 与 segments 不一一对应（无损合同被破坏）：raws=${branch.raws.length}，segments=${branch.segments.length}`,
    )
  }
  if (branch.raws.length === 0) return ''
  // AllInOne 行 / regexRow 行整支按**原文**成段（`pattern`/`raw` 取支文本而非元素 raw）：`@`/`##`/`||`
  // 都是文本内的字面字符，重编码会改坏 pattern/raw，故整支原样回写。
  const only = branch.segments.length === 1 ? branch.segments[0] : undefined
  if (only !== undefined && (only.kind === 'allinone' || only.kind === 'regexRow')) return branch.raws.join('')
  // JSON 模式的 jsonpath 支：raws 就是支文本原文（`@json:` 前缀、`@` 开头都属原文），整支原样回写。
  // 只有拿到与 analyze 同一 modeHint 才能这么读：compat 的 `@@` 折叠在 raws 上与之**同形**（IR 不带 mode），
  // 不区分就会把原文里的 `@` 再折成 `@@`——重读后 raws 变、每轮打印翻倍。
  if (modeHint === 'json' && only !== undefined && only.kind === 'jsonpath') return branch.raws.join('')
  const candidate = branch.raws.join('@')
  if (isTemplateBranch(candidate)) return branch.raws.join('')
  return printEscapedRaws(branch.raws)
}

/** 支文本是否模板态：受保护区先掩成空格，再只看区外标记（与 parser 同序）。 */
function isTemplateBranch(text: string): boolean {
  return TEMPLATE_MARK.test(maskRegions(text))
}

/**
 * 非模板态分支的段文本编码：保护区原样跳过；顶层字面 `@` 折叠成 `@@`（重读仍得一个 `@`）。
 * 引号/方括号深度内的 `@` 是字面，原样保留。上下文只按字符推进，不重扫保护区内部。
 */
function printEscapedRaws(raws: readonly string[]): string {
  const chunks: string[] = []
  let quote = ''
  let depth = 0
  for (let index = 0; index < raws.length; index++) {
    if (index > 0) chunks.push('@')
    const raw = raws[index]
    if (raw === undefined) throw new Error('BranchIR 的 raws 有空槽（合同被破坏）')
    let cursor = 0
    while (cursor < raw.length) {
      const regionEnd = regionEndAt(raw, cursor)
      if (regionEnd !== null) {
        chunks.push(raw.slice(cursor, regionEnd))
        cursor = regionEnd
        continue
      }
      const ch = raw.charAt(cursor)
      if (ch === '@') {
        chunks.push(quote === '' && depth === 0 ? '@@' : '@')
        cursor++
        continue
      }
      chunks.push(ch)
      if (quote !== '') {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '[' || ch === '(') {
        depth++
      } else if (ch === ']' || ch === ')') {
        if (depth > 0) depth--
      }
      cursor++
    }
  }
  return chunks.join('')
}

/** 受保护区终点（`<js>…</js>` 块 / 段首内联 `js:` / `@put:{…}` 值区 / `{{…}}`）——端点全部复用 grammar。
 *  规范串的 `@` 折叠要按区跳过（区文本原样保留），故这里保留逐位置的终点判据；掩码本身在 `constants.ts`。 */
function regionEndAt(text: string, index: number): number | null {
  const jsEnd = jsRegionEnd(text, index)
  if (jsEnd !== null) return jsEnd
  const putEnd = putRegionEnd(text, index)
  if (putEnd !== null) return putEnd
  const brace = braceRegion(text, index)
  if (brace !== null) return brace.end
  return null
}

/** 一个净化尾：`##pattern##replacement`；构词与自校验都走 `grammar.appendTail`（唯一拼串点）。
 *
 *  唯一的形态例外：**空替换 + pattern 以 `#` 结尾**。这时 `##pattern##` 的末三字符是 `###`（pattern 尾 `#`
 *  与尾分隔符粘连），重读方 `parseTails` 会先判 OnlyOne、把 pattern 尾的 `#` 当分隔符吃掉（`x#→空` 翻成
 *  onlyOne + `x→空`）——`appendTail` 的自校验正是这么报「与 `##` 文法粘连」的。空替换本就不需要尾分隔符，
 *  `##pattern` 重读仍是「pattern 换空串」，故这一形省略尾 `##`，不走下面的 warning 回退（回退拼出的仍是
 *  粘连形，看似照抄 appendTail，实际产出静默错串）。 */
function printTail(rule: string, step: ReplaceIR): string {
  if (step.flags !== '') {
    throw new Error(`规范打印：规则级替换尾 flags 非空（IR 合同被破坏）：${JSON.stringify(step.flags)}`)
  }
  if (step.replacement === '' && step.pattern.endsWith('#')) return `${rule}##${step.pattern}`
  const result = appendTail(rule, step.pattern, step.replacement)
  if (result.warning === null) return result.rule
  // `appendTail` 的自校验以 `parseTails` 为基，而 `parseTails` 先对**整串** trim 再切尾：规范打印的链体末尾
  // 或前一步替换末尾可能带属于 raw 的空白（如 `text ##甲` 的链体 raw `text `），trim 会把它从基串剥掉，
  // 于是自校验报「与 ## 文法粘连」，重读其实一致。这里退回与 appendTail 相同的拼串式，不造第二套尾规则；
  // 可达 IR 的 pattern/replacement 不含规则级 `##`（parseTails 已切走），故拼接可回读。
  return `${rule}##${step.pattern}##${step.replacement}`
}
