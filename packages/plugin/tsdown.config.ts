import { builtinModules } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { transformSync } from 'esbuild'
import { defineConfig } from 'tsdown'

/** 平台模块表（镜像宿主 web shell 的 `staticModules()`：它把这些 specifier 种进冻结浏览器模块表，
 *  client bundle 一律留给注入的 require，不得 inline）。
 *  **收录判据是「我们声明兼容的每一代宿主都答得上」（交集）**，且**只收产物真的 require 到的**：
 *  - `react` / `react/jsx-runtime`：视图与 JSX 运行时，跨代都在。
 *  - **宿主 client 包一条值都不收**：配置页的值与写协议走宿主 `configForms`（ADR-0192；编目契约
 *    仍归 `settingsController` 的 `describe` / `mutate`），页面/面板零宿主包**值** import（页面校验清单，
 *    `ADR-0067`）；契约类型只许 `import type` 借（devDependencies，`ADR-0109`）。原语只当它是「服务之上的表单模型」，本页自己持有草稿与保存态。
 *  - 也不收 `react-dom` / `react-dom/client` / `@deepseek-ai/cordis` / `@deepseek-ai/dsh-client-store`
 *    / `@deepseek-ai/dsh-client-ui-slots` / `@deepseek-ai/dsh-client-ui-primitives`：产物一条都没
 *    require（跨组件状态用 `zustand/vanilla`；cordis 全为 type-only import，编译期已擦除）。
 *  这个方向错了，纯度门就从守卫变成共犯：它证明的从来不是「宿主表长这样」，而是「我们只 require 这些」。 */
const PLATFORM_MODULES = ['react', 'react/jsx-runtime']
const isRequested = (s: string): boolean => PLATFORM_MODULES.includes(s)
// 仅用于 client.d.ts。内联 Cordis 会重新声明 Context 的 unique symbol，宿主传入的 ctx 将无法赋值。
const isClientTypePeer = (s: string): boolean => isRequested(s) || s === '@deepseek-ai/cordis'
/**
 * `.css?inline` → 导出样式表原文的 JS 模块。
 *
 * 浏览器半是 CJS 单文件闭合工厂、没有 CSS 资产通道；样式只能以字符串进 bundle。
 * 这条插件让源文件用标准 `.css` 资产（可被 biome 格式化、编辑器高亮），构建期再转成
 * `export default "…"`——与 vitest 的 Vite 对 `?inline` 的原生语义一致。
 */
const cssInline = () => ({
  name: 'dsh-novel-css-inline',
  resolveId(source: string, importer: string | undefined) {
    if (!source.endsWith('.css?inline') || !source.startsWith('.')) return null
    const rel = source.slice(0, -'?inline'.length)
    return { id: `${importer ? resolve(dirname(importer), rel) : rel}?inline` }
  },
  load(id: string) {
    if (!id.endsWith('.css?inline')) return null
    const file = id.slice(0, -'?inline'.length)
    // 样式资产进 bundle 前用 esbuild 压成一行：注释与缩进在产物里是纯死字节（约占原始 CSS 的三分之一）。
    const css = transformSync(readFileSync(file, 'utf8'), { loader: 'css', minify: true }).code
    return { code: `export default ${JSON.stringify(css)}` }
  },
})
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((id) => `node:${id}`)])
const NODE_ENV = process.env.NODE_ENV ?? 'production'
/** 本机评测入口门控：`DSH_TTS_EVAL=1 pnpm build` 才把规划器单独出到本机评测目录。
 *  普通构建（含 `prepack`）不产这份产物——它不属于插件公开面，也不该随 npm 包发布。 */
const TTS_EVAL = process.env.DSH_TTS_EVAL === '1'

export default defineConfig([
  {
    // host 半：ESM node，peerDeps 留 import（真实安装里在盘上），npm 依赖 inline；声明不在这里出（见下面 dts）
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'] as 'esm'[],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    // 声明由 tsdown 直接打包成单文件 `lib/index.d.ts`：公开类型面不再逐文件引用
    // `lib/types/shared/*`，拆内部包时消费者的声明解析不会断。
    dts: { tsc: { eager: true } },
    clean: true,
    deps: {
      // 归属已由 neverBundle/alwaysBundle 全量表定，onlyBundle 关闭其白名单过滤并消掉构建期 hint
      onlyBundle: false as const,
      neverBundle: (s) => s.startsWith('@deepseek-ai/') || s === 'playwright-core',
      alwaysBundle: (s) => !s.startsWith('@deepseek-ai/') && s !== 'playwright-core',
    },
  },
  {
    // PDFium 从自身安装目录加载 WASM。其余解析依赖随独立 Node worker 一同打包。
    entry: { 'pdf-worker': '../server/src/services/local/pdf-worker.ts' },
    outDir: 'lib',
    format: ['esm'] as 'esm'[],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    clean: false,
    dts: false,
    deps: {
      onlyBundle: false as const,
      neverBundle: (s) => s === '@hyzyla/pdfium',
      alwaysBundle: (s) => s !== '@hyzyla/pdfium',
    },
  },
  {
    entry: { 'markup-worker': '../server/src/services/local/markup-worker.ts' },
    outDir: 'lib',
    format: ['esm'] as 'esm'[],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    clean: false,
    dts: false,
    deps: {
      onlyBundle: false as const,
      alwaysBundle: () => true,
    },
  },
  {
    // client 半：CJS 单文件闭合工厂（三段式 banner/intro/footer——宿主 ./client 导出契约）
    entry: { client: '../client/src/index.tsx' },
    outDir: 'lib',
    format: ['cjs'],
    // target 必须显式写否则认错运行时：这份产物由宿主在浏览器侧加载，不是 Node 包。省掉它
    // tsdown 会拿 package.json 的 engines.node 推出 Node 运行时，于是按「给现代 Node 发 CJS」
    // 的判据套上来，打一条「建议改用 ESM」的假阳性 WARN——CJS 恰恰是 ./client
    // 闭合工厂契约的要求，不该按 Node 库计。
    target: 'baseline-widely-available',
    // 这份产物是**发给浏览器**的：注释、缩进与长标识符全是要用户下载与解析的字节。
    // 保留 sourcemap 作为可调试性补偿（宿主按 `//# sourceMappingURL` 取图谱），
    // 所以「压缩了但还能查」两头都在。构建期纯度门与 banner/footer 不受影响；
    // 产物自检（`tests/packaging-build.test.ts`）按**行为**钉注册壳与 require 集合，
    // 不按压缩后的文本形状——否则一开压缩，静态扫文本的门就自己睡着了。
    minify: true,
    dts: false, // dts 会把 banner/footer 包进 .d.cts 弄坏解析
    sourcemap: true,
    clean: false, // host 已 clean；两个配置同写 lib/
    deps: {
      onlyBundle: false as const, // 归属已由下面两个谓词全量表定；关闭白名单过滤，消掉构建期 hint
      neverBundle: isRequested, // 模块表能答的 require 留 import
      alwaysBundle: (s) => !isRequested(s), // 其余全 inline（npm 依赖）
    },
    define: {
      // 四键缺一，inline 的 node 习惯依赖在浏览器 boot 抛 ReferenceError
      'process.env': '{}',
      'process.env.NODE_ENV': JSON.stringify(NODE_ENV),
      'import.meta.env.MODE': JSON.stringify(NODE_ENV),
      'import.meta.env': JSON.stringify({ MODE: NODE_ENV }),
      // browser CJS 无模块加载器——杜绝 stray 引用解析到 Node loader
      'import.meta.resolve': 'undefined',
    },
    // CJS 输出会让部分传递依赖解析到它们的 Node 入口——浏览器条件导出必须权威
    inputOptions: {
      // 平台只能写在这里，不能写顶层的 `platform`：`format: 'cjs'` 时 tsdown 在合并
      // `inputOptions` **之前**就把平台钉成 node，顶层那份到不了 rolldown，还会换来一条
      // 「`platform: 'browser'` 被忽略」的 WARN。写在 `inputOptions` 里既是真生效的平台，
      // 也让 shims 插件按非 node 分支给 CJS 补 `import.meta.url/filename/dirname` 的三条
      // define（现状无人引用，产物字节不变）。
      platform: 'browser',
      resolve: { conditionNames: ['browser', 'import', 'require', 'default'] },
    },
    // （noExternal 双保险不需要——deps.alwaysBundle 已是全量 inline 语义，noExternal 与之互斥，
    //   两者同时给会让构建直接报错）
    plugins: [
      cssInline(),
      {
        // 构建期纯度门：@deepseek-ai/* 值 import 不在平台表 → 构建失败
        //（type-only import 已被擦除，到不了这道门）；Node builtin 闯进浏览器 bundle 同理必炸
        name: 'dsh-novel-bundle-purity',
        resolveId(source: string) {
          // zod 只许在 Node 半读口（body-readers.ts）：浏览器半若 import 它，校验器会被 inline 进 client bundle。
          if (source === 'zod' || source.startsWith('zod/')) {
            throw new Error(
              'client bundle purity: zod 只许在 Node 半读口（body-readers.ts）——浏览器半 import 它会把校验器 inline 进 client bundle',
            )
          }
          if (NODE_BUILTINS.has(source)) {
            throw new Error(
              `client bundle purity: Node 内建 "${source}" 不能进浏览器模块表——选依赖的 browser 导出或提供浏览器实现`,
            )
          }
          if (!source.startsWith('@deepseek-ai/')) return null
          if (isRequested(source)) return null
          throw new Error(
            `client bundle purity: "${source}" 不在平台模块表——跨插件值 import 被禁；跨插件协作走 cordis 服务（type-only import 不受此门限制）`,
          )
        },
      },
    ],
    outputOptions: {
      entryFileNames: 'client.js',
      // dsh.client 包 ./client 导出必须用的闭合工厂（官方三段式）
      // id 必须等于 package.json 的 name（scoped 包同款：@anionex/dsh-vision-toolkit 的 banner 即全名）
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify('@xrn1997/dsh-novel')}, factory: (require) => {`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
  {
    // 浏览器半的声明单独一趟：CJS 产物的 dts 只出空壳，故用 ESM 的 dtsOnly 只出
    // `lib/client.d.ts`（不写 JS），与上面的 CJS `client.js` 各管一头。
    entry: { client: '../client/src/index.tsx' },
    outDir: 'lib',
    format: ['esm'] as 'esm'[],
    target: 'baseline-widely-available',
    fixedExtension: false,
    dts: { dtsOnly: true, tsc: { eager: true } },
    clean: false,
    deps: {
      onlyBundle: false as const,
      neverBundle: isClientTypePeer,
      alwaysBundle: (s: string) => !isClientTypePeer(s),
    },
    inputOptions: {
      platform: 'browser',
      resolve: { conditionNames: ['browser', 'import', 'require', 'default'] },
    },
  },
  ...(TTS_EVAL
    ? [
        {
          // 本机评测专用入口：纯逻辑、无宿主依赖。
          // 出到过程目录而不是 `lib/`——插件公开面与 npm 包都不认识它。
          entry: { 'tts-planner': '../server/src/services/tts/planner/chapter-planner.ts' },
          outDir: '.superpowers/tts-eval/lib',
          format: ['esm'] as 'esm'[],
          platform: 'node' as const,
          target: 'es2024',
          fixedExtension: false,
          dts: false,
          clean: false,
          deps: {
            onlyBundle: false as const,
            neverBundle: (s: string) => s.startsWith('@deepseek-ai/') || s === 'playwright-core',
            alwaysBundle: (s: string) => !s.startsWith('@deepseek-ai/') && s !== 'playwright-core',
          },
        },
      ]
    : []),
])
