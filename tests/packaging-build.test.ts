import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import ts from 'typescript'
import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import type { MarkupJob } from '@dsh-novel/server/services/local/document-workers.js'
import { samplePdf } from './fixtures/local-documents.js'
import { makeTempDir } from './temp-dir.js'

// 构建产物自检（先 pnpm build 或 pnpm test:pack）——常规集已排除本文件
const LIB = 'packages/plugin/lib'
const hasLib = existsSync(`${LIB}/index.js`) && existsSync(`${LIB}/client.js`)

/** 盘上 `lib/` 的全部产物，按包根相对路径（与 `package.json` 的 `files` 同一形状）。 */
function builtArtifacts(dir: string = LIB, prefix = 'lib'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? builtArtifacts(`${dir}/${entry.name}`, `${prefix}/${entry.name}`)
      : [`${prefix}/${entry.name}`],
  )
}

/** 在 vm 里真跑一遍注册壳：拿 `load` 行、调一次 factory，交回 exports 与它**实际请求**的模块表。
 *  为什么不扫文本：压缩后 `require("x")` 的形态没了（factory 的参数名与调用点一起短化），
 *  静态扫文本会扫出零条 require——那等于门自己睡着了。参数用最小模块表：react 给模块求值期
 *  真会用的成员（createContext 等），其余给可调用的万能桩。 */
function runClientBundle(js: string): {
  id: string
  exportsObj: Record<string, unknown>
  required: string[]
} {
  const rows: Array<{ id: string; factory: (req: (spec: string) => unknown) => Record<string, unknown> }> = []
  const loader = {
    load: (row: (typeof rows)[number]) => {
      rows.push(row)
    },
  }
  runInNewContext(js, { window: { __ModuleLoader__: loader } })
  if (rows.length !== 1) throw new Error(`注册壳应登记一行，实际 ${String(rows.length)} 行`)
  const row = rows[0]
  if (row === undefined) throw new Error('注册壳没登记任何行')
  const reactStub = {
    createContext: () => ({ Provider: () => null, Consumer: () => null }),
    createElement: () => null,
    useEffect: () => undefined,
    useState: () => [undefined, () => undefined],
    useRef: () => ({ current: null }),
    useMemo: (f: () => unknown) => f(),
    useCallback: (f: unknown) => f,
    memo: (c: unknown) => c,
    useSyncExternalStore: () => undefined,
  }
  const required: string[] = []
  const req = (spec: string): unknown => {
    required.push(spec)
    return spec === 'react' ? reactStub : new Proxy({}, { get: () => () => null })
  }
  return { id: row.id, exportsObj: row.factory(req), required }
}

describe.skipIf(!hasLib)('构建产物（先跑 pnpm build 或 pnpm test:pack）', () => {
  it('发布包的独立线程能解析 Markdown 和渲染 PDF 扫描页', async () => {
    const dir = await makeTempDir('novel-workers-')
    const file = resolve(dir, 'book.md')
    const output = resolve(dir, 'content.jsonl')
    writeFileSync(file, '# 起点\n\n读一段**文字**。')
    const markup = new Worker(resolve(LIB, 'markup-worker.js'), {
      workerData: {
        format: 'markdown',
        xhtml: false,
        file,
        output,
        maxChapters: 10,
        maxBytes: 4096,
        maxChapterBytes: 2048,
        depth: 32,
        nodes: 100,
      } satisfies MarkupJob,
    })
    try {
      const response: unknown[] = await once(markup, 'message')
      const body = readFileSync(output, 'utf8')
      const chapter = JSON.parse(body) as ChapterContent
      if (chapter.kind !== 'rich') throw new Error('文档工作线程未生成图文正文')
      expect(response[0]).toMatchObject({
        data: { chapters: [{ name: '起点', documentId: chapter.documentId, start: 0, end: Buffer.byteLength(body) }] },
      })
      expect(chapter.nodes).toMatchObject([
        { tag: 'p', children: [{ text: '读一段' }, { tag: 'strong' }, { text: '。' }] },
      ])
      expect(chapterContentToText(chapter)).toBe('读一段文字。')
    } finally {
      await markup.terminate()
    }
    const pdf = new Worker(resolve(LIB, 'pdf-worker.js'))
    try {
      const original = resolve(dir, 'book.pdf')
      writeFileSync(original, samplePdf())
      pdf.postMessage({ kind: 'render', file: original, index: 1 })
      const response: unknown[] = await once(pdf, 'message')
      expect(response[0]).toMatchObject({ kind: 'image' })
    } finally {
      await pdf.terminate()
    }
  }, 20_000)
  it('host 半：ESM、含插件身份与 API 前缀、无 ModuleLoader 泄染', () => {
    const js = readFileSync(`${LIB}/index.js`, 'utf8')
    expect(js).toContain('@xrn1997/dsh-novel')
    expect(js).toContain('/novel-api')
    expect(js).not.toContain('__ModuleLoader__')
  })
  it('client 半：三段式工厂包裹（load(id) 注册、factory 交回 exports）', () => {
    const js = readFileSync(`${LIB}/client.js`, 'utf8')
    expect(js.trimStart().startsWith('window.__ModuleLoader__.load({')).toBe(true)
    // footer 形态会被压缩器重写（`return module.exports` 会与导出赋值合并成逗号表达式、标识符也短化），
    // 所以这里钉**行为**而不是文本：真跑一遍注册壳，拿到 factory 调一次，交回的对象必须像一份插件。
    const { id, exportsObj } = runClientBundle(js)
    expect(id).toBe('@xrn1997/dsh-novel')
    expect(typeof exportsObj.apply).toBe('function')
    expect(Array.isArray(exportsObj.inject)).toBe(true)
    expect(exportsObj.name).toBe('@xrn1997/dsh-novel/client')
    const mapIdx = js.indexOf('//# sourceMappingURL=')
    expect(mapIdx, 'sourcemap 尾注丢了：压缩后仍要可调试').toBeGreaterThan(
      js.lastIndexOf('window.__ModuleLoader__.load'),
    )
    expect(js).toContain('sidebar.panellist') // 全局面板入口进了 bundle
    expect(js).toContain('@xrn1997/dsh-novel.status') // 常驻状态层注册仍在（id 带插件前缀）
    // 运行参数已搬进小说面板「设置」tab，不再注册 `plugins.bundle.config`；
    // 断言编译后的槽位调用形态与面板内设置视图，压缩器会把引号统一成反引号，三种都收。
    expect(js).toMatch(/name:\s*["'`]main["'`]/)
    expect(js).toMatch(/name:\s*["'`]shell\.overlay["'`]/)
    expect(js).toContain('data-novel-view')
    expect(js).not.toMatch(/name:\s*["'`]plugins\.bundle\.config["'`]/)
  })
  it('client 半纯度：require 集合恰为约定两条', () => {
    const js = readFileSync(`${LIB}/client.js`, 'utf8')
    // 分母用 factory 真的请求到的模块（压缩后文本形态已不可扫）。先钉分母非空：
    // 记账没接上时下面的「集合相等」是恒真，纯度门就退化成一条永远绿的断言。
    const { required } = runClientBundle(js)
    expect(required.length, '一条 require 都没抓到：记账的 require 没接上（纯度门变成空断言）').toBeGreaterThan(0)
    // 这份清单是**独立抄本**（不 import tsdown.config.ts 的 PLATFORM_MODULES），否则「配置写宽了」
    // 会连同测试一起变宽，守卫退化成回声。判据取**集合相等**而不是「白名单外为空」：白名单只约束
    // 「没多要」，集合相等把「没少记」也钉住——多一条 require 与漏记一条都会红。
    // 宿主 client 包一条都不许出现在这里：配置页走 `configForms`（ADR-0192），不引原语。
    expect([...new Set(required)].sort()).toEqual(['react', 'react/jsx-runtime'])
  })
  it('dts 存在且导出入口签名', () => {
    const dts = readFileSync(`${LIB}/index.d.ts`, 'utf8')
    expect(dts).toContain('apply')
    expect(dts).toContain('Config')
  })
  it('发布包的两个 apply 都接受宿主的 Cordis Context 并拒绝空对象', () => {
    // 在包内用包名自引用，让 TypeScript 通过 exports 找到构建后的声明。
    const consumer = resolve('packages/plugin/consumer.ts')
    const source = `
      import type { Context } from '@deepseek-ai/cordis'
      import { apply as server } from '@xrn1997/dsh-novel'
      import { apply as client } from '@xrn1997/dsh-novel/client'
      declare const ctx: Context
      server(ctx)
      client(ctx)
      // @ts-expect-error 服务端的 Context 引用断开时，skipLibCheck 会让空对象也通过
      server({})
      // @ts-expect-error 客户端也必须保留 Context 约束
      client({})
    `
    const options = {
      module: ts.ModuleKind.Preserve,
      target: ts.ScriptTarget.ES2024,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
    }
    const host = ts.createCompilerHost(options)
    const read = host.readFile.bind(host)
    host.readFile = (file) => (resolve(file) === consumer ? source : read(file))
    const program = ts.createProgram([consumer], options, host)
    expect(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), host)).toBe('')
  })
  it('发布清单里的 lib 条目与构建产物逐项相等', () => {
    // `files` 精确到产物后，「构建多出一个文件却没进清单」不会再被默认门抓到：默认门只钉几条必在项，
    // 发版工作流也只核 tarball 里的固定名单。判据取**集合相等**：多一条盘上垃圾与漏一条产物都会红。
    const manifest = JSON.parse(readFileSync('packages/plugin/package.json', 'utf8')) as { files?: string[] }
    const declared = (manifest.files ?? []).filter((entry) => entry.startsWith('lib/')).sort()
    expect(declared.length, '发布清单没有 lib 条目：上一行过滤条件写错了').toBeGreaterThan(0)
    expect(builtArtifacts().sort()).toEqual(declared)
  })
  it('随包文本文件不含 CR 换行（防 npm 与 Release 产物字节分叉）', () => {
    const BINARY_EXTS = new Set([
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.ico',
      '.bmp',
      '.woff',
      '.woff2',
      '.ttf',
      '.otf',
      '.zip',
      '.gz',
    ])
    const expand = (base: string, relPath: string): string[] => {
      const full = `${base}/${relPath}`
      if (!existsSync(full)) return []
      if (!statSync(full).isDirectory()) return [full]
      return readdirSync(full, { withFileTypes: true }).flatMap((entry) => expand(base, `${relPath}/${entry.name}`))
    }
    const manifest = JSON.parse(readFileSync('packages/plugin/package.json', 'utf8')) as { files?: string[] }
    const targets = [
      // prepack 把仓根这两份原文复制进包根；全新检出里包根镜像还没生成，扫原文才不落空。
      'README.md',
      'LICENSE',
      ...['package.json', ...(manifest.files ?? [])].flatMap((entry) => expand('packages/plugin', entry)),
    ]
    const crFiles: string[] = []
    for (const file of targets) {
      const dot = file.lastIndexOf('.')
      if (dot !== -1 && BINARY_EXTS.has(file.slice(dot).toLowerCase())) continue
      const text = readFileSync(file, 'utf8')
      if (text.includes('\r')) crFiles.push(file)
    }
    expect(crFiles, `随包文本带 CR：${crFiles.join(', ')}`).toEqual([])
  })
})
