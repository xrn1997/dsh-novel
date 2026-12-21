import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'

/** ESLint 表达不了的两条整图判据（分层方向、wire 纯度、前端方向表已搬进 `eslint.config.ts`）：
 *  值环（boundaries 逐条看依赖、不建整图）与动态 import 白名单（「出现新的必须登记」是集合判据）。 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SOURCE_DIRS = [
  'packages/server/src',
  'packages/client/src',
  'packages/plugin/src',
  'packages/shared/src',
  'packages/engine/src',
  'packages/epub/src',
]

/** 允许出现动态 import 的文件（新增一处必须先登记）：两处都是按需装载宿主/浏览器模块。 */
const DYNAMIC_IMPORTS_OK = new Set([
  'packages/server/src/services/http/webview.ts',
  'packages/server/src/tools/agent-surface.ts',
])

/** workspace 包前缀 → 源码目录（与 `pnpm-workspace.yaml` 的包一一对应） */
const WORKSPACE: ReadonlyArray<readonly [string, string]> = [
  ['@dsh-novel/shared/', 'packages/shared/src/'],
  ['@dsh-novel/engine/', 'packages/engine/src/'],
  ['@dsh-novel/epub/', 'packages/epub/src/'],
  ['@dsh-novel/server/', 'packages/server/src/'],
  ['@dsh-novel/client/', 'packages/client/src/'],
]

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) return walk(abs)
    return /\.(ts|tsx)$/.test(name) ? [abs] : []
  })

const REAL = new Map<string, string>(
  SOURCE_DIRS.flatMap((dir) => {
    const absDir = join(ROOT, dir)
    return walk(absDir).map((abs): [string, string] => [
      `${dir}/${abs
        .slice(absDir.length + 1)
        .split(sep)
        .join('/')}`,
      readFileSync(abs, 'utf8'),
    ])
  }),
)

/** 静态边：只收 import 与 `export … from`；`import type` 与全类型 re-export 不算值边。 */
function staticImportsOf(code: string): { spec: string; typeOnly: boolean }[] {
  const file = ts.createSourceFile('edge.ts', code, ts.ScriptTarget.Latest, true)
  const out: { spec: string; typeOnly: boolean }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      out.push({
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        typeOnly: node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword,
      })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const clause = node.exportClause
      const named = clause !== undefined && ts.isNamedExports(clause)
      out.push({
        spec: (node.moduleSpecifier as ts.StringLiteral).text,
        typeOnly: node.isTypeOnly || (named && clause.elements.every((element) => element.isTypeOnly)),
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return out
}

/** 动态 import 的字面 specifier（`import('x')`）；静态 `import type` 表达式不算。 */
function dynamicImportsOf(code: string): string[] {
  const file = ts.createSourceFile('dynamic.ts', code, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [first] = node.arguments
      if (first !== undefined && ts.isStringLiteral(first)) out.push(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return out
}

/** specifier → 仓内相对路径；workspace 前缀与 `.js` 后缀（磁盘上是 `.ts`）都按仓内约定折回。 */
function resolveSpec(from: string, spec: string, exists: (path: string) => boolean): string | null {
  let stem: string
  const workspace = WORKSPACE.find(([prefix]) => spec.startsWith(prefix))
  if (workspace !== undefined) {
    stem = workspace[1] + spec.slice(workspace[0].length).replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '')
  } else if (spec.startsWith('.')) {
    const parts = from.split('/').slice(0, -1)
    for (const seg of spec.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '').split('/')) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') parts.pop()
      else parts.push(seg)
    }
    stem = parts.join('/')
  } else {
    return null
  }
  return (
    [`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`].find((candidate) => exists(candidate)) ??
    null
  )
}

/** 深搜报回边环：成员即「互相依赖成环」的文件（类型边不参与，TS 里类型互引合法）。 */
function findValueCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const cycles: string[][] = []
  const visit = (node: string): void => {
    state.set(node, 'visiting')
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const seen = state.get(next)
      if (seen === 'visiting') cycles.push([...stack.slice(stack.indexOf(next)), next])
      else if (seen === undefined) visit(next)
    }
    stack.pop()
    state.set(node, 'done')
  }
  for (const node of graph.keys()) if (!state.has(node)) visit(node)
  return cycles
}

describe('仓内值环与动态 import 白名单（ESLint 表达不了的两条整图判据）', () => {
  const exists = (path: string): boolean => REAL.has(path)
  const graph = (): Map<string, readonly string[]> =>
    new Map(
      [...REAL].map(([file, code]) => [
        file,
        staticImportsOf(code)
          .filter((edge) => !edge.typeOnly)
          .map((edge) => resolveSpec(file, edge.spec, exists))
          .filter((target): target is string => target !== null),
      ]),
    )

  it('值环零：workspace 五个包的值面是一张 DAG', () => {
    const cycles = findValueCycles(graph())
    expect(cycles, `这些模块互相依赖成环：\n${cycles.map((cycle) => cycle.join(' -> ')).join('\n')}`).toEqual([])
  }, 20_000)

  it('engine/session.ts 保持零 import 契约，types.ts 只经它取会话类型', () => {
    const session = readFileSync(join(ROOT, 'packages/engine/src/session.ts'), 'utf8')
    expect(session).not.toMatch(/^import /m)
    const types = readFileSync(join(ROOT, 'packages/engine/src/types.ts'), 'utf8')
    expect(types).toContain("from './session.js'")
    expect(types).not.toContain('js-sandbox')
  })

  it('boundaries 解析器覆盖全部私有 workspace 包（client 映射不重复 src）', () => {
    const requireCjs = createRequire(import.meta.url)
    const resolver = requireCjs('../scripts/eslint-boundaries-resolver.cjs') as {
      resolve(source: string, file: string): { found: boolean; path?: string }
    }
    const from = join(ROOT, 'packages/client/src/index.tsx')
    const cases = [
      ['@dsh-novel/shared/wire.js', 'packages/shared/src/wire.ts'],
      ['@dsh-novel/engine/index.js', 'packages/engine/src/index.ts'],
      ['@dsh-novel/epub/import.js', 'packages/epub/src/import.ts'],
      ['@dsh-novel/server/config.js', 'packages/server/src/config.ts'],
      ['@dsh-novel/client/index.js', 'packages/client/src/index.tsx'],
    ] as const
    for (const [spec, suffix] of cases) {
      const hit = resolver.resolve(spec, from)
      expect(hit.found, spec).toBe(true)
      expect(hit.path?.replaceAll('\\', '/').endsWith(suffix), spec).toBe(true)
    }
  })

  it('动态 import 不许指仓内，且出现新动态 import 必须登记进 DYNAMIC_IMPORTS_OK', () => {
    const dynamic = new Map(
      [...REAL].flatMap(([file, code]) => {
        const specs = dynamicImportsOf(code)
        return specs.length === 0 ? [] : [[file, specs] as const]
      }),
    )
    for (const [file, specs] of dynamic) {
      expect(
        specs.filter((spec) => spec.startsWith('.')),
        `动态 import 不许指仓内：${file}`,
      ).toEqual([])
    }
    expect(new Set(dynamic.keys()), '新的动态 import 必须先登记（门看不见它的方向）').toEqual(DYNAMIC_IMPORTS_OK)
  })
})

it('语音插件契约只允许适配器借用类型', () => {
  const owners = new Map([
    ['dsh-xiaomi-tts', 'tts-cordis.ts'],
    ['@deepseek-ai/dsh-text-to-speech', 'speech-services.ts'],
  ])
  const leaks: string[] = []
  for (const [file, code] of REAL) {
    if (![...owners.keys()].some((name) => code.includes(name))) continue
    for (const { spec, typeOnly } of staticImportsOf(code)) {
      for (const [name, owner] of owners)
        if (
          (spec === name || spec.startsWith(name + '/')) &&
          (!typeOnly || file !== 'packages/server/src/services/tts/' + owner)
        )
          leaks.push(file + ' → ' + spec)
    }
  }
  expect(leaks).toEqual([])
})
