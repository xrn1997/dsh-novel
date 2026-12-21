import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import boundaries from 'eslint-plugin-boundaries'
import type { DependenciesPolicy } from 'eslint-plugin-boundaries'
import type { Linter } from 'eslint'

/**
 * 预设把「关类型感知」那一块只声明成 `{ name, rules }`（`CompatibleConfig`），
 * 但其中真的带着 `languageOptions.parserOptions`——不把它取回来，后面的 Node globals
 * 一合并就会把「关类型感知」的 parser 设定丢掉。
 */
const disableTypeChecked = tseslint.configs.disableTypeChecked as Linter.Config

/**
 * `globals` 包用布尔值编码只读 / 可写（`false` = 只读）；flat config 只认字符串档位，
 * 布尔 `false` 会被当成 `off`（于是 `no-undef` 把 Node 全局全报成未定义）。这里统一翻译。
 */
type GlobalsAccess = boolean | 'readonly' | 'writable'

const flatGlobals = (set: Readonly<Record<string, GlobalsAccess>>): Record<string, 'readonly' | 'writable'> =>
  Object.fromEntries(
    Object.entries(set).map(([name, access]): [string, 'readonly' | 'writable'] => [
      name,
      access === true || access === 'writable' ? 'writable' : 'readonly',
    ]),
  )

// ── 仓内分层与纯度门（eslint-plugin-boundaries）───────────────────────────────

/**
 * 为什么把方向门搬进 lint：`tests/layering.test.ts` 曾用 1018 行手写 TypeScript AST
 * 自己认 import、自己解析 specifier、自己维护允许表——规则一改就得同步改探测器，而且只
 * 在 `pnpm test` 时才变红。改用 eslint-plugin-boundaries 后，方向与纯度变成普通 lint
 * 错误：编辑器里当场红，CI 与 `pnpm lint` 同一条命令，`src/` 之外不再有第二套 import 解析器。
 *
 * 值环与动态 import 白名单 boundaries 不表达（它逐条看依赖、不看整张图），留在
 * `tests/boundaries.test.ts`。
 *
 * 解析器适配：本仓 import 写 `.js` 后缀而磁盘是 `.ts`，五个 workspace 包经 `exports` 映射；
 * 宿主自带的 node 解析器两处都不认，`scripts/eslint-boundaries-resolver.cjs` 只补这一小截。
 * 不补它，boundaries 对相对 import 的目标一律「未知本地面」——方向规则会静默失明。
 */
const ENGINE_SRC = 'packages/engine/src'
const RESOLVER = fileURLToPath(new URL('./scripts/eslint-boundaries-resolver.cjs', import.meta.url))

/** 前端能取的引擎判据单点：模块名 + 允许取的符号（空 = 该模块只许 `import type`）。 */
type EngineModuleGrant = { module: string; symbols: readonly string[] }

/**
 * 编译前端的一行：文件名（`rule/` 下的短名，或组合根 `compiler.ts`）、允许的兄弟、
 * 其中允许**值**取用的兄弟、允许取用的引擎判据单点、理由。
 *
 * 为什么按文件而不是按层：前端八枚文件的阶段次序是文件级事实（`lexer → parser → semantic`，
 * `lowering` / `printer` 只消费下游产物，`constants` 是判据叶子），按 `src/` 一级目录判层的
 * 层规则看不见「`ir` 反过来够 `semantic`」这种同层反边。
 *
 * 条目按**真实 import 图**登记：`semantic → lexer` 是 `+` 还原重切的直连捷径，登记为允许边，
 * 不得按「lexer→parser→semantic」的相邻链假设建表。允许表还自带「新增依赖必须显式登记」口径。
 */
type FrontendRow = {
  file: string
  siblings: readonly string[]
  valueSiblings: readonly string[]
  modules: readonly EngineModuleGrant[]
  why: string
}

const ENGINE_FRONTEND: readonly FrontendRow[] = [
  {
    file: `${ENGINE_SRC}/rule/ir.ts`,
    siblings: [],
    valueSiblings: [],
    modules: [{ module: 'types', symbols: [] }],
    why: 'ir 是类型根：谁都能取它，它不 import 任何兄弟',
  },
  {
    file: `${ENGINE_SRC}/rule/constants.ts`,
    siblings: [],
    valueSiblings: [],
    modules: [{ module: 'grammar', symbols: ['braceRegion', 'jsRegionEnd', 'putRegionEnd'] }],
    why: '前端常量与受保护区掩码的唯一住址：只吃文法区界（引擎判据单点），不依赖任何兄弟',
  },
  {
    file: `${ENGINE_SRC}/rule/diagnostics.ts`,
    siblings: ['ir'],
    valueSiblings: [],
    modules: [],
    why: '诊断名册只借 IR 的严重级类型',
  },
  {
    file: `${ENGINE_SRC}/rule/positions.ts`,
    siblings: ['ir'],
    valueSiblings: [],
    modules: [],
    why: '位置换算的唯一实现：parser 与 semantic 共用 lineStartsOf / posAtOffset，不各养一份',
  },
  {
    file: `${ENGINE_SRC}/rule/lexer.ts`,
    siblings: ['ir'],
    valueSiblings: [],
    modules: [{ module: 'grammar', symbols: ['braceRegion', 'jsBlockEnd', 'putRegionEnd'] }],
    why: '词法器只产 token 与 IR 的 Pos/Span',
  },
  {
    file: `${ENGINE_SRC}/rule/parser.ts`,
    siblings: ['constants', 'ir', 'lexer', 'positions'],
    valueSiblings: ['constants', 'positions'],
    modules: [
      {
        module: 'grammar',
        symbols: ['braceRegion', 'jsRegionEnd', 'protectedRegionEnd', 'putRegionEnd', 'splitRulePieces'],
      },
      { module: 'types', symbols: [] },
    ],
    why: 'parser 吃词法 token（类型面）、产 CST；模板标记与受保护区掩码取常量单点',
  },
  {
    file: `${ENGINE_SRC}/rule/cst.ts`,
    siblings: ['ir', 'parser'],
    valueSiblings: [],
    modules: [{ module: 'rule-lexeme', symbols: ['pairTailSlices'] }],
    why: 'CST 读法的共享实现：只吃 parser / ir 的形状，尾配对复用 rule-lexeme 单点',
  },
  {
    file: `${ENGINE_SRC}/rule/semantic.ts`,
    siblings: ['constants', 'cst', 'diagnostics', 'ir', 'lexer', 'parser', 'positions'],
    valueSiblings: ['constants', 'cst', 'diagnostics', 'ir', 'lexer', 'parser', 'positions'],
    modules: [
      { module: 'grammar', symbols: ['isXPathForm'] },
      {
        module: 'rule-lexeme',
        symbols: [
          'ATTR_NAME_RE',
          'HTML_TAGS',
          'KNOWN_MODES',
          'isCssWordChain',
          'isImplicitCss',
          'splitBracketSuffix',
          'splitExclude',
          'splitIndexSuffix',
        ],
      },
      { module: 'errors', symbols: ['UnsupportedRuleError'] },
      { module: 'literal', symbols: ['isLiteralForm'] },
      { module: 'jsonpath', symbols: ['normalizeJsonPath'] },
      { module: 'regex-row', symbols: ['GROUP_TOKEN'] },
      { module: 'types', symbols: [] },
    ],
    why: '语义层消费词法与 CST；`+` 还原重切直连 lexer（真实边，非相邻链），模板标记与掩码取常量单点',
  },
  {
    file: `${ENGINE_SRC}/rule/lowering.ts`,
    siblings: ['ir'],
    valueSiblings: [],
    modules: [{ module: 'types', symbols: [] }],
    why: 'lowering 只吃 IR、产 ParsedRule',
  },
  {
    file: `${ENGINE_SRC}/rule/printer.ts`,
    siblings: ['constants', 'cst', 'ir', 'parser'],
    valueSiblings: ['constants', 'cst'],
    modules: [{ module: 'grammar', symbols: ['appendTail', 'braceRegion', 'jsRegionEnd', 'putRegionEnd'] }],
    why: 'printer 只读 IR 与 CST 类型，不回头调语义；模板态与掩码取常量单点，片头 `@js:` 判据取 cst 共享实现',
  },
  {
    file: `${ENGINE_SRC}/rule/extended.ts`,
    siblings: ['cst', 'ir', 'lexer', 'lowering', 'parser', 'printer', 'semantic'],
    valueSiblings: ['cst', 'lexer', 'lowering', 'parser', 'printer', 'semantic'],
    modules: [
      { module: 'errors', symbols: ['UnsupportedRuleError'] },
      { module: 'types', symbols: [] },
    ],
    why: 'extended 前端只做 opt-in：lex → parseCst(extended) → 逐支 analyzeBranchNode → Pratt 树 + 规范打印',
  },
  {
    file: `${ENGINE_SRC}/compiler.ts`,
    siblings: ['extended', 'ir', 'lexer', 'lowering', 'parser', 'semantic'],
    valueSiblings: ['extended', 'lexer', 'lowering', 'parser', 'semantic'],
    modules: [
      { module: 'grammar', symbols: ['hasExplicitValueHead', 'hasListEntryMarker', 'parseTails'] },
      { module: 'select', symbols: ['isValueTerminal'] },
      { module: 'types', symbols: [] },
    ],
    why: '组合根按 lex→parseCst→analyze→lower 串四段，另持 extended 独立入口（不进缓存）；只许向下',
  },
]

/** 层方向表：`from` 层不许够到 `to` 层（允许向下、向 shared、组合根够一切）。 */
const LAYER_DIRECTIONS: readonly { from: string; to: readonly string[]; why: string }[] = [
  { from: 'engine', to: ['services', 'api', 'tools', 'client', 'epub'], why: '规则引擎不认识服务与界面' },
  { from: 'services', to: ['api', 'tools', 'client'], why: '服务层不许够路由面与工具面' },
  { from: 'api', to: ['tools', 'client'], why: 'HTTP 面与 AI 工具面各自独立，不许互抄' },
  { from: 'tools', to: ['api', 'client'], why: '同上' },
  { from: 'shared', to: ['engine', 'services', 'api', 'tools', 'client', 'epub'], why: 'shared 是两半共同的叶子' },
  {
    from: 'client',
    to: ['api', 'services', 'engine', 'tools', 'epub'],
    why: '浏览器半只经 shared/wire 与 Node 半对话',
  },
  { from: 'epub', to: ['services', 'api', 'tools', 'client'], why: 'EPUB 子树不认识书架与 HTTP' },
]

/** 每个前端文件的允许目标（兄弟 + 引擎判据单点）；类型面与值面共用这张允许表。 */
const allowedTargetsOf = (row: FrontendRow): { allowed: string[]; value: string[] } => ({
  allowed: [
    ...row.siblings.map((name) => `${ENGINE_SRC}/rule/${name}.ts`),
    ...row.modules.map((grant) => `${ENGINE_SRC}/${grant.module}.ts`),
  ],
  value: [
    ...row.valueSiblings.map((name) => `${ENGINE_SRC}/rule/${name}.ts`),
    ...row.modules.filter((grant) => grant.symbols.length > 0).map((grant) => `${ENGINE_SRC}/${grant.module}.ts`),
  ],
})

const BOUNDARY_POLICIES: DependenciesPolicy[] = [
  // 前端区：先兜底禁掉「够到引擎内任何东西」，再按文件允许表放行；这样新增前端文件或新依赖
  // 不登记就红（原来那条「前端文件全集 == 方向表」判据由这条兜底 + 方向表本身承担）。
  {
    from: { file: { categories: 'engine-frontend' } },
    disallow: { to: { element: { type: 'engine' } } },
    message: '编译前端只许取用方向表里登记的兄弟与引擎判据单点；新文件/新依赖必须先登记',
  },
  { from: { file: { categories: 'engine-frontend' } }, allow: { to: { module: { origin: ['external', 'core'] } } } },
  // 反向：判据叶子不得 import 前端内部（类型面也算——那会把两模块绑成双向概念依赖）。
  {
    from: { file: { categories: 'engine-criterion' } },
    disallow: { to: { file: { path: `${ENGINE_SRC}/rule/**` } } },
    message: '文法/模式判据单点不得反向 import 前端内部',
  },
  // 越层：前端区之外的引擎文件与 services 只许经 compiler.ts 用前端，不得够前端内部。
  {
    from: { element: { type: ['engine', 'services'] } },
    disallow: { to: { file: { path: `${ENGINE_SRC}/rule/**` } } },
    message: '前端内部只许经 compiler.ts 取用（services 与引擎其余文件不得直连规则前端）',
  },
  ...ENGINE_FRONTEND.flatMap((row): DependenciesPolicy[] => {
    const { allowed, value } = allowedTargetsOf(row)
    const typeOnly = allowed.filter((target) => !value.includes(target))
    const from = { file: { categories: 'engine-frontend', path: row.file } }
    const policies: DependenciesPolicy[] = [{ from, allow: { to: { file: { path: allowed } } }, message: row.why }]
    if (typeOnly.length > 0) {
      policies.push({
        from,
        disallow: { dependency: { kind: 'value' }, to: { file: { path: typeOnly } } },
        message: '该依赖只许类型面取用：值边会把下游阶段反向绑死',
      })
    }
    return policies
  }),

  // 六组层方向（类型面反边同样算方向违例——「只是类型」不是绕过这张表的理由）。
  ...LAYER_DIRECTIONS.map(
    (rule): DependenciesPolicy => ({
      from: { element: { type: rule.from } },
      disallow: { to: { element: { type: [...rule.to] } } },
      message: rule.why,
    }),
  ),

  // 浏览器半的外部运行时面：值 import 只认平台表里的 react，以及构建期内联的 `zustand/vanilla`
  // （后者由 tsdown 的 alwaysBundle 打进单文件，构建期纯度门证明 require 集合没变）；宿主私有包
  // 只许 `import type` 借契约。
  {
    from: { element: { type: 'client' } },
    disallow: { dependency: { kind: 'value' }, to: { module: { origin: 'core' } } },
    message: '浏览器半不许 value-import Node 内建',
  },
  {
    from: { element: { type: 'client' } },
    disallow: { dependency: { kind: 'value' }, to: { module: { origin: 'external' } } },
    message: '浏览器半的运行时 import 只许来自平台模块表（react）或构建期内联的 zustand/vanilla',
  },
  { from: { element: { type: 'client' } }, allow: { to: { module: { origin: 'external', source: 'react' } } } },
  {
    from: { element: { type: 'client' } },
    allow: { to: { module: { origin: 'external', source: ['zustand', 'zustand/*'] } } },
  },
  {
    from: { element: { type: 'client' } },
    allow: { dependency: { kind: 'type' }, to: { module: { origin: 'external', source: '@deepseek-ai/*' } } },
  },

  // `tools` 只 `import type` 服务门面（value import 会把投影面钉死在服务实现上）。
  {
    from: { element: { type: 'tools' } },
    disallow: { dependency: { kind: 'value' }, to: { element: { type: 'services' } } },
    message: 'tools 只许 `import type` 服务门面（value import 禁止）',
  },
  // 组合根是唯一入口：服务层不许回头 import `packages/plugin/src/index.ts`。
  {
    from: { element: { type: 'services' } },
    disallow: { to: { file: { categories: 'entry' } } },
    message: '服务层不许反向 import 组合根 packages/plugin/src/index.ts',
  },

  // wire 家族零外部运行时依赖：值边只许同目录 wire-* 模块互引（类型面擦除，不受本判据管）。
  {
    from: { file: { categories: 'shared-wire' } },
    disallow: { dependency: { kind: 'value' } },
    message: 'wire 家族只许本目录 wire-* 模块互引，不得带外部/跨目录值边进浏览器半',
  },
  { from: { file: { categories: 'shared-wire' } }, allow: { to: { file: { path: 'packages/shared/src/wire*.ts' } } } },
]

/** 前端判据单点的符号面：`boundaries` 管「能不能够到这个模块」，允许取哪些符号只有
 *  ESLint 核心 `no-restricted-imports` 的 `allowImportNames` 能表达；`allowTypeImports`
 *  让整条 `import type` 与行内 `type` 标记豁免（擦除后不留运行期耦合）。 */
const FRONTEND_SYMBOL_CONFIGS: Linter.Config[] = ENGINE_FRONTEND.flatMap((row) => {
  const paths = row.modules
    .filter((grant) => grant.symbols.length > 0)
    .map((grant) => ({
      name: `../${grant.module}.js`,
      allowImportNames: [...grant.symbols],
      allowTypeImports: true,
      message: `${row.file} 没被授权取这个符号（${row.why}）`,
    }))
  return paths.length === 0
    ? []
    : [
        {
          files: [row.file],
          rules: { 'no-restricted-imports': ['error', { paths }] },
        },
      ]
})

/**
 * 本仓的机器门。
 *
 * 分工：`tsc` 管类型形状与可赋值性（`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
 * `erasableSyntaxOnly` 都已进 tsconfig），ESLint 管 tsc 看不见的那一类——显式 `any`、
 * 从边界渗进来的 `any`、悬浮 Promise、非空断言。所以用**类型感知**规则集：`no-unsafe-*`
 * 拿不到类型信息就没有意义。
 *
 * 上一版这里只有 `react-hooks`，注释主张「其余主张由 tsc 档位与三扇门各管自己那部分」。
 * 那个理由对格式与风格成立，对 `any` **不成立**——`tsc` 从不拒绝显式 `any`，于是它一路
 * 长到了测试面的 300 多处。这条归属错配是本次升级的直接原因。
 *
 * 不写格式类规则：格式主张归格式化工具（仓内暂无），ESLint 代替它立规只会和既有排版打架。
 * `no-confusing-void-expression` 一并关掉——它只改写法、不挡缺陷类（逐处改法就是给箭头简写
 * 加大括号，改完可观察行为不变）。
 */
const commonSyntax = [
  {
    selector: String.raw`:matches(ImportDeclaration,ExportNamedDeclaration,ExportAllDeclaration)[source.value=/^\.\.?\//]:not([source.value=/\.(js|css\?inline)$/])`,
    message: '相对模块路径使用 .js 扩展名',
  },
  {
    selector: 'JSXText[value=/[a-zA-Z]{3}|[一-鿿]/]:not(JSXElement:has(> JSXOpeningElement[name.name=code]) > JSXText)',
    message: '可见文案经 useCopy() 读取',
  },
  { selector: "JSXAttribute[name.name='style'] > Literal", message: '静态样式写入 CSS' },
]
const slotSyntax = [
  {
    selector: "CallExpression[callee.object.name='slots'][callee.property.name='register']",
    message: '槽位只在客户端组合根注册',
  },
]
const moduleSyntax = [{ selector: "TSModuleDeclaration[id.type='Literal']", message: '宿主声明合并只允许已审定的接口' }]
const egressSyntax = [
  {
    selector: "Identifier[name='TRUSTED_EGRESS']",
    message: 'TRUSTED_EGRESS 只许 egress.ts 与 TTS / 订阅导入两家登记用途使用',
  },
  {
    selector: "Property[key.name='mode'] > Literal[value='trusted']",
    message: '不得手写 { mode: "trusted" }：trusted 出站只许经 egress.ts 的 TRUSTED_EGRESS',
  },
]
const castSyntax = [
  {
    selector: 'TSAsExpression > TSAsExpression.expression[typeAnnotation.type="TSUnknownKeyword"]',
    message: '域内禁止双重断言，先收窄边界值',
  },
]

export default tseslint.config(
  {
    ignores: [
      'lib/**',
      'packages/*/lib/**',
      '**/node_modules/**',
      'node_modules/**',
      '.qoder/**',
      '.task-scratch/**',
      '.superpowers/**',
      '.tmp/**',
      '.worktrees/**',
      'docs/**',
    ],
  },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,

  {
    files: ['packages/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',

      // 点名写出这两条：已由 strictTypeChecked 隐含打开，写出来是为了让「本仓的门」
      // 在配置里现查得到，而不是靠读者记住某个预设集包含哪些规则。
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',

      // 数字插值是本仓既有写法：错误信息里带偏移、段号、字节数、页码。strict 档默认关掉它，
      // 代价是把这些正当读数改成 String(x) 噪音。
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],

      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-meaningless-void-operator': 'off',
    },
  },

  {
    // ── 分层与纯度门 ─────────────────────────────────────────────────────────
    // 射程：仓内 TS 源码。`packages/plugin/src/index.ts` / `packages/server/src/config.ts` 是组合根与配置缝，没有层元素，
    // 只由 file 描述符（entry / config）参与判据——组合根够一切，服务层不许回头够 entry。
    files: ['packages/*/src/**/*.{ts,tsx}'],
    plugins: { boundaries },
    settings: {
      'import/resolver': { [RESOLVER]: {} },
      'boundaries/root-path': import.meta.dirname,
      'boundaries/include': ['packages/*/src/**/*.{ts,tsx}'],
      'boundaries/elements': [
        { type: 'client', pattern: 'packages/client/src' },
        { type: 'services', pattern: 'packages/server/src/services' },
        { type: 'api', pattern: 'packages/server/src/api' },
        { type: 'tools', pattern: 'packages/server/src/tools' },
        { type: 'shared', pattern: 'packages/shared/src' },
        { type: 'engine', pattern: 'packages/engine/src' },
        { type: 'epub', pattern: 'packages/epub/src' },
      ],
      'boundaries/files': [
        { pattern: 'packages/plugin/src/index.ts', category: 'entry' },
        { pattern: 'packages/server/src/config.ts', category: 'config' },
        { pattern: 'packages/shared/src/wire*.ts', category: 'shared-wire' },
        { pattern: 'packages/engine/src/rule/*.ts', category: 'engine-frontend' },
        { pattern: 'packages/engine/src/compiler.ts', category: 'engine-frontend' },
        { pattern: 'packages/engine/src/grammar.ts', category: 'engine-criterion' },
        { pattern: 'packages/engine/src/mode.ts', category: 'engine-criterion' },
      ],
    },
    rules: {
      // `checkInternals: true`：前端兄弟边同属 engine 元素，不开它这些边会被当成「元素内部」跳过。
      // `checkAllOrigins: true`：wire 零外部依赖与浏览器半的 node/宿主私有包判据都落在外部/内建
      // 目标上，不开它这类依赖整类被跳过（本地面判据不受影响）。
      'boundaries/dependencies': [
        'error',
        {
          default: 'allow',
          checkInternals: true,
          checkAllOrigins: true,
          policies: BOUNDARY_POLICIES,
        },
      ],
    },
  },

  // 前端判据单点的符号面（每文件一张允许表）。
  ...FRONTEND_SYMBOL_CONFIGS,

  {
    files: ['packages/*/src/**/*.{ts,tsx}'],
    ignores: [
      'packages/client/src/index.tsx',
      'packages/client/src/moyu/host.ts',
      'packages/client/src/styles/css-inline.d.ts',
      'packages/server/src/services/http/egress.ts',
      'packages/server/src/services/tts/http-engine.ts',
      'packages/server/src/services/reading/tts-admin.ts',
      'packages/client/src/moyu/draft.ts',
      'packages/plugin/src/index.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...commonSyntax,
        ...slotSyntax,
        ...moduleSyntax,
        ...egressSyntax,
        ...castSyntax,
      ],
    },
  },
  {
    files: ['packages/client/src/index.tsx'],
    ignores: [],
    rules: { 'no-restricted-syntax': ['error', ...commonSyntax, ...moduleSyntax, ...egressSyntax] },
  },
  {
    files: ['packages/client/src/moyu/host.ts'],
    ignores: [],
    rules: { 'no-restricted-syntax': ['error', ...commonSyntax, ...slotSyntax, ...egressSyntax] },
  },
  {
    files: ['packages/client/src/styles/css-inline.d.ts'],
    ignores: [],
    rules: { 'no-restricted-syntax': ['error', ...commonSyntax, ...slotSyntax, ...egressSyntax, ...castSyntax] },
  },
  {
    files: [
      'packages/server/src/services/http/egress.ts',
      'packages/server/src/services/tts/http-engine.ts',
      'packages/server/src/services/reading/tts-admin.ts',
    ],
    ignores: [],
    rules: { 'no-restricted-syntax': ['error', ...commonSyntax, ...slotSyntax, ...moduleSyntax, ...castSyntax] },
  },
  {
    files: ['packages/client/src/moyu/draft.ts', 'packages/plugin/src/index.ts'],
    ignores: [],
    rules: { 'no-restricted-syntax': ['error', ...commonSyntax, ...slotSyntax, ...moduleSyntax, ...egressSyntax] },
  },
  {
    files: ['packages/**/*.{ts,tsx}'],
    rules: { 'max-lines': ['error', { max: 800 }] },
  },

  {
    // `scripts/` 的审计脚本与 lint 配置入口不进产物、不承载运行时不变量：类型形状归 `tsc`
    // （这两种已在 tsconfig 内），这里只跑非类型感知的规则集——`no-unsafe-*` 与悬浮 Promise
    // **不在**这批文件上；`tsdown.config.ts` 与 `vitest*.config.ts` 仍在类型面之外，同走这一档。
    // 必须排在最后：flat config 后者覆盖前者。`scripts/**` 是 Node 脚本（`node:http` / `fetch` /
    // `process`），globals 按 Node 声明——不声明时 js recommended 的 `no-undef` 会把每个宿主
    // 全局都当成拼错的变量。
    // 预设自带的 `languageOptions`（关类型感知用的 parserOptions）要显式并进来：它整块替换，
    // 不是深合并。
    ...disableTypeChecked,
    files: [
      '**/*.js',
      '**/*.mjs',
      '**/*.cjs',
      'scripts/**/*.ts',
      'eslint.config.ts',
      'tsdown.config.ts',
      'vitest.config.ts',
      'vitest.*.config.ts',
    ],
    languageOptions: {
      ...(disableTypeChecked.languageOptions ?? {}),
      globals: flatGlobals(globals.node),
    },
  },

  {
    // 测试替身里 `vi.fn(async (…) => fixture)` 的 `async` 就是为了回一个 Promise，
    // 体内没有 await 是正确形态。生产代码保持这条规则在线。
    files: ['tests/**/*.{ts,tsx}'],
    rules: { '@typescript-eslint/require-await': 'off' },
  },

  {
    // `scripts/eslint-boundaries-resolver.cjs` 是 CommonJS 解析器适配（eslint-module-utils
    // 用 `require()` 装载它），require 是契约而非风格选择。
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
)
