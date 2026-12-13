// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { resetPanelShelf } from '../../packages/client/src/shelf/panel-shelf.js'
import { CTRL_Z, ReaderView } from '../../packages/client/src/reader/views/ReaderView.js'
import { ShelfView } from '../../packages/client/src/shelf/views/ShelfView.js'
import { SearchView } from '../../packages/client/src/search/views/SearchView.js'
import { routeStore } from '../../packages/client/src/app/store.js'
import { planarNavigation, ROUTES } from '@dsh-novel/shared/wire.js'
import { makeCoreDeps, makeReaderDeps } from './fake-deps.js'
import { must } from '../support/fixture.js'
import { clientSources } from '../support/source-scan.js'
import { rect, stubLayout } from './scroll-stub.js'

beforeEach(resetPanelShelf)

/**
 * UI 系统守卫：呈现层的不变量（token 自足 / 标度 / 焦点与键盘可达 / 布局单位）。
 *
 * 病根形态：`.novel-searchbox` 一类声明引用了 token 层没有的名字（token 层只定义
 * `--novel-layer-1/2/3`）。
 * CSS 自定义属性「引用未定义」不是忽略这一行，而是让整个
 * `background` 简写落到 unset——底色静默变透明，界面裸奔却无一处报错。
 * `theme-tokens.test.ts` 的词表守卫只扫宿主名（`--dsw-*`），
 * **不扫本插件自己的 `--novel-*` 层**——那一层写错时测试全绿、界面静默裸奔，本文件的第一条
 * 扫的就是这一层。
 */

/** 本文件的源码扫描与 `theme-tokens` / `host-dom-guard` 同一份实现（`tests/support/source-scan.ts`）；
 *  视图按文件名在整棵客户端源码里定位——目录重排后视图散在各特性目录，路径不再是稳定键。
 *  同名文件必须恰好命中一条、且只能落在 `views/` 或 `ui/` 下：命中多条时静默取第一条会扫错
 *  那一份文本，守卫对着别人的代码发绿。 */
const VIEW_OR_UI = /(^|\/)(views|ui)\//

const viewSource = (name: string): string => {
  const hits = clientSources().filter((source) => source.file.split('/').pop() === name && VIEW_OR_UI.test(source.file))
  if (hits.length !== 1)
    throw new Error(`客户端源码里按文件名 ${name} 命中 ${hits.length} 条（须恰好一条，且位于 views/ 或 ui/ 下）`)
  return must(hits[0], `按文件名 ${name} 命中的客户端源码`).text
}

/** 取出某条规则声明块内的文本：`/\.-?类名\s*\{([^}]*)\}/`（同名多条规则时取第一条） */
function ruleBody(selector: string): string {
  return ruleBodies(selector)[0] ?? ''
}

/** 同一选择器的**全部**规则体（宽档 + 容器查询里的窄档各算一条）。
 *  逐条规则取体，**逗号选择器组里的每一条都算命中**——同一份几何给两块浮层共用是惯用写法，
 *  守卫不该逼着把它抄成两条（抄两份才会漂移，且本仓的纪律是「唯一实现」）。
 *  先剥注释再切：样式注释里写着 `style={{background}}` 这类带花括号的字面量，不剥就把规则切断。 */
function ruleBodies(selector: string): string[] {
  const wanted = selector.trim()
  const re = /([^{}]+)\{([^{}]*)\}/g
  const css = strip(NOVEL_CSS)
  const out: string[] = []
  for (let m = re.exec(css); m !== null; m = re.exec(css)) {
    const selectorGroup = must(m[1], '正则捕获组 1（选择器组）')
    if (selectorGroup.split(',').some((s) => s.trim() === wanted)) out.push(must(m[2], '正则捕获组 2（规则体）'))
  }
  return out
}

/** 剥掉注释再扫：守卫管的是**声明**，不是文档。本文件与 styles/ 各块的注释里
 *  会出现「不存在的假 token 名」（那正是文档的价值所在），照扫即误报。 */
function strip(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** vitest 未开 globals ⇒ RTL 的自动 cleanup 不注册（同目录别的文件都显式挂了这一行）。
 *  漏掉这一行，上一个用例的 DOM 就留在 body 里，`screen.*` 会命中别人的元素：
 *  「命中行是可聚焦按钮」那条会读到**书架卡片**（断言不成立却照样绿）。 */
afterEach(cleanup)

describe('token 层自足守卫（引用未定义的本层 token 即红）', () => {
  it('NOVEL_CSS 与视图里每个 var(--novel-*) 都在 token 层有定义', () => {
    const defined = new Set<string>()
    for (const m of NOVEL_CSS.matchAll(/(--novel-[\w-]+)\s*:/g))
      defined.add(must(m[1], '正则捕获组 1（--novel-* 定义名）'))
    const bad: string[] = []
    for (const m of strip(NOVEL_CSS).matchAll(/var\(\s*(--novel-[\w-]+)/g)) {
      const token = must(m[1], '正则捕获组 1（--novel-* 引用名）')
      if (!defined.has(token)) bad.push(`styles/（NOVEL_CSS 拼装层）: ${token}`)
    }
    for (const { file, text } of clientSources()) {
      // 样式层（拼装点 + styles/ 各块）正是上面那个串的来源，逐块再扫是同一批文本的第二遍；
      // 拼装点自身没有 CSS（只剩 import 与 `NOVEL_CSS` 的连接）。
      if (file === 'styles.tsx' || file.startsWith('styles/')) continue
      for (const m of strip(text).matchAll(/var\(\s*(--novel-[\w-]+)/g)) {
        const token = must(m[1], '正则捕获组 1（--novel-* 引用名）')
        if (!defined.has(token)) bad.push(`${file}: ${token}`)
      }
    }
    expect(bad, `引用了本层不存在的 token（background 等简写会整条落 unset，即静默无底）：\n${bad.join('\n')}`).toEqual(
      [],
    )
  })

  it('条底直接由行内纸色派生：不收进自定义属性（纸色变了条底要跟着变）', () => {
    for (const sel of ['.novel-rdr-bar', '.novel-tts-bar']) {
      expect(ruleBody(sel), `${sel} 的条底要直写 color-mix`).toMatch(
        /background:\s*color-mix\(in srgb,\s*var\(--novel-paper-ink\)\s*6%,\s*var\(--novel-paper\)\)/,
      )
    }
    expect(NOVEL_CSS, '条底派生不得经过自定义属性缓存').not.toMatch(/--novel-bar-(bg|line)\s*:/)
  })

  it('听书选中态跟纸色：读跟读字色，强制深色才让回宿主 brand', () => {
    expect(ruleBody('.novel-rdr-ctl.novel-tts-on'), '听书 pill 的选中态要读随纸现算的跟读字色').toMatch(
      /color:\s*var\(--novel-live-ink\)/,
    )
    for (const sel of [
      '.novel-rdr-bar.novel-dark .novel-rdr-ctl.novel-tts-on',
      '.novel-tts-bar.novel-dark .novel-rdr-ctl.novel-tts-on',
    ]) {
      expect(ruleBody(sel), `${sel} 在强制深色时回退宿主 brand`).toMatch(/color:\s*var\(--novel-brand\)/)
    }
  })

  it('设置卡高度：承载面上的卡 60vh；迷你浮窗的居中卡放宽到 80vh', () => {
    expect(ruleBody('.novel-tts-panel')).toMatch(/max-height:\s*60vh/)
    expect(ruleBody('.novel-tts-mini-card-layer > .novel-tts-panel')).toMatch(
      /max-height:\s*min\(80vh,\s*calc\(100vh - 32px\)\)/,
    )
  })

  it('负断言：守卫自身别空转——假 token 引用必须被抓出来', () => {
    const defined = new Set<string>()
    for (const m of NOVEL_CSS.matchAll(/(--novel-[\w-]+)\s*:/g))
      defined.add(must(m[1], '正则捕获组 1（--novel-* 定义名）'))
    expect(defined.has('--novel-layer')).toBe(false) // 本层没有裸 --novel-layer
    expect(defined.has('--novel-layer-2')).toBe(true)
    expect(NOVEL_CSS).toMatch(/\.novel-searchbox\s*\{[^}]*background:\s*var\(--novel-layer-[12]\)/)
  })
})

describe('z 序单表（控制器层 CTRL_Z 与样式层浮层只从这一张表出数）', () => {
  const z = (name: string): number => {
    const m = NOVEL_CSS.match(new RegExp(`--novel-z-${name}\\s*:\\s*(\\d+)`))
    return m === null ? NaN : Number(m[1])
  }

  it('样式层定义 status/modal 两级且是整数', () => {
    expect(Number.isInteger(z('status'))).toBe(true)
    expect(Number.isInteger(z('modal'))).toBe(true)
  })

  it('全序：状态条 < 控制器遮罩 < 面板 < 工具栏 < 模态', () => {
    expect(z('status')).toBeLessThan(CTRL_Z.mask)
    expect(CTRL_Z.mask).toBeLessThan(CTRL_Z.panel)
    expect(CTRL_Z.panel).toBeLessThan(CTRL_Z.toolbar)
    expect(z('toolbar')).toBe(CTRL_Z.toolbar)
    expect(z('panel')).toBe(CTRL_Z.panel)
    expect(z('mask')).toBe(CTRL_Z.mask)
    expect(z('modal')).toBeGreaterThan(CTRL_Z.toolbar)
  })

  it('视图不得写裸 z-index 数字（z 只从 CTRL_Z 或 --novel-z-* 出）', () => {
    const bad: string[] = []
    for (const { file, text } of clientSources()) {
      if (file === 'styles.tsx' || file.startsWith('styles/')) continue // z 值的唯一住址就是样式层（拼装点 + styles/ 各块）
      const code = strip(text)
      for (const m of code.matchAll(/zIndex:\s*(\d+)/g)) bad.push(`${file}: zIndex:${m[1]}`)
      for (const m of code.matchAll(/z-index:\s*(\d+)/g)) bad.push(`${file}: z-index:${m[1]}`)
    }
    expect(bad, `视图里出现裸 z 值（绕过标度表）：\n${bad.join('\n')}`).toEqual([])
  })
})

describe('布局单位与视口约束（阅读器不能被正文高度绑架）', () => {
  it('正文栏宽与字号解耦：值槽 --novel-measure 以固定 px 计，不随字号伸缩', () => {
    const body = ruleBody('.novel-rdr-body')
    expect(body, '.novel-rdr-body 的 max-width 必须走 --novel-measure').toMatch(/max-width:\s*var\(--novel-measure\)/)
    expect(NOVEL_CSS, '值槽要有 px 缺省（与字号解耦），且必须在词表里在册').toMatch(/--novel-measure:\s*\d+px/)
    expect(strip(NOVEL_CSS), '栏宽只走值槽，不钉死成固定列').not.toContain('calc(50%')
  })

  it('纸张色涂在阅读区，不涂在正文列上（full-bleed：窄带飘在宿主底色里 = 纸没铺开）', () => {
    expect(ruleBody('.novel-rdr-body')).not.toMatch(/(^|;)\s*background:/)
    expect(ruleBody('.novel-rdr')).toMatch(/min-height:\s*100vh/) // 正文短于一屏时也不许下面漏底
  })

  it('内容列上限按场景分：画廊 fill、文字列表留可读行长', () => {
    const shelf = ruleBody('[data-novel-view="shelf"] .novel-wrap')
    const search = ruleBody('[data-novel-view="search"] .novel-wrap')
    const px = (s: string): number => Number(/--novel-wrap-max:\s*(\d+)px/.exec(s)?.[1] ?? 0)
    expect(px(shelf), '书架是缩略图画廊，900px 会把宽屏两侧各留两百多 px 空').toBeGreaterThanOrEqual(1600)
    expect(px(search), '搜索命中行是文字列表，铺满会成 100+ 字的扫读带').toBeGreaterThanOrEqual(1100)
    expect(px(search)).toBeLessThan(px(shelf))
  })

  it('目录抽屉锚视口不锚正文，且不切走正文宽度', () => {
    const slot = ruleBody('.novel-drawer-slot')
    const drawer = ruleBody('.novel-drawer')
    expect(slot, '跟随视口靠槽的 sticky（工具栏已证明本环境 sticky 可用）').toMatch(/position:\s*sticky/)
    expect(slot, '槽宽 0：有宽度的兄弟会从正文列里切走一整栏').toMatch(/width:\s*0/)
    expect(slot).toMatch(/align-self:\s*flex-start/)
    expect(drawer).toMatch(/position:\s*absolute/)
    expect(drawer, '无 100vh 上限时抽屉高度由正文高决定，锚到正文开头').toMatch(/max-height:\s*calc\(\s*100vh/)
  })

  it('注释面板与目录抽屉共用同一份槽几何（各抄一份 sticky 规则必漂移）', () => {
    // 根子是两块同族浮层走两套不同的锚定（抽屉锚视口、面板锚内容盒）：本体各自的规则
    // 只管自己的尺寸，**槽**必须共用同一条。
    expect(ruleBody('.novel-notes-slot')).not.toBe('')
    expect(ruleBody('.novel-notes-slot')).toBe(ruleBody('.novel-drawer-slot'))
  })

  it('抽屉条目拒绝 flex 收缩（可滚动 flex 列里，滚动发生前条目会先被压扁）', () => {
    // 机理：视口上限一生效，flex 列先压缩条目再让出滚动条——条目要先免收缩，否则文字互相咬住
    expect(ruleBody('.novel-drawer-item')).toMatch(/flex:\s*none/)
  })

  it('窄列不溢出：书架头可折行，搜索框独行且弹性宽', () => {
    expect(ruleBody('.novel-shelf-head')).toMatch(/flex-wrap:\s*wrap/)
    expect(ruleBody('.novel-shelf-title')).toMatch(/white-space:\s*nowrap/) // 窄列下标题会被压成一个字一行
    expect(ruleBody('.novel-search-bar')).toMatch(/flex-wrap:\s*wrap/)
    // 搜索框单独一行（IA：聚合搜索是找新书入口，不与书架筛选同簇）——独占行靠 flex-basis 100%；
    // 与标题同行的写法会让框按 min-content 解析主尺寸，簇内折行
    expect(ruleBody('.novel-shelf-search')).toMatch(/flex:\s*1 1 100%/)
    expect(ruleBody('.novel-shelf-filter'), '筛选簇独立成行').toMatch(/flex:\s*1 1 100%/)
    const box = ruleBody('.novel-shelf-search form')
    expect(box, '搜索框要有基准宽且可收缩（宿主会话列可拖窄）').toMatch(/flex:\s*0 1 \d+px/)
    expect(box).not.toMatch(/(^|;)\s*width:\s*\d+px/)
  })

  it('横向溢出守卫：box-sizing reset 圈住插件两棵树（content-box 下 .novel-wrap 外廓恒超容器 → 窄列底部横滚条）', () => {
    expect(NOVEL_CSS, '缺 .novel-root 侧 border-box reset——窄列横向滚动条会复发').toMatch(
      /\.novel-root[^{]*\{[^}]*box-sizing:\s*border-box/,
    )
    expect(strip(NOVEL_CSS), '缺 [data-novel-scope] 侧 reset（书源管理区块同树，设壳自足性口径）').toMatch(
      /\[data-novel-scope\][^{]*\{[^}]*box-sizing:\s*border-box/,
    )
  })

  it('源列表尾三轨（操作/AI/启停）定宽：表头是文字、表体是控件，auto 轨会让两者右缘错位', () => {
    // 每个 .novel-tr 是独立 grid、auto 轨各按各的内容算宽——行内动作收进「⋯」后行与行之间
    // 内容恒定，只保住「行间」不漂移；表头文字（中英表头取较宽者）与行内控件宽度天然不同，
    // 表头对齐只能靠内容无关的定宽轨。宽档与窄档同判据，真排版读数见 tests/browser 的源列表几何门。
    const bodies = ruleBodies('.novel-tr.src')
    expect(bodies, '.novel-tr.src 该有宽档 + 窄档两条规则体').toHaveLength(2)
    for (const body of bodies) {
      expect(body, `尾三轨必须定宽（px）：${body}`).toMatch(/grid-template-columns:[^;]*\d+px\s+\d+px\s+\d+px/)
      expect(body, `尾三轨不许回到 auto：${body}`).not.toMatch(/auto/)
    }
  })

  it('状态带：容器查询退化在位（窄列掉 .slim 留「共 N · 已启用 M」），但整条带子不许被隐藏', () => {
    // 状态带是读数的唯一住址（待办卡可忽略，读数不能跟着提示一起消失）——
    // 窄列只能牺牲 .slim 那几项，把它们全隐了等于把整块台账抹掉。
    expect(
      ruleBody('.novel-list-head'),
      '列表头必须是容器查询锚（量自身宽度，会话列可拖——与 .novel-table 收地址列同一理由）',
    ).toMatch(/container-type:\s*inline-size/)
    const degrade = strip(NOVEL_CSS).match(/@container[^{]*\{\s*\.novel-src-stats \.slim\s*\{([^}]*)\}/)
    expect(degrade, '缺窄列退化规则（.novel-src-stats .slim）').not.toBeNull()
    expect(must(degrade, '窄列退化规则')[1], '退化=隐藏 .slim 那几项').toMatch(/display:\s*none/)
    expect(ruleBody('.novel-src-stats'), '状态带本体不能被整体隐藏/绝对定位（读数必须常驻列表头）').not.toMatch(
      /display:\s*none|position:\s*absolute/,
    )
  })

  it('书源管理：待办箱 = auto-fit 任务卡网格（长条在宽列下是悬浮碎片）；⋯菜单是浮层；导入弹层宽档', () => {
    const grid = ruleBody('.novel-inbox-grid')
    expect(grid, '待办必须是 auto-fit 卡片网格——横跨整列的长条在宽内容列下中间空、动作钮孤悬列尾').toMatch(
      /grid-template-columns:\s*repeat\(auto-fit/,
    )
    expect(ruleBody('.novel-todo-card'), '任务卡自包含（读数 + 名单 + 处置动作）').toMatch(/display:\s*flex/)
    expect(ruleBody('.novel-menu'), '行内「⋯」菜单是浮层（锚点 .novel-actions position:relative）').toMatch(
      /position:\s*absolute/,
    )
    expect(
      ruleBody('.novel-menu.up'),
      '向下放不下时朝上开：`.up` 必须锚底（top 让位）——长列表滚到滚动口底那档',
    ).toMatch(/bottom:\s*calc\(100% - 6px\)/)
    expect(ruleBody('.novel-modal.wide'), '导入弹层用宽档（删除确认保持 400px 紧凑档）').toMatch(/width:\s*min\(680px/)
    expect(ruleBody('.novel-modal.form'), '引擎编辑用 520px 表单档：比确认框宽、比宽档窄').toMatch(
      /width:\s*min\(520px/,
    )
  })

  it('源列表表格不许自己裁：圆角落首/末行，不靠 .novel-table 的 overflow:hidden', () => {
    // 表格不许自裁：⋯ 菜单的包含块 .novel-actions 在表内，表格一 overflow:hidden 收圆角
    // 就把它锁进表格盒，超表底的部分点不到。圆角改由首/末行自持；残余风险是长列表滚到底
    // 仍被 .novel-main 裁。
    expect(ruleBody('.novel-table'), '表格一裁，行内浮层就出不去（菜单/将来的下拉同族）').not.toMatch(
      /overflow:\s*hidden/,
    )
    expect(ruleBody('.novel-table'), '圆角仍在——裁剪换成首/末行自持，不等于放弃圆角').toMatch(/border-radius:/)
    for (const [sel, corner] of [
      ['.novel-table > .novel-tr:first-child', 'top'],
      ['.novel-table > .novel-tr:last-child', 'bottom'],
    ] as const) {
      expect(ruleBody(sel), `缺 ${corner} 行圆角（${sel}）——少了它表头/末行底色会溢出表格圆角`).toMatch(
        new RegExp(`border-${corner}`),
      )
    }
  })

  it('书架筛选簇不贴右；顶部 tab 导航在场且有激活态（IA：书架|书城|书源管理|设置 并列）', () => {
    // 排序灰字若 margin-left:auto，在宽内容列里会被钉到最右端，成悬浮碎片；
    // 书城是分类浏览页本身，不设占位 chip——占位不如真导航。
    expect(ruleBody('.novel-shelf-sort'), '排序灰字跟簇尾，不许贴列右端').not.toMatch(/margin-left:\s*auto/)
    expect(ruleBody('.novel-shelf-filter'), '筛选簇整簇左聚簇').not.toMatch(/margin-left:\s*auto/)
    const tabs = ruleBody('.novel-tabs')
    expect(tabs, 'tab 导航是 IA 骨架（书架/书城/书源管理/设置 并列，选择即切换下方内容）').toMatch(/display:\s*flex/)
    expect(ruleBody('.novel-tabs button.on'), '激活 tab 要有可见态（brand 弱底 + 强调字）').not.toBe('')
  })
})

describe('焦点与指针无关可达（键盘/触屏与指针同等可达）', () => {
  it('交互件各有 :focus-visible 规则', () => {
    const focusRules = [...NOVEL_CSS.matchAll(/[^{}]*:focus-visible[^{]*\{[^}]*\}/g)].map((m) => m[0]).join('\n')
    for (const sel of [
      '.novel-card',
      '.novel-chip',
      '.novel-drawer-item',
      '.novel-input',
      '.novel-rdr-ctl',
      '.novel-seg button',
      '.novel-tabs button',
      '.novel-menu button',
      '.novel-switch',
      '.novel-ai-input',
      '.novel-tts-ictl',
      '.novel-tts-chip',
      '.novel-tts-ringplay',
    ]) {
      expect(focusRules, `缺 ${sel} 的焦点环`).toContain(sel)
    }
  })

  it('触屏兜底：无 hover 能力时删除 ✕ 常驻可见', () => {
    const m = NOVEL_CSS.match(/@media\s*\(hover:\s*none\)\s*\{([\s\S]*?)\}\s*\n/)
    expect(m, '缺 @media (hover: none) 分支').not.toBeNull()
    expect(must(m, '@media (hover: none) 分支')[1]).toMatch(/\.novel-card-x[^{]*\{[^}]*opacity:\s*1/)
  })

  it('动效可关：prefers-reduced-motion 下取消位移与 shimmer', () => {
    expect(NOVEL_CSS).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  })
})

describe('进度动画不吃布局', () => {
  it('进度段用 transform: scaleX 而非 width（书架几十张卡同时在途时不触发布局）', () => {
    const bar = ruleBody('.novel-progress > i')
    expect(bar).toMatch(/transform:\s*scaleX/)
    expect(bar).toMatch(/transform-origin:\s*left/)
    expect(bar).not.toMatch(/(^|;)\s*width:\s*0/)
    const bits = viewSource('bits.tsx')
    expect(bits, 'bits 里不该再写行内 width').not.toMatch(/width:\s*`\$\{/)
  })
})

describe('呈现层的单点（两处抄同一串东西必漂移）', () => {
  it('源列表列宽住在样式层，视图不携带列字面量', () => {
    expect(ruleBody('.novel-tr.src')).toMatch(/grid-template-columns:/)
    const src = viewSource('SettingsSourceList.tsx')
    expect(src, 'gridTemplateColumns 字面量该收进样式类').not.toContain('minmax(130px')
  })

  it('告警清单的标记只住 bits.tsx（两处各抄一份 JSX 必漂移）', () => {
    // CSS（.novel-warn-list / -code）归样式层，**标记**只住 bits.tsx——
    // 阅读器的导入说明面板与书架的导入回执各写一遍一条告警长什么样。
    for (const view of ['ReaderView.tsx', 'ShelfView.tsx']) {
      expect(viewSource(view), `${view} 里又出现一份告警清单的 JSX——改一条口径必漏另一处`).not.toContain(
        'novel-warn-list',
      )
    }
    expect(viewSource('bits.tsx')).toContain('novel-warn-list')
  })

  /** 浮窗展开态的「贴边形态」由贴边读数发落，不由呈现方向发落（ADR-0073 放开自由落位后的分工，现归 `ADR-0100`）：
   *  `.novel-tts-mini-panel` 的缺省必须是完整的一块（四条边都有描边），收边框只许发生在
   *  `[data-flush='left'|'right']` 之下。规则一旦挂回 `[data-side=…]`，块悬在屏内时就会在一条
   *  悬空的边上留敞口——几何门量的是缺省贴右落位，量不到这一眼可见的破口。 */
  it('浮窗贴边形态挂在 data-flush 上，展开态缺省是完整的一块', () => {
    const panel = ruleBody('.novel-tts-mini-panel')
    expect(panel, '缺省就得有完整描边（贴边形态另由 data-flush 收）').toMatch(/border:\s*1px solid/)
    expect(panel.replace(/\s/g, ''), '缺省态不许预先收掉某一条边').not.toMatch(/border-(left|right):0/)
    for (const side of ['left', 'right'] as const) {
      const docked = ruleBody(`.novel-tts-mini-dock[data-flush="${side}"] .novel-tts-mini-panel`)
      expect(docked, `贴${side}缘该收掉靠屏幕那一条边框`).toMatch(new RegExp(`border-${side}:\\s*0`))
    }
    expect(strip(NOVEL_CSS), 'data-side 只是呈现方向读数，不再参与定位 / 弹层开向').not.toMatch(
      /\.novel-tts-mini-dock\[data-side=["'][a-z]+["']\]\s+\.novel-tts-mini-panel/,
    )
  })
})

describe('目录抽屉：当前章可见 + 打开即定位到当前章', () => {
  const toc = Array.from({ length: 5 }, (_, i) => ({ name: `第 ${i + 1} 章`, url: `u${i}` }))

  it('抽屉里恰有一条 aria-current（样式与语义同一个源）', async () => {
    routeStore.set({ route: { name: 'reader', sourceId: 's1', bookKey: 'k1', title: 'T' } as never })
    const deps = makeReaderDeps({
      apiGet: vi.fn(async (p: string) => {
        if (p.includes('navigation')) return { chapters: toc, items: planarNavigation(toc) }
        if (p.includes('chapter')) return { kind: 'text', text: '正文段落' }
        return []
      }),
    })
    const { container } = render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: 'T', deps }))
    fireEvent.click(screen.getByRole('button', { name: '目录' }))
    const cur = await waitFor(() => {
      const el = container.querySelector('.novel-drawer-item[aria-current="true"]')
      expect(el).not.toBeNull()
      return el as Element
    })
    expect(container.querySelectorAll('.novel-drawer-item[aria-current="true"]')).toHaveLength(1)
    expect(cur.closest('.novel-drawer')).not.toBeNull()
  })

  it('开抽屉只滚抽屉自己：按当前项几何定位，绝不借 scrollIntoView 滚到祖先', async () => {
    // 几何由本用例给出（jsdom 无排版）：抽屉容器视口 0..400、当前项中心 910 → 该滚 710。
    // 「开抽屉不得改写主阅读位置并落盘」的端到端判据在 tests/browser/epub-reader.test.ts；
    // 这里钉的是组件用的是哪一个 API——scrollIntoView 一旦被叫，可滚祖先就跑不掉。
    const stub = stubLayout((el) =>
      el.classList.contains('novel-drawer')
        ? rect(0, 400)
        : el.matches('.novel-drawer-item[aria-current="true"]')
          ? rect(900, 20)
          : null,
    )
    try {
      routeStore.set({ route: { name: 'reader', sourceId: 's1', bookKey: 'k1', title: 'T' } as never })
      const deps = makeReaderDeps({
        apiGet: vi.fn(async (p: string) => {
          if (p.includes('navigation')) return { chapters: toc, items: planarNavigation(toc) }
          if (p.includes('chapter')) return { kind: 'text', text: '正文段落' }
          return []
        }),
      })
      const { container } = render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: 'T', deps }))
      fireEvent.click(screen.getByRole('button', { name: '目录' }))
      await waitFor(() => expect(container.querySelector('.novel-drawer-item[aria-current="true"]')).not.toBeNull())
      await waitFor(() => expect(stub.scrolls.map((w) => [w.el.className, w.to])).toEqual([['novel-drawer', 710]]))
      expect(stub.into).toEqual([])
    } finally {
      stub.restore()
    }
  })
})

describe('键盘可达的承载元素（主操作不许只绑鼠标）', () => {
  afterEach(() => {
    routeStore.set({ route: { name: 'shelf' } as never })
  })

  const book = {
    bookKey: 'k1',
    sourceId: 's1',
    title: '斗罗',
    addedAt: 1,
    totalChapters: 100,
    progress: { chapterIndex: 3, offsetRatio: 0.5, updatedAt: 1 },
  }

  it('书架卡片是可聚焦按钮，删除钮是它的兄弟（不是按钮里的按钮）', async () => {
    routeStore.set({ route: { name: 'shelf' } as never })
    const deps = makeCoreDeps({ apiGet: vi.fn(async () => [book]) })
    const { container } = render(createElement(ShelfView, { deps }))
    await waitFor(() => expect(screen.getByText('斗罗')).toBeTruthy())
    // 卡片钮的无障碍名是显式 aria-label「阅读 X」：不写的话名字 = 格内文字拼接
    // （「斗斗罗721/1162 章 · 62%」——首字色块那个字也在内），读屏念一遍等于自找噪声
    expect(screen.getByRole('button', { name: '阅读 斗罗' })).toBeTruthy()
    expect(
      container.querySelectorAll('button [role="button"], button button'),
      '嵌套可交互元素：读屏念成「按钮 内含 按钮」',
    ).toHaveLength(0)
    expect(container.querySelectorAll('[role="button"]'), 'div[role=button] 只绑 onClick = 键盘不可达').toHaveLength(0)
  })

  it('命中行是可聚焦按钮，「＋ 加书架」是兄弟而非后代', async () => {
    const group = {
      sourceId: 's1',
      sourceName: 'S',
      status: 'verified',
      hits: [
        {
          title: '斗罗',
          author: null,
          url: 'https://s.com/b/1',
          coverUrl: null,
          intro: null,
          lastChapterName: null,
          kind: null,
          wordCount: null,
        },
        // 带一条 suspect：按源轴会出现疑似折叠，「这一标记只属于按书那一行」的整页计数钉才有
        // 对象可数（变异：按书那一档之外再贴一处 data-novel-book ⇒ 两轴共享同一份呈现口径，计数在此红）
        {
          title: '与关键词无关的书',
          author: null,
          url: 'https://s.com/b/2',
          coverUrl: null,
          intro: null,
          lastChapterName: null,
          kind: null,
          wordCount: null,
        },
      ],
    }
    let reads = 0
    const deps = makeCoreDeps({
      apiGet: vi.fn(async (path: string) =>
        path === ROUTES.shelf.path
          ? [] // 落架基线那一问不归本用例
          : {
              job:
                ++reads === 1
                  ? null
                  : {
                      id: 'j1',
                      keyword: '斗罗',
                      phase: 'done',
                      total: 1,
                      done: 1,
                      added: [group],
                      next: 1,
                      startedAt: 0,
                    },
            },
      ),
      apiSend: vi.fn(async () => ({ jobId: 'j1' })),
    })
    routeStore.set({ route: { name: 'search', keyword: '斗罗' } as never }) // 带关键词挂载即提交一轮后台任务
    const { container } = render(createElement(SearchView, { deps }))
    await waitFor(() => expect(screen.getByText(/1 家源/)).toBeTruthy())
    expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.searchJob, { keyword: '斗罗' })
    // 命中行的钉子打在**按源那一档**里：默认那档是按书视图，书名在两轴各现一次（jsdom 里
    // 收起的 details 照样查得到），不按容器取就会拿到两本
    const perSource = container.querySelector<HTMLElement>('[data-novel-per-source]')
    expect(perSource, '按源那一档没渲染').not.toBeNull()
    const perSourceEl = must(perSource, '按源那一档')
    // 这一档默认收着（收起/展开由 `wiring-search` 的 DOM 事实钉住），读它里面的东西先展开：
    // 不展开就取用，证的是 jsdom 能打进收起 details 这个巧合，不是界面
    fireEvent.click(must(perSourceEl.querySelector('summary'), '按源那一档的 summary'))
    const hit = within(perSourceEl).getByText('斗罗').closest('button')
    expect(hit, '命中行标题该落在真 <button> 里').not.toBeNull()
    expect(must(hit, '命中行按钮').querySelectorAll('button'), '按钮里不套按钮').toHaveLength(0)
    // 默认那一档（按书）自己也有两处新形状：展开区里的逐源行、带动作钮的行头。钉子必须两轴都打——
    // 只钉按源就等于让新的默认视图绕过这条守卫（行壳冒充按钮正是这条守卫要拦的形态）。
    const books = container.querySelector<HTMLElement>('[data-novel-books]')
    expect(books, '按书那一档没渲染').not.toBeNull()
    const booksEl = must(books, '按书那一档')
    // 一行一本的标记打在行上，且只属于这一档：按源轴与页尾折叠借了它，就会共享同一份呈现口径。
    // 按**计数**钉（只钉「存在」抓不住漏贴或连贴）。
    expect(booksEl.querySelectorAll('[data-novel-book]'), '按书那一档的标记恰一条：一本一行').toHaveLength(1)
    expect(container.querySelectorAll('[data-novel-book]').length, '这一标记只属于按书那一行：按源轴与书城不许借').toBe(
      1,
    )
    // 不借 <details> 的形状：借回来就得把整本逐源行渲染进 DOM 再藏起来，还要背上右端动作钮
    // 从展开区里挤掉的那一条宽度（形状取舍的理由住在 BookRow 的注释头上）
    expect(booksEl.querySelectorAll('details, summary'), '按书那一行不借折叠形').toHaveLength(0)
    // 收起时展开区不在 DOM 里：先点行头主钮，断言证的才是「展开后」这三个字
    const main = must(booksEl.querySelector('.novel-book-main'), '书行行头主钮')
    expect(main, '书行没有行头主钮').not.toBeNull()
    fireEvent.click(main)
    const expandedHit = within(booksEl)
      .getAllByText('斗罗')
      .find((el) => el.classList.contains('novel-hit-title'))
    expect(expandedHit, '书行展开后的逐源行未渲染').toBeTruthy()
    const bookMain = must(expandedHit, '展开后的命中行标题').closest('button')
    expect(bookMain, '展开后的命中行标题同样要落在真 <button> 里').not.toBeNull()
    expect(
      must(bookMain, '展开后的命中行按钮').querySelectorAll('button'),
      '按钮里不套按钮（按书那一档）',
    ).toHaveLength(0)
    // 行头主钮与「都加架」是兄弟：主钮只做展开（aria-expanded 已翻面），动作钮不在它肚子里。
    // 「书行整行不是按钮」禁的是整行——行头**就是**一颗按钮，但它不替用户选一家读。
    expect(main.getAttribute('aria-expanded'), '点过之后展开').toBe('true')
    const row = must(booksEl.querySelector('[data-novel-book]'), '按书那一行的标记')
    expect(
      must(row, '按书那一行').querySelectorAll(':scope > button'),
      '行头主钮与「都加架」两颗平级兄弟',
    ).toHaveLength(2)
    expect(
      container.querySelectorAll('button [role="button"], button button'),
      '书行的展开区与动作钮都不许嵌进按钮里',
    ).toHaveLength(0)
    expect(container.querySelectorAll('[role="button"]')).toHaveLength(0)
  })
})

describe('借折叠的形状，不借折叠的红与灰（按源那一档与书城的疑似折叠）', () => {
  it('页尾那条轴自带正字规则，且 .novel-fail 的灰没被就地改掉', () => {
    const axis = ruleBody('[data-novel-per-source].novel-fail')
    expect(
      axis,
      '按源那一档没有自己的字色规则：源名与命中标题跟着折叠类落到三级灰，' +
        '「源好坏各自可见」这条排查轴就只剩猜测——灰在灰上',
    ).toMatch(/color:\s*var\(--novel-text\)/)
    expect(axis, '这一条只管颜色：尺寸已由 .novel-hit-title 与组头 strong 认领').not.toMatch(/font-size/)
    expect(ruleBody('.novel-fail'), '就地改折叠类会连带重画失败源折叠与两处疑似折叠（本任务明令不许）').toMatch(
      /color:\s*var\(--novel-text-3\)/,
    )
  })

  // 书城浮层跨源列的疑似折叠共用 .novel-city-fail 容器——那口容器画的是真失败的红线条红底，
  // 而「判了疑似」不是「源坏了」。同法认领一条标记级回正：只碰线条与底色、只用 token，
  // 真失败那一条的原样红归 .novel-city-fail 本尊（变异：删这一条 ⇒ 非故障仍住在红失败框里）。
  it('书城的疑似折叠自带回正规则：非故障不画进只属于真失败的红里', () => {
    const fold = ruleBody('[data-novel-city-suspect].novel-city-fail')
    expect(fold, '疑似折叠没有自己的线条/底色规则：它不是故障，却被容器的红框红底画成故障').toMatch(
      /border-color:\s*var\(--novel-border-faint\)/,
    )
    expect(fold).toMatch(/background:\s*var\(--novel-layer-2\)/)
    expect(fold, '这一条只回正线条与底色：疑似行的灰是刻意降级，不许连带请回').not.toMatch(/(^|[^-])color:/)
    expect(ruleBody('.novel-city-fail'), '真失败的红不许被连带改掉：危险信号只属于未响应那一条').toMatch(
      /border:\s*1px solid var\(--novel-err-line\)/,
    )
  })
})

describe('原生下拉与强制深色浮层配色（悬停实底 + option 自足 + color-scheme）', () => {
  it('select 悬停不用半透 --novel-hover，且 option 与 .novel-dark 各自带实底与配色声明', () => {
    const hover = ruleBody('.novel-tts-select:hover')
    expect(hover, 'select 悬停不得使用半透 --novel-hover（原生弹层会把半透底合到白底上）').not.toMatch(
      /var\(--novel-hover\)/,
    )
    expect(hover).toMatch(/background-color:\s*var\(--novel-layer-3\)/)
    for (const sel of ['.novel-tts-select option', 'select.novel-input option', '.novel-cfg-select option']) {
      const body = ruleBody(sel)
      expect(body, `${sel} 必须显式给不透明背景色`).toMatch(/background-color:\s*var\(--novel-layer-2\)/)
      expect(body, `${sel} 必须显式给前景色`).toMatch(/color:\s*var\(--novel-text\)/)
    }
    const dark = ruleBody('.novel-dark')
    expect(dark, '.novel-dark 必须声明 color-scheme: dark 让原生下拉跟暗色').toMatch(/color-scheme:\s*dark/)
    expect(dark, '.novel-dark 必须重钉 --novel-layer-3').toMatch(/--novel-layer-3:/)
    expect(dark, '.novel-dark 开关/强调色不得硬写白字色 #f9fafb（白底白钮）').not.toMatch(/--novel-brand:\s*#f9fafb/)
    expect(ruleBody('.novel-rdr-seg-thumb')).toMatch(/background:\s*var\(--novel-float\)/)
    for (const sel of ['.novel-prefs', '.novel-drawer', '.novel-notes', '.novel-modal']) {
      expect(
        ruleBody(sel),
        `${sel} 必须显式重钉 color: var(--novel-text)，避免从阅读器条继承 --novel-paper-ink`,
      ).toMatch(/color:\s*var\(--novel-text\)/)
    }
    const exportPrimary = ruleBody('.novel-export-actions > .novel-btn.primary')
    expect(exportPrimary).toMatch(/background:\s*var\(--novel-accent\)/)
    expect(exportPrimary).toMatch(/color:\s*var\(--novel-on-solid\)/)
    expect(ruleBody('.novel-rdr-switch-input:checked + .novel-rdr-switch-track')).toMatch(
      /background:\s*var\(--novel-accent\)/,
    )
  })
})
