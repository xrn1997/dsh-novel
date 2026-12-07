import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { must } from './support/fixture.js'

/**
 * 仓内方向守卫：`docs/architecture.md` §2「Node 半的分层与依赖方向」（外加浏览器半那条）
 * 的机器版——§4 是语义的主人清单，不是方向表。
 *
 * 为什么要有这一道：「services 不许反向 import api」若只靠人眼与一次 grep 守着，破了
 * 不会有任何东西变红；跨插件那一头有 `tsdown.config.ts` 的 dsh-novel-bundle-purity，
 * 仓内这一头由本门补上。本门随 `pnpm test` 跑，不额外要一条命令。
 *
 * 为什么不用 dependency-cruiser：它的 engines 是 ^22 / ^24 / >=26，本机 node 25 直接拒跑
 * ——装上来跑不起来的闸不算闸。这里只取本仓真正需要的那一小截（静态 import 的方向、值环、
 * wire 的运行时依赖），与 copy-guard 同用 ts 的 AST，不引新依赖。
 *
 * 射程：静态 import 与所有 `export ... from`。动态 import 本门看不见方向，故单独管：不许指仓内，
 * 且出现新动态 import 必须登记进 `DYNAMIC_IMPORTS_OK`（现存唯一一处只够 `node:worker_threads`
 * ——沙箱的 worker 惰性装载）。
 */

const SRC = fileURLToPath(new URL('../src', import.meta.url))

/** 一条 import 边：所在文件（`src/` 前缀、`/` 分隔）、被引 specifier、是否只在类型面 */
type Edge = { from: string; spec: string; typeOnly: boolean }

/** 边上的具名绑定：`import { a, type B }` 的两项各记 typeOnly；`export *` 没有具名绑定（starred）。 */
type ImportBinding = { name: string; typeOnly: boolean }

/** 文件级边 + 具名绑定（见 `collectImports`）。 */
type ImportRef = Edge & { names: readonly ImportBinding[]; starred: boolean }

/** 层名即 `src/` 下的一级目录；根上的 `index.ts`（组合根）与 `config.ts` 归 'root' */
const layerOf = (rel: string): string => {
  const seg = rel.split('/')[1] ?? ''
  return /\.(ts|tsx)$/.test(seg) ? 'root' : seg
}

/** from 层不许够到的 to 层（允许：向下、向 shared、root 够一切） */
const FORBIDDEN: ReadonlyArray<{ from: string; to: readonly string[]; why: string }> = [
  { from: 'engine', to: ['services', 'api', 'tools', 'client'], why: '规则引擎不认识服务与界面' },
  { from: 'services', to: ['api', 'tools', 'client'], why: '服务层不许够路由面与工具面' },
  { from: 'api', to: ['tools', 'client'], why: 'HTTP 面与 AI 工具面各自独立，不许互抄' },
  { from: 'tools', to: ['api', 'client'], why: '同上' },
  { from: 'shared', to: ['engine', 'services', 'api', 'tools', 'client'], why: 'shared 是两半共同的叶子' },
  { from: 'client', to: ['api', 'services', 'engine', 'tools'], why: '浏览器半只经 shared/wire 与 Node 半对话' },
]

/** 收一个文件的静态 import 与所有 `export ... from` 边，连同**具名绑定**。
 *  `import type { X }` 的标志在 importClause 上（不在声明节点上——读错过一次，整仓的类型边
 *  会全数冒充值边、凭空长出几个环）；行内 `import { type X, Y }` 按值边算：宁可多认一条边，
 *  不可漏认一条方向。具名 re-export 同样收；只有全类型 specifier 才算类型边。
 *
 *  方向判「文件到文件」，故 `edgesOf` 只取前三列；前端那半还要判「从判据单点取了哪个符号」，
 *  所以这里是两者的共同采集点——只走一遍 AST，别让两处各认一遍 typeOnly。 */
function collectImports(rel: string, code: string): ImportRef[] {
  const file = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true)
  const out: ImportRef[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const names: ImportBinding[] = []
      const bindings = clause?.namedBindings
      if (bindings !== undefined) {
        if (ts.isNamedImports(bindings)) {
          // `x as y`：来源符号在 propertyName，`name` 是本地别名——符号面判来源（本地名会冒充单点符号）
          for (const el of bindings.elements) names.push({ name: (el.propertyName ?? el.name).text, typeOnly: el.isTypeOnly })
        } else {
          names.push({ name: bindings.name.text, typeOnly: false })
        }
      }
      out.push({
        from: rel,
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        typeOnly: clause?.phaseModifier === ts.SyntaxKind.TypeKeyword,
        names,
        starred: false,
      })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const clause = node.exportClause
      const named = clause !== undefined && ts.isNamedExports(clause)
      const names: ImportBinding[] = []
      if (clause !== undefined && ts.isNamedExports(clause)) {
        // 同上：`export { x as y }` 的来源符号在 propertyName
        for (const el of clause.elements) names.push({ name: (el.propertyName ?? el.name).text, typeOnly: el.isTypeOnly })
      }
      out.push({
        from: rel,
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        typeOnly: node.isTypeOnly || (named && clause.elements.every((e) => e.isTypeOnly)),
        names,
        starred: !named,   // `export * from`：没有具名绑定，符号面不可见
      })
    }
    ts.forEachChild(node, walk)
  }
  walk(file)
  return out
}

/** 文件级边：`collectImports` 去掉具名绑定那一列。 */
function edgesOf(rel: string, code: string): Edge[] {
  return collectImports(rel, code).map((e) => ({ from: e.from, spec: e.spec, typeOnly: e.typeOnly }))
}

/** 取自测样本的第一项：样本长度由构造决定，取不到即本门自身失效——响亮抛，不静默读 undefined */
function firstOf<T>(items: readonly T[], what: string): T {
  const v = items[0]
  if (v === undefined) throw new Error(`自测样本为空：${what}`)
  return v
}

/** specifier 折成仓内相对路径（纯词法，不碰真实 fs——合成负例要在没有磁盘文件时也解析得动）；
 *  非仓内（npm、宿主平台模块、Node 内建）返回 null */
function resolveSpec(fromRel: string, spec: string, exists: (p: string) => boolean): string | null {
  if (!spec.startsWith('.')) return null
  const segs = fromRel.split('/').slice(0, -1).concat(spec.split('/'))
  const out: string[] = []
  for (const s of segs) {
    if (s === '' || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  // 桶形 specifier（`../engine/index.js` / `./copy/index.js`）要按 `<dir>/index.ts(x)` 找：
  // 早先那版先剥掉尾上的 `index` 再去旁找 `engine.ts`，整类桶边在图上失明（方向与值环一起假绿）。
  const stem = out.join('/').replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '')
  for (const cand of [`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`]) {
    if (exists(cand)) return cand
  }
  return null
}

type Violation = { kind: 'direction' | 'cycle' | 'wire'; where: string; detail: string }

/** 纯函数：给定「相对路径 → 边」的图，报方向违例、wire 运行时依赖与值环（按强连通分量报） */
function checkGraph(edgesByFile: ReadonlyMap<string, readonly Edge[]>): Violation[] {
  const files = [...edgesByFile.keys()]
  const exists = (p: string): boolean => files.includes(p)
  const out: Violation[] = []

  for (const [file, edges] of edgesByFile) {
    const from = layerOf(file)
    const runtime = edges.filter((e) => !e.typeOnly)
    if (file === 'src/shared/wire.ts' && runtime.length > 0) {
      out.push({ kind: 'wire', where: file, detail: `wire.ts 要零运行时依赖，却有 ${runtime.length} 条值 import` })
    }
    for (const e of edges) {
      const target = resolveSpec(file, e.spec, exists)
      if (target === null) continue
      const bad = FORBIDDEN.find((r) => r.from === from && r.to.includes(layerOf(target)))
      if (bad !== undefined) {
        out.push({ kind: 'direction', where: `${file} -> ${target}`, detail: `${from} 不许够 ${layerOf(target)}（${bad.why}）` })
      }
    }
  }

  // 值环：类型边不参与——类型互相引用在 TS 里合法，不制造「两个主人」
  const adj = new Map<string, string[]>()
  for (const [file, edges] of edgesByFile) {
    adj.set(file, edges.filter((e) => !e.typeOnly)
      .map((e) => resolveSpec(file, e.spec, exists))
      .filter((t): t is string => t !== null))
  }
  for (const scc of strongComponents(adj)) {
    out.push({ kind: 'cycle', where: scc.join(' '), detail: `${scc.length} 个模块互相依赖成环` })
  }
  return out
}

/** Tarjan 强连通分量：只报非平凡环（成员数多于一个，或自环）。按环成员集合定形，
 *  环内再加一条边不改变读数——基线才不会天天漂 */
function strongComponents(adj: ReadonlyMap<string, readonly string[]>): string[][] {
  let counter = 0
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const sccs: string[][] = []
  const strong = (node: string): void => {
    index.set(node, counter); low.set(node, counter); counter += 1
    stack.push(node); onStack.add(node)
    for (const next of adj.get(node) ?? []) {
      if (!index.has(next)) {
        strong(next)
        low.set(node, Math.min(must(low.get(node), 'low[node]'), must(low.get(next), 'low[next]')))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(must(low.get(node), 'low[node]'), must(index.get(next), 'index[next]')))
      }
    }
    if (low.get(node) === index.get(node)) {
      const comp: string[] = []
      for (;;) {
        const m = must(stack.pop(), 'SCC 栈顶')
        onStack.delete(m)
        comp.push(m)
        if (m === node) break
      }
      // 单成员分量才算得自环：成员缺席（空分量不可能出现）即不算，别把「没有成员」读成自环
      const only = comp.length === 1 ? comp[0] : undefined
      const selfLoop = only !== undefined && (adj.get(only) ?? []).includes(only)
      if (comp.length > 1 || selfLoop) sccs.push(comp.sort())
    }
  }
  for (const node of adj.keys()) if (!index.has(node)) strong(node)
  return sccs
}

/** 真图：src/** 全量，路径统一成 `src/…` 的 `/` 分隔形态 */
const walkDir = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const abs = join(dir, name)
  if (statSync(abs).isDirectory()) return walkDir(abs)
  return /\.(ts|tsx)$/.test(name) ? [abs] : []
})

const REAL = new Map<string, string>(
  walkDir(SRC).map((abs) => [`src/${abs.slice(SRC.length + 1).split(sep).join('/')}`, readFileSync(abs, 'utf8')]),
)
const REAL_EDGES = (): Map<string, Edge[]> =>
  new Map([...REAL].map(([rel, code]) => [rel, edgesOf(rel, code)]))
/** 同一张真图、带具名绑定：前端方向表要判「从引擎判据单点取了哪个符号」 */
const REAL_IMPORTS = (): Map<string, readonly ImportRef[]> =>
  new Map([...REAL].map(([rel, code]) => [rel, collectImports(rel, code)]))

/** 允许出现动态 import 的文件（本门看不见动态边的方向，新出现即红、登记后再放行）：
 *  `js-sandbox.ts` 的那处只够 `node:worker_threads`（沙箱 worker 惰性装载）；
 *  `webview.ts` 的那处只够 `playwright-core`（真浏览器按需加载——它只在书源要用浏览器时才是依赖）；
 *  `agent-surface.ts` 的那处只够 `@deepseek-ai/dsh-tools/pipeline`（新宿主的分面注册表按需装载：
 *  静态 import 会让旧宿主在模块求值前就炸掉，`ADR-0163`） */
const DYNAMIC_IMPORTS_OK = new Set<string>([
  'src/engine/js-sandbox.ts',
  'src/services/http/webview.ts',
  'src/tools/agent-surface.ts',
])

// ── 编译前端的文件级方向（前端 = `src/engine/rule/*` + 组合根 `compiler.ts`）──────────

/** 前端文件全集：`src/engine/rule/*` 是前端内部，`compiler.ts` 是组合根、唯一对外入口。 */
const isFrontendFile = (rel: string): boolean =>
  rel.startsWith('src/engine/rule/') || rel === 'src/engine/compiler.ts'

/** 前端内部：只有 `src/engine/rule/*`。外部（evaluator/services）只许经 `compiler.ts` 用前端。 */
const isFrontendInternal = (rel: string): boolean => rel.startsWith('src/engine/rule/')

/**
 * 文件级方向表：仿上面 `FORBIDDEN` 的「一行 = 一个主体 + 一组 to + why」形状，但 to 写成**允许**表。
 *
 * 为什么按文件而不是按层：前端八枚文件的阶段次序是文件级事实（`lexer → parser → semantic`，
 * `lowering` / `printer` 只消费下游产物，`constants` 是判据叶子），按 `src/` 一级目录判层的 `FORBIDDEN` 看不见
 * 「`ir` 反过来够 `semantic`」这种同层反边。为什么是允许表：真实边很稀（9 个文件、每个至多 5 条），
 * 列禁止会散成一张 9×8 的大表；允许表还自带「新增依赖必须显式登记」的口径。
 *
 * 条目按**真实 import 图**登记（R6/R29）：`semantic → lexer` 是 `+` 还原重切的直连捷径，
 * 登记为允许边，不得按「lexer→parser→semantic」的相邻链假设建表。
 */
type FrontendRow = {
  from: string
  /** 允许 import 的兄弟文件（类型面取用即可满足这一条）。 */
  allowed: readonly string[]
  /** `allowed` 里允许**值** import 的兄弟；其余只许类型面（擦除后不留运行期耦合）。 */
  value: readonly string[]
  why: string
}

const RULE_FRONTEND_DIRECTION: readonly FrontendRow[] = [
  {
    from: 'src/engine/rule/ir.ts',
    allowed: [],
    value: [],
    why: 'ir 是类型根：谁都能取它，它不 import 任何兄弟（`wholeSpan` / `irOfParsed` 这类运行时 helper 只给测试与镜像用，生产值边仍禁）',
  },
  {
    from: 'src/engine/rule/constants.ts',
    allowed: [],
    value: [],
    why: '前端常量与受保护区掩码的唯一住址：只吃文法区界（引擎判据单点），不依赖任何兄弟',
  },
  {
    from: 'src/engine/rule/diagnostics.ts',
    allowed: ['src/engine/rule/ir.ts'],
    value: [],
    why: '诊断名册只借 IR 的严重级类型',
  },
  {
    from: 'src/engine/rule/lexer.ts',
    allowed: ['src/engine/rule/ir.ts'],
    value: [],
    why: '词法器只产 token 与 IR 的 Pos/Span',
  },
  {
    from: 'src/engine/rule/parser.ts',
    allowed: ['src/engine/rule/constants.ts', 'src/engine/rule/ir.ts', 'src/engine/rule/lexer.ts'],
    value: ['src/engine/rule/constants.ts'],
    why: 'parser 吃词法 token（类型面）、产 CST，模板标记与受保护区掩码取常量单点',
  },
  {
    from: 'src/engine/rule/cst.ts',
    allowed: ['src/engine/rule/ir.ts', 'src/engine/rule/parser.ts'],
    value: [],
    why: 'CST 读法的共享实现：只吃 parser / ir 的形状，尾配对复用 rule-lexeme 单点',
  },
  {
    from: 'src/engine/rule/semantic.ts',
    allowed: [
      'src/engine/rule/constants.ts',
      'src/engine/rule/cst.ts',
      'src/engine/rule/diagnostics.ts',
      'src/engine/rule/ir.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/parser.ts',
    ],
    value: [
      'src/engine/rule/constants.ts',
      'src/engine/rule/cst.ts',
      'src/engine/rule/diagnostics.ts',
      'src/engine/rule/ir.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/parser.ts',
    ],
    why: '语义层消费词法与 CST；`+` 还原重切直连 lexer（R29 真实边，非相邻链），模板标记与掩码取常量单点，`indexIr` 是 ir 的纯形状 helper',
  },
  {
    from: 'src/engine/rule/lowering.ts',
    allowed: ['src/engine/rule/ir.ts'],
    value: [],
    why: 'lowering 只吃 IR、产 ParsedRule',
  },
  {
    from: 'src/engine/rule/printer.ts',
    allowed: ['src/engine/rule/constants.ts', 'src/engine/rule/cst.ts', 'src/engine/rule/ir.ts', 'src/engine/rule/parser.ts'],
    value: ['src/engine/rule/constants.ts', 'src/engine/rule/cst.ts'],
    why: 'printer 只读 IR 与 CST 类型，不回头调语义；模板态与掩码取常量单点，片头 `@js:` 判据取 cst 共享实现',
  },
  {
    from: 'src/engine/rule/extended.ts',
    allowed: [
      'src/engine/rule/cst.ts',
      'src/engine/rule/ir.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/lowering.ts',
      'src/engine/rule/parser.ts',
      'src/engine/rule/printer.ts',
      'src/engine/rule/semantic.ts',
    ],
    value: [
      'src/engine/rule/cst.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/lowering.ts',
      'src/engine/rule/parser.ts',
      'src/engine/rule/printer.ts',
      'src/engine/rule/semantic.ts',
    ],
    why: 'extended 前端只做 opt-in：lex → parseCst(extended) → 逐支 analyzeBranchNode → Pratt 树 + 规范打印；不碰 compat 路径',
  },
  {
    from: 'src/engine/compiler.ts',
    allowed: [
      'src/engine/rule/extended.ts',
      'src/engine/rule/ir.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/lowering.ts',
      'src/engine/rule/parser.ts',
      'src/engine/rule/semantic.ts',
    ],
    value: [
      'src/engine/rule/extended.ts',
      'src/engine/rule/lexer.ts',
      'src/engine/rule/lowering.ts',
      'src/engine/rule/parser.ts',
      'src/engine/rule/semantic.ts',
    ],
    why: '组合根按 lex→parseCst→analyze→lower 串四段，另持 extended 独立入口 compileExtendedRule（不进缓存）；只许向下',
  },
]

/** 一个前端文件对某判据单点的取值授权：只许列出的符号（整条类型面不受本名单管）。 */
type EngineImportGrant = { file: string; symbols: readonly string[] }

/**
 * 前端能取的「引擎判据单点」：模块 → **谁**能取 + **取哪些**符号。
 *
 * 判据（不属于本表）：编译前端把规则串切分/配对/用途裁决搬进自己内部，但**判据符号**仍复用既有单点
 * （`grammar.ts` 的文法区界、`rule-lexeme.ts` 的段切分词素、`select.ts` 的取值终端判据），不抄第二份。
 * **只登记现状真在取的符号**：预登记没人用的符号（如 `isJsonRule`）会让人误以为依赖已存在；首次使用再加行。
 * 按**真实现状逐文件写死**：`grammar.ts` 只许 `compiler.ts` 取文法口；`rule-lexeme.ts` 只许 `semantic.ts`
 * 取段切分词素；`select.ts` 只许 `compiler.ts` 取取值终端判据（用途判据里判显式取值尾）；
 * 其余前端文件不得取——多给一分授权就是放宽判据。名单外的模块 = 红（前端只该依赖判据叶子与形状叶子）；
 * 名单外的文件 = 红（不是每个前端文件都该碰每个单点）；名单外的符号 = 红（新依赖必须显式登记）。
 * 符号名按**来源**取（`x as y` 记 `x`）。类型面不受符号名单管（擦除后不产生运行期耦合，且形状单点本来
 * 就只有类型）：`types.ts` 是纯形状模块，只许 `import type`——它的值面（`DEFAULT_JS_TIMEOUT_MS`）归求值期，
 * 不归前端。空符号列表 = 该文件对该模块只许类型面。
 */
type EngineSeed = { module: string; files: readonly EngineImportGrant[]; why: string }

const FRONTEND_ENGINE_IMPORTS: readonly EngineSeed[] = [
  {
    module: 'src/engine/grammar.ts',
    files: [
      { file: 'src/engine/compiler.ts', symbols: ['hasExplicitValueHead', 'hasListEntryMarker', 'parseTails'] },
      { file: 'src/engine/rule/constants.ts', symbols: ['braceRegion', 'jsRegionEnd', 'putRegionEnd'] },
      { file: 'src/engine/rule/lexer.ts', symbols: ['braceRegion', 'jsBlockEnd', 'putRegionEnd'] },
      { file: 'src/engine/rule/parser.ts', symbols: ['braceRegion', 'jsRegionEnd', 'protectedRegionEnd', 'putRegionEnd', 'splitRulePieces'] },
      { file: 'src/engine/rule/semantic.ts', symbols: ['isXPathForm'] },
      { file: 'src/engine/rule/printer.ts', symbols: ['appendTail', 'braceRegion', 'jsRegionEnd', 'putRegionEnd'] },
    ],
    why: '文法区界（`{{…}}` / `@put:{…}` / `<js>`）的判据单点：前端复用，不抄第二份（掩码单点 `constants.ts` 也要这三枚端点）；`compiler.ts` 另取链首前缀两判与 `##` 尾切分',
  },
  {
    module: 'src/engine/select.ts',
    files: [{ file: 'src/engine/compiler.ts', symbols: ['isValueTerminal'] }],
    why: '取值终端判据单点（子规则用途判据判显式取值尾时取用）',
  },
  {
    module: 'src/engine/lru.ts',
    files: [{ file: 'src/engine/compiler.ts', symbols: ['lruInsert', 'lruTouch'] }],
    why: '编译器缓存的有界 LRU 操作单点',
  },
  {
    module: 'src/engine/rule-lexeme.ts',
    files: [
      {
        file: 'src/engine/rule/semantic.ts',
        symbols: [
          'ATTR_NAME_RE', 'HTML_TAGS', 'KNOWN_MODES', 'isCssWordChain', 'isImplicitCss',
          'splitBracketSuffix', 'splitExclude', 'splitIndexSuffix',
        ],
      },
      { file: 'src/engine/rule/cst.ts', symbols: ['pairTailSlices'] },
    ],
    why: '段切分词素与尾配对单点（`pairTailSlices`）：语义层经 cst 共享模块取用同一份判据；不新增第三份抄本',
  },
  {
    module: 'src/engine/errors.ts',
    files: [
      { file: 'src/engine/rule/semantic.ts', symbols: ['UnsupportedRuleError'] },
      { file: 'src/engine/rule/extended.ts', symbols: ['UnsupportedRuleError'] },
    ],
    why: '解析期拒收的错误类型单点',
  },
  {
    module: 'src/engine/literal.ts',
    files: [{ file: 'src/engine/rule/semantic.ts', symbols: ['isLiteralForm'] }],
    why: '字面形态判据单点',
  },
  {
    module: 'src/engine/jsonpath.ts',
    files: [{ file: 'src/engine/rule/semantic.ts', symbols: ['normalizeJsonPath'] }],
    why: 'JSONPath 规范化单点',
  },
  {
    module: 'src/engine/regex-row.ts',
    files: [{ file: 'src/engine/rule/semantic.ts', symbols: ['GROUP_TOKEN'] }],
    why: '正则行组令牌单点',
  },
  {
    module: 'src/engine/types.ts',
    files: [
      { file: 'src/engine/compiler.ts', symbols: [] },
      { file: 'src/engine/rule/ir.ts', symbols: [] },
      { file: 'src/engine/rule/lowering.ts', symbols: [] },
      { file: 'src/engine/rule/parser.ts', symbols: [] },
      { file: 'src/engine/rule/semantic.ts', symbols: [] },
      { file: 'src/engine/rule/extended.ts', symbols: [] },
    ],
    why: '引擎五态与形状单点：只许 `import type`',
  },
]

/** 反向禁入的判据模块：它们是前端复用的单点，不得反过来 import 前端内部。
 *  值边与类型边都禁——类型反边同样把两模块绑成「谁定义这一段」含糊的双向概念依赖。 */
const FRONTEND_REVERSE_BANNED: readonly string[] = [
  'src/engine/grammar.ts',
  'src/engine/mode.ts',
]

/** 外部越层：前端区之外的整棵 `src/engine/**`（含 `index.ts` 组合根桶）与 `src/services/**`
 *  只许经 `compiler.ts` 用前端，不得够前端内部。brief 点名的是 `rule/parser`（内部 CST 的住址），
 *  其余兄弟文件同样是内部，同一条判据覆盖；桶转出同样把内部面递了出去，一并禁。 */
const isFrontendEscapeBanned = (rel: string): boolean =>
  (rel.startsWith('src/engine/') && !isFrontendFile(rel)) || rel.startsWith('src/services/')

type FrontendViolation = {
  kind: 'unregistered' | 'sibling' | 'engine-module' | 'engine-symbol' | 'reverse' | 'escape'
  where: string
  detail: string
}

/** 纯函数：前端文件级方向 + 引擎判据单点符号面 + 反向禁入 + 外部越层。真图与合成负例共用。 */
function checkFrontend(edgesByFile: ReadonlyMap<string, readonly ImportRef[]>): FrontendViolation[] {
  const files = [...edgesByFile.keys()]
  const exists = (p: string): boolean => files.includes(p)
  const out: FrontendViolation[] = []
  const rows = new Map(RULE_FRONTEND_DIRECTION.map((row) => [row.from, row]))

  for (const [file, edges] of edgesByFile) {
    if (!isFrontendFile(file)) continue
    const row = rows.get(file)
    if (row === undefined) {
      out.push({
        kind: 'unregistered',
        where: file,
        detail: '前端文件必须登记进 RULE_FRONTEND_DIRECTION（否则它的依赖方向没人审）',
      })
      continue
    }
    for (const e of edges) {
      const target = resolveSpec(file, e.spec, exists)
      if (target === null) continue   // 非仓内（node: / npm）不归本表
      if (isFrontendInternal(target)) {
        if (!row.allowed.includes(target)) {
          out.push({
            kind: 'sibling',
            where: `${file} -> ${target}`,
            detail: `兄弟边不在允许表（${row.why}）`,
          })
        } else if (!e.typeOnly && !row.value.includes(target)) {
          out.push({
            kind: 'sibling',
            where: `${file} -> ${target}`,
            detail: '该兄弟边只许类型面：值边会把下游阶段反向绑死',
          })
        }
        continue
      }
      const seed = FRONTEND_ENGINE_IMPORTS.find((s) => s.module === target)
      if (seed === undefined) {
        out.push({
          kind: 'engine-module',
          where: `${file} -> ${target}`,
          detail: '前端只许从登记的引擎判据单点取用，不许引未登记的引擎模块',
        })
        continue
      }
      const grant = seed.files.find((g) => g.file === file)
      if (grant === undefined) {
        out.push({
          kind: 'engine-module',
          where: `${file} -> ${target}`,
          detail: `该前端文件不在这个判据单点的取用名单里（${seed.why}）`,
        })
        continue
      }
      if (grant.symbols.length === 0) {
        if (!e.typeOnly) {
          out.push({
            kind: 'engine-symbol',
            where: `${file} -> ${target}`,
            detail: `纯形状模块只许 \`import type\`（${seed.why}）`,
          })
        }
        continue
      }
      if (e.typeOnly) continue   // 整条类型面：擦除后不留运行期耦合，符号名单不管
      if (e.starred) {
        out.push({
          kind: 'engine-symbol',
          where: `${file} -> ${target}`,
          detail: '不许从判据单点整桶转出：看不出取了哪个符号，等于把单点搬空',
        })
        continue
      }
      for (const binding of e.names) {
        if (binding.typeOnly) continue   // 行内 type 标记：擦除
        if (!grant.symbols.includes(binding.name)) {
          out.push({
            kind: 'engine-symbol',
            where: `${file} -> ${target}#${binding.name}`,
            detail: `该前端文件没被授权取这个符号（${seed.why}）`,
          })
        }
      }
    }
  }

  for (const rel of FRONTEND_REVERSE_BANNED) {
    for (const e of edgesByFile.get(rel) ?? []) {
      const target = resolveSpec(rel, e.spec, exists)
      if (target !== null && isFrontendInternal(target)) {
        out.push({
          kind: 'reverse',
          where: `${rel} -> ${target}`,
          detail: '判据单点不得反向 import 前端内部（会绑成双向概念依赖，甚至值环）',
        })
      }
    }
  }

  for (const [file, edges] of edgesByFile) {
    if (!isFrontendEscapeBanned(file)) continue
    for (const e of edges) {
      const target = resolveSpec(file, e.spec, exists)
      if (target !== null && isFrontendInternal(target)) {
        out.push({
          kind: 'escape',
          where: `${file} -> ${target}`,
          detail: '前端区之外的引擎文件与 services 不得 import 前端内部（只许经 compiler.ts 用前端）',
        })
      }
    }
  }

  return out
}

/** 合成图：`files` 是文件全集（边表外的文件也要在，未知相对边才解析得动），`edges` 是显式边。
 *  负例用，不碰磁盘。 */
function sampleGraph(
  files: readonly string[],
  edges: ReadonlyArray<{
    from: string
    spec: string
    names?: readonly string[]
    typeOnly?: boolean
    starred?: boolean
  }>,
): Map<string, readonly ImportRef[]> {
  const graph = new Map<string, ImportRef[]>(files.map((f) => [f, []]))
  for (const e of edges) {
    const list = graph.get(e.from)
    if (list === undefined) throw new Error(`合成图缺文件：${e.from}`)
    list.push({
      from: e.from,
      spec: e.spec,
      typeOnly: e.typeOnly ?? false,
      names: (e.names ?? []).map((name) => ({ name, typeOnly: false })),
      starred: e.starred ?? false,
    })
  }
  return graph
}

describe('仓内方向守卫', () => {
  it('真图零方向违例：六组规则全清', () => {
    expect(checkGraph(REAL_EDGES()).filter((v) => v.kind === 'direction')).toEqual([])
  })

  it('真图零 wire 运行时依赖', () => {
    expect(checkGraph(REAL_EDGES()).filter((v) => v.kind === 'wire')).toEqual([])
  })

  it('值环零：src 的值面是一张 DAG（类型边不算环，见 strongComponents 上面那条注释）', () => {
    expect(checkGraph(REAL_EDGES()).filter((v) => v.kind === 'cycle')).toEqual([])
  })

  it('探测器本身有负例：反向 import、值环、wire 依赖各报一条', () => {
    const dir = new Map<string, Edge[]>([
      ['src/engine/a.ts', [{ from: 'src/engine/a.ts', spec: '../services/b.js', typeOnly: false }]],
      ['src/services/b.ts', []],
    ])
    expect(checkGraph(dir).filter((v) => v.kind === 'direction')).toHaveLength(1)

    const barrel = new Map<string, Edge[]>([
      ['src/engine/a.ts', [{ from: 'src/engine/a.ts', spec: '../services/index.js', typeOnly: false }]],
      ['src/services/index.ts', []],
    ])
    expect(checkGraph(barrel).filter((v) => v.kind === 'direction')).toHaveLength(1)

    const cyc = new Map<string, Edge[]>([
      ['src/services/x.ts', [{ from: 'src/services/x.ts', spec: './y.js', typeOnly: false }]],
      ['src/services/y.ts', [{ from: 'src/services/y.ts', spec: './x.js', typeOnly: false }]],
    ])
    expect(checkGraph(cyc).filter((v) => v.kind === 'cycle').map((v) => v.where))
      .toEqual(['src/services/x.ts src/services/y.ts'])

    const wire = new Map<string, Edge[]>([
      ['src/shared/wire.ts', [{ from: 'src/shared/wire.ts', spec: './cookies.js', typeOnly: false }]],
      ['src/shared/cookies.ts', []],
    ])
    expect(checkGraph(wire).filter((v) => v.kind === 'wire')).toHaveLength(1)
  })

  it('类型面的反向引用照样算方向违例（不许靠「只是类型」绕过这张表）', () => {
    const dir = new Map<string, Edge[]>([
      ['src/engine/a.ts', [{ from: 'src/engine/a.ts', spec: '../services/b.js', typeOnly: true }]],
      ['src/services/b.ts', []],
    ])
    expect(checkGraph(dir).filter((v) => v.kind === 'direction')).toHaveLength(1)
    expect(checkGraph(dir).filter((v) => v.kind === 'cycle')).toHaveLength(0)
  })

  it(`import type 与 import { type X } 的分别要认得——整条类型边不许冒充值边`, () => {
    const a = edgesOf('src/a.ts', `import type { X } from './b.js'`)
    expect(a).toEqual([{ from: 'src/a.ts', spec: './b.js', typeOnly: true }])
    const b = edgesOf('src/a.ts', `import { type X, y } from './b.js'`)
    expect(firstOf(b, '行内 type 标记').typeOnly).toBe(false)
  })

  it('具名 re-export 也是值边；只有全类型 specifier 才算类型边', () => {
    expect(edgesOf('src/a.ts', `export { x } from './b.js'`))
      .toEqual([{ from: 'src/a.ts', spec: './b.js', typeOnly: false }])
    expect(firstOf(edgesOf('src/a.ts', `export { type X } from './b.js'`), '全类型具名 re-export').typeOnly).toBe(true)
    expect(firstOf(edgesOf('src/a.ts', `export * from './b.js'`), 'export *').typeOnly).toBe(false)
    expect(firstOf(edgesOf('src/a.ts', `export type * from './b.js'`), 'export type *').typeOnly).toBe(true)
  })

  it('wire 只禁值边：import type 不算运行时依赖', () => {
    const wireType = new Map<string, Edge[]>([
      ['src/shared/wire.ts', [{ from: 'src/shared/wire.ts', spec: './types.js', typeOnly: true }]],
      ['src/shared/types.ts', []],
    ])
    expect(checkGraph(wireType).filter((v) => v.kind === 'wire')).toEqual([])
  })

  it('浏览器半经 wire 之外的路够 Node 半即红', () => {
    const bad = new Map<string, Edge[]>([
      ['src/client/x.ts', [
        { from: 'src/client/x.ts', spec: '../services/reading/reading.js', typeOnly: false },
        { from: 'src/client/x.ts', spec: '../tools/tools.js', typeOnly: false },
      ]],
      ['src/services/reading/reading.ts', []],
      ['src/tools/tools.ts', []],
    ])
    expect(checkGraph(bad).map((v) => v.where)).toEqual([
      'src/client/x.ts -> src/services/reading/reading.ts',
      'src/client/x.ts -> src/tools/tools.ts',
    ])
  })

  it(`动态 import 不许指仓内，出现新动态 import 须登记进 DYNAMIC_IMPORTS_OK（本门看不见它的方向，这条把口子钉住）`, () => {
    const dyn = new Map<string, string[]>()
    for (const [rel, code] of REAL) {
      const file = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true)
      const hits: string[] = []
      const walk = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0] as ts.Node)) {
          hits.push((node.arguments[0] as ts.StringLiteral).text)
        }
        ts.forEachChild(node, walk)
      }
      walk(file)
      if (hits.length > 0) dyn.set(rel, hits)
    }
    for (const [rel, specs] of dyn) {
      expect(specs.filter((s) => s.startsWith('.')), `动态 import 不许指仓内：${rel}`).toEqual([])
    }
    expect(new Set(dyn.keys()), '新动态 import 须登记进 DYNAMIC_IMPORTS_OK（本门看不见它的方向）')
      .toEqual(DYNAMIC_IMPORTS_OK)
  })

  it('真图每一条相对 specifier 都解析得到（解析不动的边在方向与值环检查里失明，不许有）', () => {
    const edges = REAL_EDGES()
    const blind = [...edges].flatMap(([rel, es]) =>
      es.filter((e) => e.spec.startsWith('.') && resolveSpec(rel, e.spec, (p) => edges.has(p)) === null)
        .map((e) => `${rel} -> ${e.spec}`))
    expect(blind).toEqual([])
    // 桶边不再失明：`../engine/index.js` 是 api/services 两层的公共入口，它必须在解析结果里
    const resolved = [...edges].flatMap(([rel, es]) =>
      es.map((e) => resolveSpec(rel, e.spec, (p) => edges.has(p)))).filter((p) => p !== null)
    expect(resolved).toContain('src/engine/index.ts')
  })

  // ── 编译前端方向（Task 11）────────────────────────────────────────────

  it('编译前端真图零方向违例：文件级允许表 + 引擎判据单点符号面', () => {
    const bad = checkFrontend(REAL_IMPORTS()).filter((v) => v.kind !== 'reverse' && v.kind !== 'escape')
    expect(bad).toEqual([])
  })

  it('真图零反向违例：文法/模式/旧解析/子规则四枚判据单点不 import 前端内部', () => {
    expect(checkFrontend(REAL_IMPORTS()).filter((v) => v.kind === 'reverse')).toEqual([])
  })

  it('真图零越层：前端区之外的引擎文件与 services 不 import 前端内部（只许经 compiler.ts）', () => {
    expect(checkFrontend(REAL_IMPORTS()).filter((v) => v.kind === 'escape')).toEqual([])
  })

  it('前端文件全集与方向表一一对应（新增/删除前端文件必须改表，否则门看不见它）', () => {
    const real = [...REAL.keys()].filter(isFrontendFile).sort()
    expect(RULE_FRONTEND_DIRECTION.map((row) => row.from).sort()).toEqual(real)
  })

  it('方向表自身自洽：允许边只指前端内部文件、值边是允许边子集、表外无文件', () => {
    const internal = new Set([...REAL.keys()].filter(isFrontendInternal))
    const problems: string[] = []
    for (const row of RULE_FRONTEND_DIRECTION) {
      for (const to of row.allowed) {
        if (!internal.has(to)) problems.push(`${row.from} 的允许边不是前端内部文件：${to}`)
      }
      for (const to of row.value) {
        if (!row.allowed.includes(to)) problems.push(`${row.from} 的值边不在允许边里：${to}`)
      }
    }
    expect(problems).toEqual([])
  })

  it('探测器负例：兄弟反边、未登记兄弟、未登记引擎模块、未登记符号、值取纯形状、反向禁入、越层各报一条', () => {
    // ir 是类型根：反过来够 semantic（同层反边）→ 兄弟边违例
    const irBack = sampleGraph(['src/engine/rule/ir.ts', 'src/engine/rule/semantic.ts'], [
      { from: 'src/engine/rule/ir.ts', spec: './semantic.js' },
    ])
    expect(checkFrontend(irBack).filter((v) => v.kind === 'sibling')).toHaveLength(1)

    // semantic → printer：真实边外的相邻链假设 → 兄弟边违例
    const sideways = sampleGraph(['src/engine/rule/semantic.ts', 'src/engine/rule/printer.ts'], [
      { from: 'src/engine/rule/semantic.ts', spec: './printer.js' },
    ])
    expect(checkFrontend(sideways).filter((v) => v.kind === 'sibling')).toHaveLength(1)

    // printer 只许类型面取 parser；值取 parseCst → 兄弟边违例
    const valueLeak = sampleGraph(['src/engine/rule/printer.ts', 'src/engine/rule/parser.ts'], [
      { from: 'src/engine/rule/printer.ts', spec: './parser.js', names: ['parseCst'] },
    ])
    expect(checkFrontend(valueLeak).filter((v) => v.kind === 'sibling')).toHaveLength(1)

    // 未登记的引擎模块（前端只许判据单点）
    const unknownModule = sampleGraph(['src/engine/rule/lowering.ts', 'src/engine/evaluator.ts'], [
      { from: 'src/engine/rule/lowering.ts', spec: '../evaluator.js' },
    ])
    expect(checkFrontend(unknownModule).filter((v) => v.kind === 'engine-module')).toHaveLength(1)

    // 判据单点里没登记的符号（旧前端的启发式不许整把搬进前端）
    const unknownSymbol = sampleGraph(['src/engine/rule/semantic.ts', 'src/engine/grammar.ts'], [
      { from: 'src/engine/rule/semantic.ts', spec: '../grammar.js', names: ['withImplicitText'] },
    ])
    expect(checkFrontend(unknownSymbol).filter((v) => v.kind === 'engine-symbol')).toHaveLength(1)

    // 判据单点按**文件**授权符号：compiler 只许取文法口三枚，取 `isXPathForm` 即红
    const crossedSymbol = sampleGraph(['src/engine/compiler.ts', 'src/engine/grammar.ts'], [
      { from: 'src/engine/compiler.ts', spec: './grammar.js', names: ['isXPathForm'] },
    ])
    expect(checkFrontend(crossedSymbol).filter((v) => v.kind === 'engine-symbol')).toHaveLength(1)

    // 纯形状模块（types.ts）出现值 import
    const shapeValue = sampleGraph(['src/engine/rule/lowering.ts', 'src/engine/types.ts'], [
      { from: 'src/engine/rule/lowering.ts', spec: '../types.js', names: ['DEFAULT_JS_TIMEOUT_MS'] },
    ])
    expect(checkFrontend(shapeValue).filter((v) => v.kind === 'engine-symbol')).toHaveLength(1)

    // 新增前端文件没登记 → 表外文件
    expect(checkFrontend(sampleGraph(['src/engine/rule/new-stage.ts'], []))
      .filter((v) => v.kind === 'unregistered')).toHaveLength(1)

    // 反向禁入：文法判据单点（末端叶子）反过来 import 前端内部（类型面也算）
    const reverse = sampleGraph(['src/engine/grammar.ts', 'src/engine/rule/parser.ts'], [
      { from: 'src/engine/grammar.ts', spec: './rule/parser.js', typeOnly: true },
    ])
    expect(checkFrontend(reverse).filter((v) => v.kind === 'reverse')).toHaveLength(1)

    // 越层：services 够前端内部
    const escape = sampleGraph(['src/services/x.ts', 'src/engine/rule/parser.ts'], [
      { from: 'src/services/x.ts', spec: '../engine/rule/parser.js' },
    ])
    expect(checkFrontend(escape).filter((v) => v.kind === 'escape')).toHaveLength(1)

    // 越层：前端区之外的引擎文件（含 `engine/index.ts` 桶）够前端内部，同一条判据
    const engineEscape = sampleGraph(['src/engine/select.ts', 'src/engine/rule/parser.ts'], [
      { from: 'src/engine/select.ts', spec: './rule/parser.js' },
    ])
    expect(checkFrontend(engineEscape).filter((v) => v.kind === 'escape')).toHaveLength(1)
    const barrelEscape = sampleGraph(['src/engine/index.ts', 'src/engine/rule/semantic.ts'], [
      { from: 'src/engine/index.ts', spec: './rule/semantic.js' },
    ])
    expect(checkFrontend(barrelEscape).filter((v) => v.kind === 'escape')).toHaveLength(1)
  })

  it('探测器正控：compiler.ts 的现状值边（semantic/lexer/lowering/parser）不报，只取 ir 类型面也不报', () => {
    const ok = sampleGraph(
      [
        'src/engine/compiler.ts',
        'src/engine/rule/semantic.ts',
        'src/engine/rule/lexer.ts',
        'src/engine/rule/lowering.ts',
        'src/engine/rule/parser.ts',
        'src/engine/rule/ir.ts',
      ],
      [
        { from: 'src/engine/compiler.ts', spec: './rule/semantic.js', names: ['analyze'] },
        { from: 'src/engine/compiler.ts', spec: './rule/lexer.js', names: ['lex'] },
        { from: 'src/engine/compiler.ts', spec: './rule/lowering.js', names: ['lower'] },
        { from: 'src/engine/compiler.ts', spec: './rule/parser.js', names: ['parseCst'] },
        { from: 'src/engine/compiler.ts', spec: './rule/ir.js', typeOnly: true, names: ['Dialect'] },
      ],
    )
    expect(checkFrontend(ok)).toEqual([])
  })

  it('具名绑定按**来源**符号判：`x as y` 记 x（本地别名不许冒充判据单点符号）', () => {
    // 解析真实源文本，不经 sampleGraph 的直造绑定——别名解析是 AST 采集的责任
    const graphOf = (file: string, code: string, modules: readonly string[]): Map<string, readonly ImportRef[]> => {
      const graph = new Map<string, readonly ImportRef[]>([[file, collectImports(file, code)]])
      for (const module of modules) graph.set(module, [])
      return graph
    }
    // 来源符号在**该文件**的授权名单里、本地别名不在 → 不许报（否则正常风格反被误伤）
    expect(checkFrontend(graphOf(
      'src/engine/compiler.ts', `import { parseTails as legacyTails } from './grammar.js'`, ['src/engine/grammar.ts'],
    ))).toEqual([])
    expect(checkFrontend(graphOf(
      'src/engine/rule/semantic.ts', `import { isCssWordChain as legacyChainJudgement } from '../rule-lexeme.js'`,
      ['src/engine/rule-lexeme.ts'],
    ))).toEqual([])
    // 本地别名恰好是名单里另一个符号、来源符号不在 → 必须报（否则门被别名静默绕过）
    expect(checkFrontend(graphOf(
      'src/engine/rule/semantic.ts', `import { withImplicitText as isXPathForm } from '../grammar.js'`,
      ['src/engine/grammar.ts'],
    )).map((v) => v.kind)).toEqual(['engine-symbol'])
    // 别名转出同判
    expect(checkFrontend(graphOf(
      'src/engine/rule/semantic.ts', `export { withImplicitText as isXPathForm } from '../grammar.js'`,
      ['src/engine/grammar.ts'],
    )).map((v) => v.kind)).toEqual(['engine-symbol'])
  })
})

