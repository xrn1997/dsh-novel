import { describe, expect, it } from 'vitest'
import { withoutComments } from '../without-comments.js'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { must } from '../support/fixture.js'
import { clientSources, clientStyleSources } from '../support/source-scan.js'

/**
 * 宿主设计 token 词表守卫（防「引用了宿主根本不存在的 token」这类静默失败）：不存在的别名
 * 不报错、只静默落回硬编码 fallback，深浅两态都不跟随宿主（深色模式会因此失效）。
 * 本词表是宿主 token 名的冻结快照，家就在这个文件里（不依赖宿主安装路径）；宿主契约改名时
 * 随发布物更新本词表——那是契约变了的信号。光/暗两套同名，故一份名单够用。
 * 收录口径是宿主**主题样式表**里的真名；宿主检查器给出的 token 目录是公开子集，不能当全集用
 * （拿子集当分母会把真 token 全判成违规），所以词表比那份目录宽是正常的。
 * 新增 token 前先在宿主发布物里核实真名（核实经过不入库，词表本身就是结论）。
 */
const HOST_TOKENS = new Set<string>([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-bg-mask-1',
  '--dsw-alias-bg-mask-2',
  '--dsw-alias-bg-mask-3',
  '--dsw-alias-bg-mask-drop',
  '--dsw-alias-bg-mask-photo',
  '--dsw-alias-bg-module-platform',
  '--dsw-alias-bg-multi-select',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-border-inverted',
  '--dsw-alias-border-inverted2',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l2-darkmode-thin',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-l4',
  '--dsw-alias-brand-primary',
  '--dsw-alias-brand-primary-invert',
  '--dsw-alias-brand-primary-new-colorprimary-new-color',
  '--dsw-alias-brand-text',
  '--dsw-alias-button-contrast-fill',
  '--dsw-alias-button-elevated-fill',
  '--dsw-alias-button-floating-fill',
  '--dsw-alias-button-floating-hover',
  '--dsw-alias-button-ghost-active-border',
  '--dsw-alias-button-ghost-active-fill',
  '--dsw-alias-button-ghost-active-hover',
  '--dsw-alias-button-info-fill',
  '--dsw-alias-button-info-hover',
  '--dsw-alias-button-primary-dimmed',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-button-primary-hover',
  '--dsw-alias-button-tool-bar-fill',
  '--dsw-alias-button-tool-bar-fill-invisible',
  '--dsw-alias-button-tool-bar-hover',
  '--dsw-alias-interactive-bg-active',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-hover-accent',
  '--dsw-alias-interactive-bg-hover-danger',
  '--dsw-alias-interactive-bg-hover-solid',
  '--dsw-alias-label-caption',
  '--dsw-alias-label-dimmed',
  '--dsw-alias-label-on-color',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-primary-bluish',
  '--dsw-alias-label-primary-dimmed',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-primary-inverted',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-link',
  '--dsw-alias-markdown-citation',
  '--dsw-alias-markdown-code-block',
  '--dsw-alias-markdown-code-block-banner',
  '--dsw-alias-markdown-code-segment-selected',
  '--dsw-alias-markdown-code-segment-unselected',
  '--dsw-alias-markdown-inline-code',
  '--dsw-alias-markdown-placeholder',
  '--dsw-alias-markdown-tag',
  '--dsw-alias-scrollbar-bg-l1',
  '--dsw-alias-scrollbar-bg-l2',
  '--dsw-alias-scrollbar-hover-l1',
  '--dsw-alias-scrollbar-hover-l2',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-state-business-tertiary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-error-secondary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-success-secondary',
  '--dsw-alias-state-success-tertiary',
  '--dsw-alias-state-warn-label',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-warn-secondary',
  '--dsw-alias-state-warn-tertiary',
  '--dsw-alias-toast-bg',
  '--dsw-alias-tooltip-bg',
  '--dsw-alias-tooltip-key-bg',
  '--dsw-alias-tooltip-label',
  '--dsw-specific-bubble',
  '--dsw-specific-bubble-highlight',
  '--dsw-specific-input-major',
  '--dsw-specific-login-input',
  '--dsw-specific-menu',
  '--dsw-specific-selector',
  '--dsw-specific-sidebar-fill',
  '--dsw-specific-sidebar-nav-item-active',
  '--dsw-specific-sidebar-nav-item-active-accent',
  '--dsw-specific-sidebar-nav-item-hover',
  '--dsw-specific-tip',
  '--dsw-elevation-panel',
  '--dsw-elevation-prominent',
  '--dsw-elevation-soft',
  '--dsw-elevation-stroke',
  '--dsw-elevation-stroke-color',
  '--dsw-focus-ring-color',
  '--dsw-focus-ring-width',
  '--dsw-font-family',
  '--dsw-menu-backdrop-filter',
  '--dsw-menu-surface-fill',
  '--dsw-radius-xs',
  '--dsw-radius-sm',
  '--dsw-radius-md',
  '--dsw-radius-lg',
  '--dsw-radius-xl',
  '--dsw-radius-panel',
  '--dsw-shadow-lv1',
  '--dsw-shadow-lv2',
  '--dsw-shadow-lv3',
  '--dsw-static-amber-100',
  '--dsw-static-amber-400',
  '--dsw-static-amber-500',
  '--dsw-static-amber-600',
  '--dsw-static-amber-900',
  '--dsw-static-blue-100',
  '--dsw-static-blue-300',
  '--dsw-static-blue-400',
  '--dsw-static-blue-450',
  '--dsw-static-blue-50',
  '--dsw-static-blue-500',
  '--dsw-static-blue-50p',
  '--dsw-static-blue-600',
  '--dsw-static-blue-75',
  '--dsw-static-blue-800',
  '--dsw-static-blue-900',
  '--dsw-static-blue-950',
  '--dsw-static-deepseek-100',
  '--dsw-static-deepseek-200',
  '--dsw-static-deepseek-300',
  '--dsw-static-deepseek-400',
  '--dsw-static-deepseek-450',
  '--dsw-static-deepseek-50',
  '--dsw-static-deepseek-500',
  '--dsw-static-deepseek-600',
  '--dsw-static-deepseek-700-delete',
  '--dsw-static-deepseek-800',
  '--dsw-static-deepseek-900',
  '--dsw-static-green-100',
  '--dsw-static-green-400',
  '--dsw-static-green-500',
  '--dsw-static-green-900',
  '--dsw-static-neutral-00',
  '--dsw-static-neutral-100',
  '--dsw-static-neutral-1000',
  '--dsw-static-neutral-150',
  '--dsw-static-neutral-200',
  '--dsw-static-neutral-250',
  '--dsw-static-neutral-300',
  '--dsw-static-neutral-400',
  '--dsw-static-neutral-50',
  '--dsw-static-neutral-500',
  '--dsw-static-neutral-550',
  '--dsw-static-neutral-600',
  '--dsw-static-neutral-700',
  '--dsw-static-neutral-800',
  '--dsw-static-neutral-850',
  '--dsw-static-neutral-900',
  '--dsw-static-neutral-bluish-00',
  '--dsw-static-neutral-bluish-100',
  '--dsw-static-neutral-bluish-1000',
  '--dsw-static-neutral-bluish-150',
  '--dsw-static-neutral-bluish-200',
  '--dsw-static-neutral-bluish-300',
  '--dsw-static-neutral-bluish-400',
  '--dsw-static-neutral-bluish-50',
  '--dsw-static-neutral-bluish-500',
  '--dsw-static-neutral-bluish-60',
  '--dsw-static-neutral-bluish-600',
  '--dsw-static-neutral-bluish-700',
  '--dsw-static-neutral-bluish-75',
  '--dsw-static-neutral-bluish-750',
  '--dsw-static-neutral-bluish-800',
  '--dsw-static-neutral-bluish-850',
  '--dsw-static-neutral-bluish-875',
  '--dsw-static-neutral-bluish-900',
  '--dsw-static-neutral-bluish-950',
  '--dsw-static-red-100',
  '--dsw-static-red-400',
  '--dsw-static-red-50',
  '--dsw-static-red-500',
  '--dsw-static-red-600',
  '--dsw-static-red-900',
])

describe('宿主 token 词表守卫（--dsw-* 必须是宿主真名）', () => {
  const sources = [...clientSources(), ...clientStyleSources()]

  it('Moyu 舞台样式已组装进全局样式串', () => {
    expect(NOVEL_CSS).toContain('.novel-moyu-stage')
  })

  it('扫到源码（守卫本身别空转）', () => {
    expect(sources.length).toBeGreaterThan(5)
  })

  it('client 全部源码引用的 --dsw-* 都在宿主词表内', () => {
    const bad: string[] = []
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/var\(\s*(--dsw-[\w-]+)/g)) {
        const token = must(m[1], '正则捕获组 1（--dsw-* token 名）')
        if (!HOST_TOKENS.has(token)) bad.push(`${file}: ${token}`)
      }
    }
    expect(bad, `引用了宿主不存在的 token（会静默落回 fallback）：\n${bad.join('\n')}`).toEqual([])
  })

  it('token 名必须是字面量：`--dsw-${…}` 这类拼接引用扫不到，一并禁掉', () => {
    // 字面量是这一门唯一能核的形态（运行时拼出来的名字既对不上词表，源码侧也看不出是哪个 token）；
    // 禁掉拼接式引用，比留一条核不到的缝更诚实。
    const bad = sources.filter(({ text }) => /--dsw-\$\{/.test(withoutComments(text))).map(({ file }) => file)
    expect(bad, `token 名不许动态拼接（本门只认字面量）：\n${bad.join('\n')}`).toEqual([])
    // 正控：判据对样例有效——否则「扫不到」可能只是正则写坏了
    expect(/--dsw-\$\{/.test('var(--dsw-${kind})')).toBe(true)
  })

  it('词表自身没有「仅单态存在」的假 token（border-l / bg-layer-4 是反例样本）', () => {
    expect(HOST_TOKENS.has('--dsw-alias-border-l')).toBe(false)
    expect(HOST_TOKENS.has('--dsw-alias-bg-layer-4')).toBe(false)
    // l1..l4 四级齐全、层板止于 layer-3
    for (const l of ['l1', 'l2', 'l3', 'l4']) expect(HOST_TOKENS.has(`--dsw-alias-border-${l}`)).toBe(true)
    for (const n of ['1', '2', '3']) expect(HOST_TOKENS.has(`--dsw-alias-bg-layer-${n}`)).toBe(true)
  })
})

/**
 * hex 字面量守卫：上面的 --dsw-* 词表守卫只查宿主 token 真名，管不住视图内联
 * brand hex——视图内联 hex 即绕开 token seam（宿主更换 brand 后全部失联）。本守卫扫 client
 * 全源码的 hex 字面量，白名单只有两处：
 *  ① token 定义处本身（`packages/client/src/styles/`：fallback、`.novel-dark` 钉值与由 token 派生的叠层）；
 * ② 钉死的正文层色值（正文层永不接 token——paperInk 两端字色 / 纸张预设 / 默认纸色）。
 * 视图里再出现任何非白名单 hex 即红。
 */
const HEX_ALLOWED: Record<string, string[] | '*'> = {
  'styles/tokens.css': '*', // token 变量与字面色值的缺省定义
  'styles/shell.css': '*', // .novel-dark 的暗层重钉（同属 token 层）
  'styles/reader.css': '*', // 纸/墨的 token 派生色
  'styles/shelf.css': '*', // 卡片描边与投影的 token 派生色
  'styles/overlays.css': '*', // 浮层投影的 token 派生色
  'styles/tts.css': '*', // 听书条的纸墨派生色与品牌选中态
  'styles/moyu-stage.css': '*', // 摸鱼舞台只引用宿主/小说 token，不在视图内联色
  'styles/moyu-composer.css': '*', // 同上（输入座段）
  'styles/moyu-trajectory.css': '*', // 同上（轨迹段）
  'styles/moyu-overlays.css': '*', // 同上（浮层段）
  'app/util.ts': ['#222', '#e8e8ea'], // paperInk 深/浅字（正文层）
  'reader/prefs-ui.ts': ['#f7f3e8', '#ffffff', '#e8f0e8', '#f0e8e8', '#111315'], // 五款纸张预设（含夜间深色纸）
  'app/store.ts': ['#f7f3e8'], // DEFAULT_PREFS.paperColor（正文层）
}

/** 颜色字面量的**两种形态**都算：hex，以及带字面量成分的颜色函数（`rgb()/rgba()/hsl()/hsla()/color-mix()`）。
 *  口径是「**派生色只准住 token 层**」，所以 `color-mix(in srgb, var(--novel-brand) 8%, transparent)`
 *  这种「基于 token 的派生」同样只准写在 token 层，写在视图里即红。
 *  白名单（`HEX_ALLOWED`）只列 hex 值，函数形态没有白名单——只有整文件 `'*'`（token 层）放行。 */
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|color-mix)\s*\(/g

/** 注释先剥掉再扫（`tests/without-comments.ts` 单点）：口径是「**代码里**不准内联颜色」，
 *  注释里提一句 `rgb()` 不是内联色。 */

function scanColorLiterals(sources: Array<{ file: string; text: string }>): string[] {
  const bad: string[] = []
  for (const { file, text } of sources) {
    const allowed = HEX_ALLOWED[file]
    for (const m of withoutComments(text).matchAll(COLOR_LITERAL_RE)) {
      const lit = m[0].toLowerCase().replace(/\s+$/, '')
      if (allowed === '*') continue
      if (allowed !== undefined && allowed.includes(lit)) continue
      bad.push(`${file}: ${lit}`)
    }
  }
  return bad
}

describe('颜色字面量守卫（派生色只准住 token 层，视图内联即红）', () => {
  it('client 全源码除白名单外零颜色字面量（hex 与 rgb()/hsl()/color-mix() 两种形态）', () => {
    const bad = scanColorLiterals([...clientSources(), ...clientStyleSources()])
    expect(bad, `视图/逻辑层出现内联颜色（应改引 --novel-* token；正文层色值加白名单）：\n${bad.join('\n')}`).toEqual(
      [],
    )
  })

  it('负断言：守卫自身有效——假视图里的 brand hex 会被抓出来', () => {
    expect(scanColorLiterals([{ file: 'views/Fake.tsx', text: "style={{ background: '#2f6feb14' }} " }])).toEqual([
      'views/Fake.tsx: #2f6feb14',
    ])
  })

  it('负断言：白名单文件里的非白名单 hex 也照抓（util.ts 再写 #123 就红）', () => {
    expect(scanColorLiterals([{ file: 'util.ts', text: "return '#123'" }])).toEqual(['util.ts: #123'])
  })

  // 判据覆盖函数形态：`rgba(...)`/`color-mix(...)` 写进视图同样算内联
  it('负断言：函数形态同样抓——视图里写死 rgba() 即红', () => {
    expect(scanColorLiterals([{ file: 'views/Fake.tsx', text: 'style={{ background: "rgba(0,0,0,.45)" }}' }])).toEqual([
      'views/Fake.tsx: rgba(',
    ])
  })

  it('负断言：基于 token 的 color-mix() 派生写在视图里也抓（派生色只准住 token 层）', () => {
    expect(
      scanColorLiterals([
        { file: 'views/Fake.tsx', text: 'background: color-mix(in srgb, var(--novel-brand) 8%, transparent);' },
      ]),
    ).toEqual(['views/Fake.tsx: color-mix('])
  })

  it('注释里的颜色提法不抓（口径是「代码里不准内联」）——util.ts 的 `// … rgb()` 说明就是这一条', () => {
    expect(
      scanColorLiterals([
        { file: 'views/Fake.tsx', text: '// 非 hex（color input 也可能给 rgb()）：退回原行为\nconst a = 1' },
      ]),
    ).toEqual([])
  })

  it('品牌派生色 token 在场（--novel-brand-soft/tint/line/strong 四件套）', () => {
    for (const t of ['--novel-brand-soft', '--novel-brand-tint', '--novel-brand-line', '--novel-brand-strong']) {
      expect(NOVEL_CSS).toContain(t)
    }
  })
})
