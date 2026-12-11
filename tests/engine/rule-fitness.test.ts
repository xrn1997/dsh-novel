import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { withoutComments } from '../without-comments.js'

/**
 * 禁重扫 fitness 门：`packages/engine/src/rule/` 之外不许再拿文法原语自己切规则串。
 *
 * 为什么要有这一道：编译前端（`engine/rule/*` + 组合根 `compiler.ts`）是规则串的唯一解析口。
 * 外面若继续拿文法原语（`engine/grammar.ts` 的 `parseTails`）自己切一遍规则串，两套切分对不上时，
 * 同一条规则在两个读法下会给出两种值，而没有任何东西会变红（「空结果冒充失败」的那类病）。
 *
 * 判据（名单外为 0）：源码树内除前端区（`packages/engine/src/rule/**`）与 `compiler.ts` 外，
 * 任何文件不得从 `engine/grammar.ts` 取 `parseTails`。`import` 与 `export … from` 都算口子：
 * 转桶出去同样是把重扫能力递出去（符号名按**来源**取：`a as b` 记 `a`）。
 * 整条 `import type` 与行内 `type` 标记不算——擦除后没有调用点。
 *
 * 另外一条全文判据：删旧前端后，`parseRule` / `splitTop` / `splitElements` / `stripChainPrefixes`
 * 这些**已退役的前端原语**不得在源码树（剥注释后）再出现一个真名。`xpath.ts` 的私有 `splitTop`
 * 是 XPath 轴切分（`' or '` / `' and '` / 参数逗号），主语是 XPath 表达式、不是规则串，不属禁令面；
 * `splitTopScan` / `splitElementsScan` 是 `rule/parser.ts` 内部的等价扫描，词边界不命中退役名。
 *
 * `tests/` 不参与本门：本门只审随产物上线的源码树。
 */

const SRC = fileURLToPath(new URL('../../packages', import.meta.url))
/** engine 已是 workspace 包：图里的键就用包的源码路径，禁用面与样本容器口径不变。 */
const ENGINE = fileURLToPath(new URL('../../packages/engine/src', import.meta.url))

/** 前端区：`rule/` 内部（本门豁免）与组合根 `compiler.ts`（唯一编译入口，本门豁免）。 */
const FRONTEND_DIR = 'packages/engine/src/rule/'
const FRONTEND_ENTRY = 'packages/engine/src/compiler.ts'

const walkDir = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) return walkDir(abs)
    return /\.(ts|tsx)$/.test(name) ? [abs] : []
  })

const REAL = new Map<string, string>([
  ...walkDir(SRC).map((abs): [string, string] => [
    `packages/${abs
      .slice(SRC.length + 1)
      .split(sep)
      .join('/')}`,
    readFileSync(abs, 'utf8'),
  ]),
  ...walkDir(ENGINE).map((abs): [string, string] => [
    `packages/engine/src/${abs
      .slice(ENGINE.length + 1)
      .split(sep)
      .join('/')}`,
    readFileSync(abs, 'utf8'),
  ]),
])

/** 一条取值口：specifier + 具名绑定。`namespace`＝`import * as x`（符号面不可见），`starred`＝`export *`。 */
type ImportRef = {
  spec: string
  wholeType: boolean
  namespace: boolean
  starred: boolean
  names: readonly { name: string; typeOnly: boolean }[]
}

/** 收一个文件的 import 与 `export … from` 口（name 取绑定名：`a as b` 记 `a`）。 */
function importsOf(rel: string, code: string): ImportRef[] {
  const file = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true)
  const out: ImportRef[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const named = clause?.namedBindings
      const names: { name: string; typeOnly: boolean }[] = []
      if (named !== undefined && ts.isNamedImports(named)) {
        // `x as y`：来源符号在 propertyName，`name` 是本地别名——判据要认来源，否则门被正常风格静默绕过
        for (const el of named.elements)
          names.push({ name: (el.propertyName ?? el.name).text, typeOnly: el.isTypeOnly })
      }
      out.push({
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        wholeType: clause?.phaseModifier === ts.SyntaxKind.TypeKeyword,
        namespace: named !== undefined && ts.isNamespaceImport(named),
        starred: false,
        names,
      })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const clause = node.exportClause
      const isNamed = clause !== undefined && ts.isNamedExports(clause)
      const names: { name: string; typeOnly: boolean }[] = []
      if (isNamed) {
        // 同上：`export { x as y }` 的来源符号在 propertyName
        for (const el of clause.elements)
          names.push({ name: (el.propertyName ?? el.name).text, typeOnly: el.isTypeOnly })
      }
      out.push({
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        wholeType: node.isTypeOnly || (isNamed && clause.elements.every((e) => e.isTypeOnly)),
        namespace: false,
        starred: !isNamed,
        names,
      })
    }
    ts.forEachChild(node, walk)
  }
  walk(file)
  return out
}

/** specifier → 仓内文件路径（`src/…/*.ts`）；非仓内（`node:` / npm）返回 null。 */
function modulePathOf(fromRel: string, spec: string): string | null {
  if (spec.startsWith('@dsh-novel/engine/')) {
    return `packages/engine/src/${spec.slice('@dsh-novel/engine/'.length).replace(/\.(?:ts|tsx|js)$/, '')}.ts`
  }
  if (!spec.startsWith('.')) return null
  const parts = fromRel.split('/').slice(0, -1)
  for (const seg of spec.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '').split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return `${parts.join('/')}.ts`
}

/** 禁用面：模块路径 → 符号名。只剩文法原语 `parseTails`（整串读法只许前端拥有）。 */
type Ban = { module: string; symbols: readonly string[]; why: string }

const BANNED: readonly Ban[] = [
  {
    module: 'packages/engine/src/grammar.ts',
    symbols: ['parseTails'],
    why: '`##` 尾切分：规则串的端到端读法只许前端拥有',
  },
]

/** 现状豁免（本门报红后登记，**只减不增**）：删旧前端后为空——集合相等断言逼着它保持清空。 */
type Exemption = { file: string; module: string; symbol: string; why: string; destination: string }

const EXEMPT: readonly Exemption[] = []

type Hit = { file: string; module: string; symbol: string }

const hitKey = (hit: Hit): string => `${hit.file}::${hit.module}::${hit.symbol}`

/** 纯函数：扫出前端区之外所有重扫口（import 与 `export … from` 都算）。 */
function rescanSites(importsByFile: ReadonlyMap<string, readonly ImportRef[]>): Hit[] {
  const out: Hit[] = []
  for (const [file, refs] of importsByFile) {
    if (file.startsWith(FRONTEND_DIR) || file === FRONTEND_ENTRY) continue
    for (const ref of refs) {
      if (ref.wholeType) continue // 整条类型面：擦除，没有调用点
      const modulePath = modulePathOf(file, ref.spec)
      if (modulePath === null) continue
      const ban = BANNED.find((b) => b.module === modulePath)
      if (ban === undefined) continue
      if (ref.namespace || ref.starred) {
        out.push({ file, module: modulePath, symbol: '*' }) // 符号面不可见：当整桶入口记账
        continue
      }
      for (const binding of ref.names) {
        if (binding.typeOnly) continue // 行内 type 标记：擦除
        if (ban.symbols.includes(binding.name)) out.push({ file, module: modulePath, symbol: binding.name })
      }
    }
  }
  return out
}

const IMPORT_REFS = (): Map<string, readonly ImportRef[]> =>
  new Map([...REAL].map(([rel, code]) => [rel, importsOf(rel, code)]))

/** 真图里挑一个前端区之外的顶层引擎文件当样本容器；`importsOf` 只看它所在目录，不看内容。 */
const SAMPLE_CONTAINER = ((): string => {
  const prefix = 'packages/engine/src/'
  const found = [...REAL.keys()].find(
    (rel) =>
      rel.startsWith(prefix) &&
      rel !== FRONTEND_ENTRY &&
      !rel.startsWith(FRONTEND_DIR) &&
      !rel.slice(prefix.length).includes('/') &&
      rel.endsWith('.ts'),
  )
  if (found === undefined) throw new Error('真图里找不到样本容器：前端区之外的顶层引擎文件')
  return found
})()

/** 样本只给「源文本」，容器用真文件：合成路径不是仓内路径，不写进语料（文档门会把 `src/…` 字样当路径核对）。 */
const sampleScan = (from: string, code: string): Hit[] =>
  rescanSites(new Map<string, readonly ImportRef[]>([[from, importsOf(from, code)]]))

/** 已退役的前端原语名：删旧后真图（剥注释）里不得再出现。 */
const RETIRED_NAMES = /\b(?:parseRule|splitTop|splitElements|stripChainPrefixes)\b/
/** 主语是 XPath 表达式、不是规则串的同名私有函数（见文件头）。 */
const RETIRED_NAME_EXEMPT = new Set(['packages/engine/src/xpath.ts'])

describe('禁重扫 fitness 门（编译前端之外不许自己切规则串）', () => {
  it('真图：前端之外的重扫口 == 豁免名册（名单外为 0；名册已清空）', () => {
    const actual = new Set(rescanSites(IMPORT_REFS()).map(hitKey))
    const registered = new Set(EXEMPT.map((e) => hitKey(e)))
    expect(actual, '新出现重扫口必须先登记豁免并写明去处；名册清空后不许再长回来').toEqual(registered)
  })

  it('豁免名册自洽：每条都落在禁用面的模块×符号上，写明理由与去处，且不属豁免区', () => {
    const problems: string[] = []
    for (const ex of EXEMPT) {
      const ban = BANNED.find((b) => b.module === ex.module)
      if (ban === undefined) {
        problems.push(`${ex.file} 的模块不在禁用表：${ex.module}`)
      } else if (!ban.symbols.includes(ex.symbol)) {
        problems.push(`${ex.file} 的符号不在禁用表：${ex.symbol}`)
      }
      if (ex.file.startsWith(FRONTEND_DIR) || ex.file === FRONTEND_ENTRY) {
        problems.push(`${ex.file} 属豁免区，不该进名册`)
      }
      if (ex.why.trim() === '') problems.push(`${ex.file}#${ex.symbol} 缺理由`)
      if (ex.destination.trim() === '') problems.push(`${ex.file}#${ex.symbol} 缺去处`)
    }
    expect(problems).toEqual([])
  })

  it('扫描面非空：旧前端文件已不在真图，文法原语在场，前端区之外有足够多文件被扫', () => {
    const legacyFiles = [...REAL.keys()].filter((rel) => /[/\\](?:parse|sub-rule)\.ts$/.test(rel))
    expect(legacyFiles, '旧前端文件已退役').toEqual([])
    expect(REAL.has('packages/engine/src/grammar.ts')).toBe(true)
    const scanned = [...REAL.keys()].filter((rel) => !rel.startsWith(FRONTEND_DIR) && rel !== FRONTEND_ENTRY)
    expect(scanned.length).toBeGreaterThan(50)
  })

  it('全文判据：剥注释后真图里不再出现已退役的前端原语名', () => {
    const offenders: string[] = []
    for (const [rel, code] of REAL) {
      if (RETIRED_NAME_EXEMPT.has(rel)) continue
      const m = RETIRED_NAMES.exec(withoutComments(code))
      if (m !== null) offenders.push(`${rel}：${m[0]}`)
    }
    expect(offenders, `已退役的前端原语仍在实现里：\n${offenders.join('\n')}`).toEqual([])
  })

  it('探测器负例：前端外取 `parseTails` 报一条；前端内部、compiler、类型面、无关符号不报', () => {
    const tail = sampleScan(SAMPLE_CONTAINER, `import { parseTails } from './grammar.js'`)
    expect(tail.map((hit) => hit.symbol)).toEqual(['parseTails'])

    // 前端内部与组合根是豁免区
    expect(sampleScan('packages/engine/src/rule/parser.ts', `import { parseTails } from '../grammar.js'`)).toEqual([])
    expect(sampleScan(FRONTEND_ENTRY, `import { parseTails } from './grammar.js'`)).toEqual([])

    // 整条 import type 与行内 type 标记不算重扫口；无关符号不算
    expect(sampleScan(SAMPLE_CONTAINER, `import type { parseTails } from './grammar.js'`)).toEqual([])
    expect(sampleScan(SAMPLE_CONTAINER, `import { type parseTails, isXPathForm } from './grammar.js'`)).toEqual([])

    // 整桶 import / export * 是符号面不可见的口子 → 记账（不许拿它当转桶）
    expect(
      sampleScan(SAMPLE_CONTAINER, `import * as legacyGrammar from './grammar.js'`).map((hit) => hit.symbol),
    ).toEqual(['*'])
    expect(sampleScan(SAMPLE_CONTAINER, `export * from './grammar.js'`).map((hit) => hit.symbol)).toEqual(['*'])

    // 别名取**来源**符号：`x as y` 记 x（记成本地别名会让门被正常风格静默绕过）
    expect(
      sampleScan(SAMPLE_CONTAINER, `import { parseTails as legacyTails } from './grammar.js'`).map((hit) => hit.symbol),
    ).toEqual(['parseTails'])
    expect(
      sampleScan(SAMPLE_CONTAINER, `export { parseTails as p } from './grammar.js'`).map((hit) => hit.symbol),
    ).toEqual(['parseTails'])
  })
})
