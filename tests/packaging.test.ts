import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import * as semver from 'semver'
import { ENTRY_ID } from '../packages/client/src/sources/config-page-types.js'
import { must } from './support/fixture.js'

/**
 * `package.json` / locale 文件的读数面：`JSON.parse` 交出来的是 unknown，这里按路径逐段取。
 * 这是**发布产物清单门**，所以取法必须是「取不到就抛」——静默读到 undefined 会让下面的
 * toBe 断言变成「两个 undefined 相等」的假绿。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function at(root: unknown, ...path: string[]): unknown {
  let cur = root
  for (const key of path) {
    if (!isRecord(cur)) throw new Error(`清单路径 ${path.join('.')} 在 ${key} 处不是对象`)
    if (!(key in cur)) throw new Error(`清单缺键：${path.join('.')}`)
    cur = cur[key]
  }
  return cur
}

function textAt(root: unknown, ...path: string[]): string {
  const value = at(root, ...path)
  if (typeof value !== 'string') throw new Error(`清单 ${path.join('.')} 不是字符串`)
  return value
}

function recordAt(root: unknown, ...path: string[]): Record<string, unknown> {
  const value = at(root, ...path)
  if (!isRecord(value)) throw new Error(`清单 ${path.join('.')} 不是对象`)
  return value
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

function stringsAt(root: unknown, ...path: string[]): string[] {
  const value = at(root, ...path)
  if (!isStringArray(value)) throw new Error(`清单 ${path.join('.')} 不是字符串数组`)
  return value
}

const jsonOf = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'))

const pkg = jsonOf('packages/plugin/package.json')
const patch = readFileSync('packages/plugin/cordis.patch.yml', 'utf8')

/** 宿主版本号 → 可比较元组 `[major, minor, patch, 预发布档, 预发布序号]`。
 *  预发布档：无预发布(2) > rc(1) > alpha(0)——DSH 已发过 alpha / rc 两档。
 *  不认识的档位直接抛（宁炸不猜）：静默归到某一档会让版本比较悄悄给出错的次序。 */
const verTuple = (v: unknown): number[] => {
  if (typeof v !== 'string') throw new Error(`兼容声明里出现非字符串版本号：${JSON.stringify(v)}`)
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.(\d+))?$/)
  if (m === null) throw new Error(`认不出的宿主版本号：${v}`)
  const [, major, minor, patch, label, num] = m
  if (label !== undefined && label !== 'rc' && label !== 'alpha') {
    throw new Error(`认不出的预发布档（只认 alpha / rc，无预发布即稳定版）：${v}`)
  }
  const tier = label === undefined ? 2 : label === 'rc' ? 1 : 0
  return [Number(major), Number(minor), Number(patch), tier, label === undefined ? 0 : Number(num)]
}
/** 逐位比较到预发布序号。**不截断到 minor**：宿主按 `0.1.N-rc.M` 递增，截断会让
 *  `0.1.5-rc.2 → 0.1.7-rc.1`、`0.1.7-rc.1 → 0.1.8-rc.1` 这类同代漂移静默通过。 */
const cmpVer = (a: number[], b: number[]): number => {
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    // 两侧元组由 verTuple 恒造 5 位；长度不齐说明有别的构造口混进来，宁可炸也不给出错的次序
    if (x === undefined || y === undefined) throw new Error('版本元组长度不一致：两侧都该是 5 位')
    if (x !== y) return x - y
  }
  return 0
}

describe('包形态声明', () => {
  it('入口与 exports', () => {
    expect(at(pkg, 'main')).toBe('lib/index.js')
    expect(at(pkg, 'types')).toBe('lib/index.d.ts')
    expect(at(pkg, 'exports', './client', 'types')).toBe('./lib/client.d.ts')
    expect(at(pkg, 'exports', './client', 'default')).toBe('./lib/client.js')
    expect(at(pkg, 'exports', '.', 'default')).toBe('./lib/index.js')
    expect(at(pkg, 'exports', '.', 'types')).toBe('./lib/index.d.ts')
  })
  it('dsh 声明（嵌套形态，client-modules 与 plugin add 依赖它）', () => {
    expect(at(pkg, 'dsh', 'bundle', 'patch')).toBe('./cordis.patch.yml')
    expect(at(pkg, 'dsh', 'client', 'platform')).toBe('web')
    // dsh.client.inject 是**包名**依赖边（宿主 client-modules 的 WebBootEntry，可选），与客户端
    // 条目里那份**服务名** inject 是两套东西：这条只管激活期排序，不产生运行时 import，
    // 所以 client bundle 的 require 集合仍只有平台模块表里那些（见 tsdown.config.ts）。
    // locale 是唯一的在册条目：文案字典靠 ctx.get('locale') 读宿主语言服务。这条边只保证包
    // 按序到达；服务本身由 locale 包的 immediately 在正常组合里先提供——apply 时读一次，
    // 晚到/缺席退回内置中文（ADR-0038），不炸。
    // client bundle 的 require 集合只有宿主静态模块表里的 react 两条（ADR-0067）：配置页走
    // `configForms`，不引任何宿主 client 包，因此没有其它到达依赖可声明。
    expect(stringsAt(pkg, 'dsh', 'client', 'inject')).toEqual(['@deepseek-ai/dsh-client-locale'])
    // 「对话区 tab 已撤 / 单一归属」由 tests/client/panel-registration.test.tsx 钉（座位集合），
    // 本文件不重复那条读数，只钉包声明面。
  })
  it('engines.dsh 是安装闸：窗口盖住全部真机代次、下界就是支持地板、不越过下一条线', () => {
    const releases = recordAt(pkg, 'xrn1997', 'dshReleases')
    // 编译所依的 dsh-tools 号 = 宿主号（官方包同号下发）：它必须自己就在册，
    // 否则就是拿一版没声明过的类型面在编译
    const dev = textAt(pkg, 'devDependencies', '@deepseek-ai/dsh-tools')
    expect(at(releases, dev)).toBe('compatible') // 在册即声称实测过：每一版「真跑了什么」住把它加进册的那次提交正文，注释不抄那份读数
    // 只许出现已验过的状态词：多一个 'unknown' / 'incompatible' 就是把「没验过」写进兼容门面
    expect([...new Set(Object.values(releases))]).toEqual(['compatible'])
    const range = textAt(pkg, 'engines', 'dsh')
    expect(range).toBe('>=0.2.2-rc.1 <0.5.0-0')
    const asHost = (v: string): boolean => semver.satisfies(v, range, { includePrerelease: true })
    for (const version of Object.keys(releases)) expect(asHost(version), `${version} 在账本里就必须在窗口内`).toBe(true)
    expect(asHost('0.2.2-rc.1'), '支持地板必须在窗口内').toBe(true)
    expect(asHost('0.1.7-rc.1'), '窗口外的旧线不许放行').toBe(false)
    // 天花板必须是下一条线的起点：`<0.5.0` 在 includePrerelease 语义下会放行 0.5.0-alpha.1
    expect(asHost('0.4.0-rc.1'), '新代次必须在窗口内').toBe(true)
    expect(asHost('0.5.0-alpha.1'), '天花板越过下一条线').toBe(false)
    // 范围会原样进市场清单卡的一行字段：不写成长串组合，这里留 256 的防御上界。
    expect(range.length).toBeLessThanOrEqual(256)
    // 公开 `dsh` 字段只留官方声明：账本进私有命名空间，`dsh.engines` 不是官方字段
    expect(at(pkg, 'dsh')).not.toHaveProperty('compatibility')
    expect(at(pkg, 'dsh')).not.toHaveProperty('engines')
  })
  it('编译期 dsh-tools：精确钉版 + 不早于已声明兼容的最新宿主（否则漂移 typecheck 抓不住）', () => {
    const dev = textAt(pkg, 'devDependencies', '@deepseek-ai/dsh-tools')
    // 精确版本（不带 ^/>=）：契约对齐口径——range 会让「今天绿」随安装悄悄漂
    expect(dev).toMatch(/^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/)
    // 已声明兼容的宿主版本里取最高宿主，逐位比到预发布序号
    const newest = Object.keys(recordAt(pkg, 'xrn1997', 'dshReleases'))
      .map(verTuple)
      .reduce((a, b) => (cmpVer(b, a) > 0 ? b : a))
    // devDep 编译于比声称兼容的宿主更老的类型面 = 假绿
    expect(cmpVer(verTuple(dev), newest)).toBeGreaterThanOrEqual(0)
  })
  it('files 含挂载产物与包级文档', () => {
    const files = stringsAt(pkg, 'files')
    // `files` 精确到产物：整目录 `lib` 会把盘上任何构建垃圾一起发出去。本包的 client 产物是压缩过的
    // 浏览器 bundle，构建期特意保留 `//# sourceMappingURL` 供宿主取图谱（tsdown 配置有注释），
    // 所以那份 map 是**产物的一部分**，必须显式随包发布；除此之外不许再带别的 map。
    expect(files).not.toContain('lib')
    expect(files).toEqual(
      expect.arrayContaining([
        'lib/index.js',
        'lib/index.d.ts',
        'lib/client.js',
        'lib/client.d.ts',
        'lib/pdf-worker.js',
        'lib/markup-worker.js',
      ]),
    )
    expect(files).toContain('lib/client.js.map')
    for (const entry of files.filter((file) => file.endsWith('.map'))) {
      expect(entry, '只有被 sourceMappingURL 指到的 client map 允许进包').toBe('lib/client.js.map')
    }
    expect(files).toContain('cordis.patch.yml')
    // 用户入口与许可随包发：删掉它们不会有别的门变红（README 不在包内不影响本仓测试），
    // 但装好的包里没有 README / LICENSE 就是发布事故。判据只钉「在清单里」，不钉内容。
    expect(files).toContain('README.md')
    expect(files).toContain('LICENSE')
    // README 的截图按包根相对路径解析：不进 files，npm 页面就是一组破图。
    expect(files).toContain('docs/screenshots')
  })
  it('README 的本地插图随包发布', () => {
    const files = stringsAt(pkg, 'files')
    const readme = readFileSync('README.md', 'utf8')
    const images = [...readme.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => must(match[1], 'README 插图目标'))
    const local = images.filter((image) => !/^(?:https?:|data:|#)/.test(image))
    expect(local.length, 'README 没有本地插图').toBeGreaterThan(0)
    for (const image of local) {
      expect(existsSync(image), `README 引用的插图本地不存在：${image}`).toBe(true)
      expect(
        files.some((entry) => image === entry || image.startsWith(`${entry}/`)),
        `README 插图 ${image} 不在发布清单里`,
      ).toBe(true)
    }
  })
  it('包内截图是仓根截图的入库镜像：市场按条目 URL 解析包内相对路径', () => {
    // 市场（awesome-dsh-plugin 的 recorder）取图的基准是**条目 URL 目录** + screenshots.json
    // 里的相对路径。条目指到 packages/plugin 之后，那个基准就是包根，所以清单里的图必须真在
    // 包目录下；指不到的图会被静默判 404 丢掉。仓根 docs/screenshots 仍是唯一事实源，
    // 包内这份由 prepack 刷新，本门钉住两侧同一份字节，免得改了图只更新一边。
    const declared = JSON.parse(readFileSync('packages/plugin/screenshots.json', 'utf8')) as unknown
    expect(Array.isArray(declared) && declared.length > 0 && declared.every((item) => typeof item === 'string')).toBe(
      true,
    )
    const images = declared as string[]
    for (const image of images) {
      expect(image.startsWith('/'), `截图不能是绝对路径：${image}`).toBe(false)
      expect(image.split('/'), `截图不能跳出包目录：${image}`).not.toContain('..')
      const mirror = path.join('packages/plugin', image)
      expect(existsSync(image), `仓根缺截图：${image}`).toBe(true)
      expect(existsSync(mirror), `包内缺截图（改图后忘了提交镜像？）：${mirror}`).toBe(true)
      expect(readFileSync(mirror).equals(readFileSync(image)), `包内截图与仓根不一致：${image}`).toBe(true)
    }
    // 镜像目录里不许有清单之外的文件：多出来的图既不会被市场读到，也会跟着 npm 包发出去。
    expect(readdirSync('packages/plugin/docs/screenshots').sort()).toEqual(
      images.map((image) => path.basename(image)).sort(),
    )
  })
  it('展示元信息：icon 与 locale meta 随包导出（宿主未激活也读，缺失即落包名与默认插画）', () => {
    expect(at(pkg, 'icon')).toBe('./icon.svg')
    expect(at(pkg, 'exports', './icon')).toBe('./icon.svg')
    expect(at(pkg, 'exports', './locale/*.json')).toBe('./locale/*.json')
    expect(stringsAt(pkg, 'files')).toEqual(expect.arrayContaining(['locale', 'icon.svg']))
    const icon = readFileSync('packages/plugin/icon.svg', 'utf8')
    expect(icon).toContain('<svg')
    // 宿主按**图片**渲染图标（不内联、不继承 currentColor、页面样式层进不去），所以图标必须是
    // 自包含几何：不写 <style>、不写媒体查询，深浅两档的对比度由固定色自己兜住（见 icon.svg 头注）。
    expect(icon, '图标写了样式层或媒体查询').not.toMatch(/<style|@media/)
    expect(Buffer.byteLength(icon)).toBeLessThanOrEqual(256 * 1024)
    for (const lang of ['zh', 'en']) {
      const meta = recordAt(jsonOf(`packages/plugin/locale/${lang}.json`), 'meta')
      expect(typeof meta.title).toBe('string')
      expect(textAt(meta, 'title').trim().length).toBeGreaterThan(0)
      expect(typeof meta.description).toBe('string')
      expect(textAt(meta, 'description').trim().length).toBeGreaterThan(0)
    }
  })
  // 宿主插件详情页渲染的长介绍是各语言 locale `meta.detail` 点名的短文档；不声明就回退整篇 README
  // （太长，而且 README 的截图不在包内，详情页只剩破图）。声明了却形状不对 / 文件缺失 / 没进包，
  // 宿主按 invalid 报错且**不回退 README**——所以每个语言钉四条：声明在场、形状合规、文件在场、
  // 进发布清单，外加文档里每张本地插图也进发布清单。
  it('详情页短文档：每语言 meta.detail 点名、随包发布、插图也在清单里', () => {
    const files = stringsAt(pkg, 'files')
    for (const lang of ['zh', 'en']) {
      const detail = textAt(recordAt(jsonOf(`packages/plugin/locale/${lang}.json`), 'meta'), 'detail')
      // 包根相对、`/` 分隔、不带盘符与空白；宿主还挡掉 `.` / `..` 段
      expect(detail, `${lang} 的 meta.detail 不是包根相对、/ 分隔的 .md 路径`).toMatch(
        /^[^/\s:\\]+(?:\/[^/\s:\\]+)*\.md$/,
      )
      expect(
        detail.split('/').every((seg) => seg !== '.' && seg !== '..'),
        `${lang} 的 meta.detail 含 . 或 .. 段`,
      ).toBe(true)
      // 宿主的插件文档规范只认住在子目录里的详情文档：根级文档的邻居图片不会随包发布。
      // 宿主那条发布校验只扫它自己的 packages/，所以这条判据由本门自持。
      expect(detail.split('/').length, `${lang} 的详情文档必须住在子目录`).toBeGreaterThan(1)
      const detailPath = `packages/plugin/${detail}`
      expect(existsSync(detailPath), `${lang} 的 meta.detail 指向不存在的文件`).toBe(true)
      expect(files, `${lang} 的详情文档不进发布清单，装好的包读不到`).toContain(detail)

      const markdown = readFileSync(detailPath, 'utf8')
      // 短文档只有插图行：散文的家是 README，这里抄一份就是第二份事实源（分层表见 AGENTS.md）
      expect(markdown.trim(), `${lang} 的详情文档只许写插图行，散文住 README`).toMatch(
        /^(?:!\[[^\]]*\]\([^)\s]+\)\s*)+$/,
      )
      const images = [...markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => must(match[1], '插图目标'))
      expect(images.length, `${lang} 的详情文档没有插图，详情页就只剩一段文字`).toBeGreaterThan(0)
      for (const image of images) {
        expect(image, `${lang} 的详情文档引了远程图片`).not.toMatch(/^(?:https?:|data:)/)
        const path = `${detail.slice(0, detail.lastIndexOf('/') + 1)}${image}`
        expect(files, `${lang} 的插图 ${path} 不进发布清单，详情页就是一张破图`).toContain(path)
        expect(existsSync(`packages/plugin/${path}`), `${lang} 的插图 ${path} 本地就没有`).toBe(true)
      }
    }
  })
  // 详情插图按**图片**读（宿主给响应挂 CSP sandbox，不解析内容），所以必须自包含：不引外部资源、
  // 不带脚本与事件处理器。形状钉 640×300：详情页给图片的位置就这么多，超尺寸只会被缩放。
  // 画面里的字一律是描边后的 path：字体不参与图片渲染（缺字体会换字形、平台间会漂），
  // 文案住 locale 的 meta.description 与详情文档的 alt。中英各一张，各自带自己的界面词。
  it('详情插图自包含、640×300、无样式层与文字', () => {
    for (const path of ['packages/plugin/docs/preview.svg', 'packages/plugin/docs/preview.zh.svg']) {
      const svg = readFileSync(path, 'utf8')
      expect(svg).toContain('width="640"')
      expect(svg).toContain('height="300"')
      expect(svg).toContain('viewBox="0 0 640 300"')
      expect(svg, `${path} 带脚本或事件处理器`).not.toMatch(/<script|\son[a-z]+="/)
      expect(svg, `${path} 引了外部资源`).not.toMatch(/href="https?:|<image|xlink:/)
      expect(svg, `${path} 带样式层`).not.toMatch(/<style|@media/)
      expect(svg, `${path} 带文字`).not.toContain('<text')
      expect(svg, `${path} 带 foreignObject 或动画`).not.toMatch(/<foreignObject|<animate/)
      expect(Buffer.byteLength(svg), `${path} 超过 1 MiB`).toBeLessThanOrEqual(1024 * 1024)
    }
  })
  // 图标是**用途定制**的 36 画布几何（书脊 + 书页，星形是 evenodd 真镂空），不再复用侧栏的
  // 1025 单位「书」字形：宿主按图片渲染，那套笔画密度在 20 px 行内尺寸下会糊成一团。侧栏
  // 仍用 `NOVEL_GLYPH_PATH`（currentColor 跟随主题），两者不共享单点是有意的。
  it('图标：36 画布、自包含几何，不借用侧栏字形', () => {
    const icon = readFileSync('packages/plugin/icon.svg', 'utf8')
    expect(icon).toContain('width="36"')
    expect(icon).toContain('height="36"')
    expect(icon).toContain('viewBox="0 0 36 36"')
    expect(icon, '图标带文字、位图或动画').not.toMatch(/<text|<image|foreignObject|<animate/)
    expect(icon, '图标引了外部资源').not.toMatch(/xlink:|href="https?:/)
  })
  it('peerDeps 覆盖宿主面：官方 @deepseek-ai/* 一律 peer，不进 dependencies', () => {
    expect(Object.keys(recordAt(pkg, 'peerDependencies'))).toEqual(
      expect.arrayContaining([
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-tools',
        '@deepseek-ai/schemastery',
        'react',
        'react-dom',
      ]),
    )
    // 官方包由宿主提供（收录规范：官方 @deepseek-ai/* 用 peerDependencies 声明）
    expect(Object.keys(recordAt(pkg, 'dependencies')).filter((name) => name.startsWith('@deepseek-ai/'))).toEqual([])
  })
  it('README 兼容窗口、实测名单和徽章与发布清单一致', () => {
    const readme = readFileSync('README.md', 'utf8')
    const versions = Object.keys(recordAt(pkg, 'xrn1997', 'dshReleases'))
    const span = `${versions[0]} … ${versions.at(-1)}`
    expect(readme).toContain('`' + textAt(pkg, 'engines', 'dsh') + '`')
    expect(readme).toContain(versions.join('、'))
    expect(readme).toContain(
      `![Tested with DSH ${span}](https://img.shields.io/badge/DSH-${encodeURIComponent(span.replaceAll('-', '--'))}-brightgreen)`,
    )
    expect(readme).toContain('engines.dsh')
    expect(readme).toContain('xrn1997.dshReleases')
  })

  it('dsh-tools peer 与 engines.dsh 同窗：旧代次不认 engines.dsh 时按 peer 回退', () => {
    const range = textAt(pkg, 'engines', 'dsh')
    expect(textAt(pkg, 'peerDependencies', '@deepseek-ai/dsh-tools')).toBe(range)
    const dev = textAt(pkg, 'devDependencies', '@deepseek-ai/dsh-tools')
    // 宿主判定带 `includePrerelease`：`engines.dsh` 在场时只认它，缺它时才按同一模式比较 dsh* peer。
    // 一条连续区间即可放行线内所有 rc / patch，不必逐代开口。这里钉区间语义而不是字符串形状——
    // 线内自动放行，跨到下一宿主线才要重验。
    // 比较模式必须与宿主一致：若按默认 semver（排除预发布）来验，会得出相反读数。
    const asHost = (v: string): boolean => semver.satisfies(v, range, { includePrerelease: true })
    expect(asHost(dev)).toBe(true)
    // 早期宿主忽略 register 的 when 选项，关闭工具后仍会向模型投递。
    expect(asHost('0.1.7-rc.1')).toBe(false)
    expect(asHost('0.2.1-rc.5')).toBe(false)
    expect(asHost('0.2.2-alpha.1')).toBe(false)
    expect(asHost('0.2.2-rc.1')).toBe(true)
    expect(asHost('0.2.2-rc.2')).toBe(true)
    expect(asHost('0.3.0-rc.1')).toBe(true)
    expect(asHost('0.3.1')).toBe(true)
    expect(asHost('0.4.0-alpha.1')).toBe(true)
    expect(asHost('0.4.0-alpha.2')).toBe(true)
    expect(asHost('0.4.0-rc.1')).toBe(true)
    expect(asHost('0.5.0-alpha.1')).toBe(false)
    const releases = recordAt(pkg, 'xrn1997', 'dshReleases')
    expect(Object.keys(releases).filter((version) => !asHost(version))).toEqual([])
  })
  it('cordis.patch.yml：单条 insert，name=包名', () => {
    expect(patch.trimStart().startsWith('- insert:')).toBe(true)
    expect(ENTRY_ID).toBe('dsh-novel')
    expect(patch).toContain(`id: ${ENTRY_ID}`)
    expect(patch).toContain("name: '@xrn1997/dsh-novel'")
    expect(patch.match(/- insert:/g)).toHaveLength(1) // 双挂载 = 整树 boot 失败（调研 §风险 5）
  })
})

describe('依赖边界：宿主语音服务的类型只借不依赖', () => {
  /** 递归列出 src 下的 TS 源文件（不引 glob 依赖，门自身保持零新依赖） */
  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, ent.name)
      if (ent.isDirectory()) out.push(...sourceFiles(file))
      else if (file.endsWith('.ts') || file.endsWith('.tsx')) out.push(file)
    }
    return out
  }

  /**
   * 值 import 的三类形态：具名 / 默认（带 `from`）、动态 `import()`、裸副作用 import（无 `from`）。
   * **按语句看，不按行看**：先把源码里的换行与连续空白折成单空格——多行 import 否则会逃过逐行正则，
   * 一句跨行的 `import {\n  x,\n} from 'pkg'` 会被当成 type-only 放行。
   */
  function valueImportOf(packageName: string): RegExp {
    const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const spec = `['"]${escaped}(?:\\/[^'"]*)?['"]`
    // 跨语句不认账：无分号风格下换行就是语句界，`[^;]` 会从「import { … } from 'react'」
    // 一路爬到下一条 type import 的 from 子句，把纯类型引用误判成值 import——跨度不许越过
    // 下一个 import/export 关键字。
    const stmt = '(?:(?!\\b(?:import|export)\\b)[^;])*?'
    return new RegExp(
      `\\b(?:import|export)\\s+(?!type\\b)${stmt}\\bfrom\\s*${spec}` +
        `|\\bimport\\s*\\(\\s*${spec}` +
        `|(?:^|[\\s;])import\\s+${spec}`,
    )
  }

  /** 折掉换行的源码面（值 import 判据的输入；`valueImportOf` 的配套）。 */
  function sourceOf(file: string): string {
    return readFileSync(file, 'utf8').replace(/\s+/g, ' ')
  }

  it('本地书 worker 能从发布包解析 TXT 编码库和 PDFium 的 WASM', () => {
    expect(recordAt(pkg, 'dependencies')['iconv-lite']).toBe('^0.7.3')
    expect(textAt(pkg, 'dependencies', '@hyzyla/pdfium')).toBe(
      textAt(jsonOf('packages/server/package.json'), 'dependencies', '@hyzyla/pdfium'),
    )
  })

  it('`dsh-xiaomi-tts` 只以 type-only import/re-export 出现，且留在 devDependencies', () => {
    // 社区服务包只借类型：运行时 import 会让构建产物依赖一个没进 dependencies 的包。
    const valueImport = valueImportOf('dsh-xiaomi-tts')
    const offenders = sourceFiles('packages/server/src').filter((file) => valueImport.test(sourceOf(file)))
    expect(offenders, '以下源文件把 dsh-xiaomi-tts 当运行时依赖引入了').toEqual([])
    const deps = at(pkg, 'dependencies')
    expect(isRecord(deps) ? deps['dsh-xiaomi-tts'] : undefined).toBeUndefined()
    const dev = recordAt(pkg, 'devDependencies')
    expect(typeof dev['dsh-xiaomi-tts']).toBe('string')
  })

  it('宿主契约包只以 type-only import 出现，且留在 devDependencies（ADR-0109 类型只借不依赖）', () => {
    // 工作区入口与镜像只借宿主契约类型（ISessions / IConversation / IWorkspaces / …）：
    // 值 import 会让构建产物依赖一个没进 dependencies 的包，纯度门（tsdown）也会直接拦。
    // devDeps 版本与编译所依的 dsh-tools 同号同理：按已声明兼容的最新宿主类型面编译。
    const hostTypePackages = [
      '@deepseek-ai/dsh-api-session-controller',
      '@deepseek-ai/dsh-api-workspace-controller',
      '@deepseek-ai/dsh-client-commands',
      '@deepseek-ai/dsh-client-input-trigger',
      '@deepseek-ai/dsh-client-ui-commands',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-workspace',
      '@deepseek-ai/dsh-text-to-speech',
    ]
    const dev = recordAt(pkg, 'devDependencies')
    // 防再漏：宿主契约家族（`@deepseek-ai/dsh-*`，不含工具定义包 `dsh-tools`）的每一枚 devDep 都必须在册——
    // 上面这张手工名单漏一枚，那枚的同号断言与值 import 扫描就整枚失明。
    const family = Object.keys(dev)
      .filter((name) => name.startsWith('@deepseek-ai/dsh-') && name !== '@deepseek-ai/dsh-tools')
      .sort()
    expect([...hostTypePackages].sort(), '宿主契约家族新增 devDep 时要同步补进 hostTypePackages').toEqual(family)
    const dshTools = textAt(pkg, 'devDependencies', '@deepseek-ai/dsh-tools')
    for (const name of hostTypePackages) {
      const valueImport = valueImportOf(name)
      const offenders = sourceFiles('packages/server/src').filter((file) => valueImport.test(sourceOf(file)))
      expect(offenders, `以下源文件把 ${name} 当运行时依赖引入了`).toEqual([])
      expect(recordAt(pkg, 'dependencies')[name]).toBeUndefined()
      expect(typeof dev[name]).toBe('string')
      expect(dev[name], `${name} 应与 dsh-tools 同号（同一代宿主类型面）`).toBe(dshTools)
    }
  })
})
