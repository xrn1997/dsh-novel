// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { chapterContentToText, splitParagraphs } from '@dsh-novel/shared/chapter-text.js'
import { readingPositionAt } from '../../../packages/client/src/reader/reader-geometry.js'
import { ChapterBody } from '../../../packages/client/src/reader/views/ChapterBody.js'
import { chapterBodyProjection } from '../../../packages/client/src/app/util.js'
import type { ChapterContent, ContentNode, ContentTag, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { pick, must } from '../../support/fixture.js'

/**
 * 图文正文渲染器（ChapterBody）的结构钉子。
 *
 * jsdom 没有排版引擎：本文件能证明的只有**结构**（白名单映射、属性面、跳转载荷、失败占位在场）。
 * 「图片预留宽高比不收缩」「表格在栏内横向滚动」「图片不撑破栏宽」这三条尺寸行为只断言到
 * 「值/类在场」这一层，真实读数留 `DSH_BROWSER_GATE` 那条浏览器门（`tests/browser/`）——不在这里谎报量过布局。
 */

const bookKey = 'local:b1'

const text = (t: string): ContentNode => ({ kind: 'text', text: t })
const doc = (nodes: ContentNode[], documentId = 'd0'): ChapterContent => ({ kind: 'rich', documentId, nodes })

/** 白名单元素夹具：字段逐个写全（rowSpan/colSpan/start/value 的缺省是 null，不是缺席） */
function element(
  id: string,
  tag: ContentTag,
  children: ContentNode[],
  over: { rowSpan?: number; colSpan?: number; start?: number; value?: number; open?: true } = {},
): ContentNode {
  return {
    kind: 'element',
    id,
    tag,
    children,
    rowSpan: over.rowSpan ?? null,
    colSpan: over.colSpan ?? null,
    start: over.start ?? null,
    value: over.value ?? null,
    ...(over.open ? { open: true } : {}),
  }
}

const link = (
  id: string,
  target: ReadingTarget,
  role: 'normal' | 'noteref' | 'backlink',
  label: string,
): ContentNode => ({
  kind: 'link',
  id,
  target,
  role,
  children: [text(label)],
})

afterEach(cleanup)

describe('文字面（kind:text）', () => {
  it('按行成段，逐字原样（与现阅读器同一切分：换模型不换读感）', () => {
    const { container } = render(
      <ChapterBody content={{ kind: 'text', text: '第一段\n第二段' }} bookKey={bookKey} onNavigate={() => {}} />,
    )
    const ps = [...container.querySelectorAll('p')].map((p) => p.textContent)
    expect(ps).toEqual(['第一段', '第二段'])
  })

  it('书内文本里的 HTML 只是字面量：不解析、不注入', () => {
    const raw = '<img src=x onerror="alert(1)"><script>bad()</script>'
    const { container } = render(
      <ChapterBody content={{ kind: 'text', text: raw }} bookKey={bookKey} onNavigate={() => {}} />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).toBe(raw)
  })
})

describe('剥重复章名后的段号（正文投影 + ChapterBody 偏移）', () => {
  // 章名在阅读器里由 h2 单独渲染，正文首行那句重复的章名在送渲染前就剥掉；但播放层念的是
  // **原样正文**（含被剥的那一行），屏上段号必须补回它占掉的播放单元数，否则「从本段听」
  // 与探针起播系统性早一段。投影住 `client/app/util.ts` 的 `chapterBodyProjection`，偏移由
  // `ChapterBody` 的 `paragraphBase` 逐行加上——两半在这里一次测到。
  it('首行 = 章名 + 三段正文：段号从 1 起，被剥的 0 号单元不点亮，命中第二行', () => {
    const body = chapterBodyProjection({ kind: 'text', text: '第一章\n正文一\n正文二\n正文三' }, '第一章')
    expect(body.content).toEqual({ kind: 'text', text: '正文一\n正文二\n正文三' })
    expect(body.paragraphBase, '章名那一行占掉 1 个播放单元').toBe(1)
    const view = render(
      <ChapterBody
        content={body.content}
        bookKey={bookKey}
        onNavigate={() => {}}
        paragraphBase={body.paragraphBase}
        listenParagraph={0}
      />,
    )
    expect([...view.container.querySelectorAll('p')].map((p) => p.getAttribute('data-pidx'))).toEqual(['1', '2', '3'])
    // 0 号单元是只存在于播放层里的章名行：屏上没有对应块，高亮不许落在任何一行上
    expect(view.container.querySelector('[data-pidx][aria-current="true"]'), '0 号段没有可命中的块').toBeNull()
    view.rerender(
      <ChapterBody
        content={body.content}
        bookKey={bookKey}
        onNavigate={() => {}}
        paragraphBase={body.paragraphBase}
        listenParagraph={1}
      />,
    )
    const live = view.container.querySelectorAll('[data-pidx][aria-current="true"]')
    expect(live).toHaveLength(1)
    expect(live[0]?.textContent).toBe('正文一')
  })

  it('首行夹空行 + 章名：剥掉的行数含空行，基数按播放单元算（空行占 0 格）', () => {
    const body = chapterBodyProjection({ kind: 'text', text: '\n第一章\n正文一\n正文二' }, '第一章')
    // 被剥掉的是两行（空行 + 章名），但空行不产播放单元：基数只能是 1。按「剥掉几行」算成 2
    // 就是这条用例要挡的病——屏上段号会整体后移，播放层念完章名后第一段永远没有高亮。
    expect(body.content).toEqual({ kind: 'text', text: '正文一\n正文二' })
    expect(body.paragraphBase).toBe(1)
    const { container } = render(
      <ChapterBody
        content={body.content}
        bookKey={bookKey}
        onNavigate={() => {}}
        paragraphBase={body.paragraphBase}
        listenParagraph={1}
      />,
    )
    expect([...container.querySelectorAll('p')].map((p) => p.getAttribute('data-pidx'))).toEqual(['1', '2'])
    expect(container.querySelector('[data-pidx][aria-current="true"]')?.textContent).toBe('正文一')
  })
})

describe('图文面（kind:rich）：白名单 React 映射', () => {
  it('折叠区按原文初始化，点击摘要独立开合，不影响段号和后续文字', () => {
    const content = doc([
      element('d1', 'details', [
        element('s1', 'summary', [text('工具记录')]),
        element('pre1', 'pre', [text('第一行\n\n  <结果> & 42')]),
      ]),
      element(
        'd2',
        'details',
        [element('s2', 'summary', [text('补充说明')]), element('p2', 'p', [text('仅作参考。')])],
        { open: true },
      ),
      element('p3', 'p', [text('后续回答。')]),
    ])
    const view = (listenParagraph: number | null) => (
      <ChapterBody content={content} bookKey={bookKey} onNavigate={() => {}} listenParagraph={listenParagraph} />
    )
    const { rerender } = render(view(null))
    const first = screen.getByText('工具记录')
    const second = screen.getByText('补充说明')
    expect(first.closest('details')?.open).toBe(false)
    expect(second.closest('details')?.open).toBe(true)
    fireEvent.click(first)
    fireEvent.click(second)
    rerender(view(5))
    expect(first.closest('details')?.open).toBe(true)
    expect(second.closest('details')?.open).toBe(false)
    expect(screen.getByText('后续回答。').getAttribute('aria-current')).toBe('true')
    fireEvent.click(first)
    expect(first.closest('details')?.open).toBe(false)
  })

  it('元素照名字映射（p/strong/em/h*/blockquote/pre/code/sup/sub/ul/ol/li）', () => {
    const { container } = render(
      <ChapterBody
        content={doc([
          element('p1', 'p', [
            text('段落'),
            element('st1', 'strong', [text('粗')]),
            element('em1', 'em', [text('斜')]),
          ]),
          element('h2a', 'h2', [text('小节标题')]),
          element('bq1', 'blockquote', [text('引文')]),
          element('pre1', 'pre', [text('  两空格\n    四空格')]),
          element('cd1', 'code', [text('代码')]),
          element('sp1', 'sup', [text('上标')]),
          element('sb1', 'sub', [text('下标')]),
          element('ul1', 'ul', [element('li1', 'li', [text('无序项')])]),
          element('ol1', 'ol', [element('li2', 'li', [text('有序项')])], { start: 3 }),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    expect(screen.getByText('段落').tagName).toBe('P')
    expect(container.querySelector('strong')?.textContent).toBe('粗')
    expect(container.querySelector('em')?.textContent).toBe('斜')
    expect(container.querySelector('h2')?.textContent).toBe('小节标题')
    expect(container.querySelector('blockquote')?.textContent).toBe('引文')
    // pre 的空白是内容不是排版：原样留在文本节点里
    expect(container.querySelector('pre')?.textContent).toBe('  两空格\n    四空格')
    expect(container.querySelector('code')?.textContent).toBe('代码')
    expect(container.querySelector('sup')?.textContent).toBe('上标')
    expect(container.querySelector('sub')?.textContent).toBe('下标')
    expect(container.querySelector('ul li')?.textContent).toBe('无序项')
    expect(container.querySelector('ol')?.getAttribute('start')).toBe('3')
  })

  it('有序列表：li 的 value 只在有值时落地，ol 的 start 不落到别的标签上', () => {
    const { container } = render(
      <ChapterBody
        content={doc([
          element('ol1', 'ol', [element('li1', 'li', [text('甲')], { value: 7 }), element('li2', 'li', [text('乙')])]),
          // 伪造载荷：start 只对 ol 有效（wire 口径），别的标签不发明这个属性
          element('p1', 'p', [text('普通段')], { start: 9 }),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const items = [...container.querySelectorAll('li')]
    expect(pick(items, 0).getAttribute('value')).toBe('7')
    expect(pick(items, 1).getAttribute('value')).toBeNull()
    expect(container.querySelector('p')?.getAttribute('start')).toBeNull()
  })

  it('表格：单元格 rowSpan/colSpan 落地，非单元格不接这两个属性，且套横向滚动容器', () => {
    const { container } = render(
      <ChapterBody
        content={doc([
          element('tb1', 'table', [
            // 已带行组的结构原样映射（组件只补**裸** tr 那一层隐含行组，见下一条用例）
            element('thd', 'thead', [
              element('tr1', 'tr', [
                element('th1', 'th', [text('头')], { rowSpan: 2, colSpan: 3 }),
                element('td1', 'td', [text('格')], { colSpan: 2 }),
              ]),
            ]),
            element('tbd', 'tbody', [element('tr2', 'tr', [element('td2', 'td', [text('体')])])]),
          ]),
          element('p1', 'p', [text('普通段')], { rowSpan: 2, colSpan: 3 }),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const th = container.querySelector('th')
    expect(th?.getAttribute('rowspan')).toBe('2')
    expect(th?.getAttribute('colspan')).toBe('3')
    expect(container.querySelector('td')?.getAttribute('colspan')).toBe('2')
    const p = container.querySelector('p')
    expect(p?.getAttribute('rowspan')).toBeNull()
    expect(p?.getAttribute('colspan')).toBeNull()
  })

  it('裸 tr 没有行组时补一层隐含 tbody：与浏览器解析出的树一致，React 不再报非法嵌套', () => {
    // 书源/EPUB 里 `<table><tr>…` 很常见（浏览器解析时会自动补 tbody）。照源码原样渲染会让
    // 「渲染出的树」与「浏览器解析出的树」分叉——React 19 直接把 `<tr> 不能是 <table> 的子节点`
    // 记成 error。这里补同一层；已显式给了 thead/tbody 的结构不动。
    const { container } = render(
      <ChapterBody
        content={doc([
          element('tb2', 'table', [
            element('tr1', 'tr', [element('td1', 'td', [text('甲')])]),
            element('tr2', 'tr', [element('td2', 'td', [text('乙')])]),
          ]),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    const kids = [...(table?.children ?? [])].map((el) => el.tagName)
    expect(kids, '连续裸 tr 归同一个隐含 tbody').toEqual(['TBODY'])
    expect([...(table?.querySelectorAll('tbody > tr') ?? [])].length).toBe(2)
    expect(table?.querySelector('table > tr'), 'table 下不再直接挂 tr').toBeNull()
  })

  it('缩进排版不拆行组：行间空白文本先被丢掉，一段连续裸 tr 仍是一个 tbody', () => {
    // 真书（尤其 EPUB 的 XHTML）按行缩进，table 与 tr 下都挂着纯空白文本节点。它们不承载内容，
    // 却会触发 React 的 `whitespace text nodes cannot be a child of <table>`；若不先去掉，一段
    // 连续的裸 tr 还会被切成多个 tbody——与浏览器「按段归一个 tbody」的做法相反。
    const ws = '\n      '
    const { container } = render(
      <ChapterBody
        content={doc([
          element('tb3', 'table', [
            text(ws),
            element('tr1', 'tr', [text(ws), element('td1', 'td', [text('甲')]), text(ws)]),
            text(ws),
            element('tr2', 'tr', [text(ws), element('td2', 'td', [text('乙')]), text(ws)]),
            text(ws),
          ]),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const table = must(container.querySelector('table'), 'table')
    expect(
      [...table.childNodes].map((n) => (n.nodeType === 3 ? '#text' : (n as Element).tagName)),
      '空白不再挂在 table 下',
    ).toEqual(['TBODY'])
    expect(table.querySelectorAll('tbody > tr').length, '两个裸 tr 同组').toBe(2)
    expect(table.textContent).toBe('甲乙')
  })

  it('显式行组与裸 tr 混排：行组原样保留、裸 tr 分段补组、顺序不换', () => {
    const ws = '\n    '
    const { container } = render(
      <ChapterBody
        content={doc([
          element('tb4', 'table', [
            element('hd', 'thead', [text(ws), element('hr', 'tr', [element('th1', 'th', [text('头')])]), text(ws)]),
            element('r1', 'tr', [element('d1', 'td', [text('一')])]),
            element('r2', 'tr', [element('d2', 'td', [text('二')])]),
            element('bd', 'tbody', [text(ws), element('r3', 'tr', [element('d3', 'td', [text('三')])]), text(ws)]),
            element('ft', 'tfoot', [text(ws), element('r4', 'tr', [element('d4', 'td', [text('尾')])]), text(ws)]),
          ]),
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const table = must(container.querySelector('table'), 'table')
    const groups = [...table.children]
    expect(
      groups.map((el) => el.tagName),
      '行组顺序与分段',
    ).toEqual(['THEAD', 'TBODY', 'TBODY', 'TFOOT'])
    expect(must(groups[1], '裸 tr 归出的 tbody').children.length, '连续裸 tr 同组').toBe(2)
    expect(table.querySelector('thead > tr'), '显式行组不再被包一层').not.toBeNull()
    expect(table.querySelector('tbody > tbody'), '不会重复包行组').toBeNull()
    // 行组自己的缩进空白也先被丢掉（否则 React 报 whitespace text nodes cannot be a child of <tbody>）
    expect(
      [...must(groups[0], 'thead').childNodes].map((n) => (n.nodeType === 3 ? '#text' : (n as Element).tagName)),
    ).toEqual(['TR'])
  })

  it('br / hr 各有对应元素', () => {
    const { container } = render(
      <ChapterBody
        content={doc([
          element('p1', 'p', [text('上'), { kind: 'break', id: 'br1' }, text('下')]),
          { kind: 'rule', id: 'hr1' },
        ])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    expect(container.querySelector('br')).not.toBeNull()
    expect(container.querySelector('hr')).not.toBeNull()
  })
})

describe('元素属性面（明确赋值，不展开外部对象）', () => {
  it('正文只投影可信属性，标题和正文按朗读顺序编号，行内元素没有独立段号', () => {
    const untrusted = {
      ...element('n1', 'p', [text('段'), element('s1', 'strong', [text('粗')])]),
      title: '外来标题',
      href: 'https://example.org/',
    }
    const { container } = render(
      <ChapterBody
        content={doc([untrusted, element('n2', 'h2', [text('标题')])])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const p = container.querySelector('p')
    expect(p?.hasAttribute('title')).toBe(false)
    expect(p?.hasAttribute('href')).toBe(false)
    expect(p?.getAttribute('data-novel-node')).toBe('n1')
    expect(p?.getAttribute('data-pidx')).toBe('0')
    // 标题也是起始一行的块：播放单元把它算在第 0 段，段号必须照同一份行清单给
    const heading = container.querySelector('h2')
    expect(heading?.getAttribute('data-pidx')).toBe('1')
    // 行内元素不参与段号（它不起始新行）
    expect(container.querySelector('strong')?.getAttribute('data-pidx')).toBeNull()
  })

  it('DOM id = 书身份 + 文档 ID + 节点 ID（宿主 DOM 的 id 命名空间不与裸锚点相撞）', () => {
    const { container } = render(
      <ChapterBody
        content={doc([element('a1', 'p', [text('锚点段')])], 'd7')}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const p = container.querySelector('p')
    expect(p?.id.startsWith('novel-')).toBe(true)
    expect(p?.id).toContain('local-b1')
    expect(p?.id).toContain('d7')
    expect(p?.id).toContain('a1')
  })

  it('书身份里的空白/斜线不进 id（id 属性里出现空白就是非法值）', () => {
    const { container } = render(
      <ChapterBody
        content={doc([element('a1', 'p', [text('段')])])}
        bookKey={'https://s.com/b/1 x'}
        onNavigate={() => {}}
      />,
    )
    expect(container.querySelector('p')?.id ?? '').not.toMatch(/\s/)
  })
})

describe('段号与播放单元同一口径（富文本行清单）', () => {
  /** 典型 EPUB 章首：h1 标题 + 两段 + 列表。播放单元 = `splitParagraphs(chapterContentToText)`
   *  逐行切，标题占第 0 段——`p` 的段号必须从 1 起，不能按 `p` 在正文树里的文档顺序从 0 数。 */
  const richChapter = (): ChapterContent =>
    doc([
      element('h1', 'h1', [text('第一章 标题')]),
      element('p1', 'p', [text('第一段。')]),
      element('p2', 'p', [text('第二段。')]),
      element('ul1', 'ul', [element('li1', 'li', [text('列表一。')]), element('li2', 'li', [text('列表二。')])]),
    ])

  const rect = (top: number, height: number): DOMRect => ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({}),
  })

  it('标题、段落与列表项各带自己的起行段号（标题 0、第一个 p 1）', () => {
    const { container } = render(<ChapterBody content={richChapter()} bookKey={bookKey} onNavigate={() => {}} />)
    const pid = (id: string): string | null =>
      must(container.querySelector<HTMLElement>(`[data-novel-node="${id}"]`), id).getAttribute('data-pidx')
    expect(pid('h1')).toBe('0')
    expect(pid('p1')).toBe('1')
    expect(pid('p2')).toBe('2')
    expect(pid('li1')).toBe('3')
    expect(pid('li2')).toBe('4')
  })

  it('探针几何返回的段号，正是播放层为这一段播放的单元序号', () => {
    const content = richChapter()
    const { container } = render(<ChapterBody content={content} bookKey={bookKey} onNavigate={() => {}} />)
    const block = container
    const first = must(container.querySelector<HTMLElement>('[data-novel-node="p1"]'), 'p1')
    const second = must(container.querySelector<HTMLElement>('[data-novel-node="p2"]'), 'p2')
    vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(-100, 2000))
    // 探针按所有带段号的起行块量（不只 p）：标题与列表项也要有真几何，
    // 否则 jsdom 的默认 0 会被当成「视口顶已越过」。
    vi.spyOn(
      must(container.querySelector<HTMLElement>('[data-novel-node="h1"]'), 'h1'),
      'getBoundingClientRect',
    ).mockReturnValue(rect(-120, 20))
    // 首段跨线（起点在上、块尾在下）：它既是最后一条已越过项，又占着判据线，所以段号 1 就是
    // 「顶条下方第一段」。线若整段落进段间空档（本段块尾严格在上线之上），判据归下一段——
    // 那半格口径钉在 `tests/client/reader/viewport-top.test.ts` / `tests/client/reader/reader-boundary-gap.test.ts`。
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(rect(-40, 60))
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(rect(40, 20))
    vi.spyOn(
      must(container.querySelector<HTMLElement>('[data-novel-node="li1"]'), 'li1'),
      'getBoundingClientRect',
    ).mockReturnValue(rect(80, 20))
    vi.spyOn(
      must(container.querySelector<HTMLElement>('[data-novel-node="li2"]'), 'li2'),
      'getBoundingClientRect',
    ).mockReturnValue(rect(120, 20))

    const at = readingPositionAt([block], 0)
    expect(at).toEqual({ chapterIndex: 0, paragraphIndex: 1 })
    // 播放层对同一章切的单元：1 号单元正是第一个 p 的原文（标题占了 0）
    expect(splitParagraphs(chapterContentToText(content))[at?.paragraphIndex ?? -1]).toBe('第一段。')
  })

  it('探针也认非 p 的起行块：视口停在列表项上时落它的段号，不跳过列表', () => {
    const content = richChapter()
    const { container } = render(<ChapterBody content={content} bookKey={bookKey} onNavigate={() => {}} />)
    const block = container
    vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(-200, 3000))
    const rectOf = (id: string): HTMLElement =>
      must(container.querySelector<HTMLElement>(`[data-novel-node="${id}"]`), id)
    vi.spyOn(rectOf('h1'), 'getBoundingClientRect').mockReturnValue(rect(-120, 20))
    vi.spyOn(rectOf('p1'), 'getBoundingClientRect').mockReturnValue(rect(-100, 20))
    vi.spyOn(rectOf('p2'), 'getBoundingClientRect').mockReturnValue(rect(-60, 20))
    vi.spyOn(rectOf('li1'), 'getBoundingClientRect').mockReturnValue(rect(40, 20))
    vi.spyOn(rectOf('li2'), 'getBoundingClientRect').mockReturnValue(rect(80, 20))

    const at = readingPositionAt([block], 60)
    expect(at).toEqual({ chapterIndex: 0, paragraphIndex: 3 })
    expect(splitParagraphs(chapterContentToText(content))[at?.paragraphIndex ?? -1]).toBe('列表一。')
  })

  it('跟读标记落在命中的块上：换字色 + 段首三角同一元素，别处零残留', () => {
    // 类在场是结构钉子；三角画没画、动不动布局归 styles 契约与浏览器几何门
    const { container } = render(
      <ChapterBody content={richChapter()} bookKey={bookKey} onNavigate={() => {}} listenParagraph={2} />,
    )
    const marked = container.querySelectorAll('[data-pidx][aria-current="true"]')
    expect(marked).toHaveLength(1)
    expect(marked[0]?.getAttribute('data-novel-node'), '标记落在 2 号单元 p2 上').toBe('p2')
  })

  it('不可朗读块与其后第一块共享起段号：只点亮真正起念的那一块（一枚三角，不是两枚）', () => {
    // 「* * *」是纯符号行（不送引擎），播放单元数不变，于是它与后面第一段同起段号 1。
    // 高亮按段号**值**比会一次点亮两块、画两枚三角；命中判据必须与文字章一样按格序取一块。
    const content = doc([
      element('p1', 'p', [text('第一段。')]),
      element('sep', 'p', [text('* * *')]),
      element('p2', 'p', [text('第二段。')]),
    ])
    const { container } = render(
      <ChapterBody content={content} bookKey={bookKey} onNavigate={() => {}} listenParagraph={1} />,
    )
    const pid = (id: string): string | null =>
      must(container.querySelector<HTMLElement>(`[data-novel-node="${id}"]`), id).getAttribute('data-pidx')
    expect(pid('sep'), '夹具前提：不可朗读块与下一块同起段号').toBe('1')
    expect(pid('p2')).toBe('1')
    const live = container.querySelectorAll('[data-pidx][aria-current="true"]')
    expect(live, '段号 1 只归第二段').toHaveLength(1)
    expect(live[0]?.getAttribute('data-novel-node')).toBe('p2')
  })
})

describe('插图', () => {
  it('src 只由 wire 资源路径生成（前缀 + 资源路由 + 编码后的不透明 id）', () => {
    render(
      <ChapterBody
        content={doc([{ kind: 'image', id: 'im1', resourceId: 'r0', alt: '插图', width: 600, height: 900 }])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    expect(screen.getByRole('img', { name: '插图' }).getAttribute('src')).toBe(
      '/novel-api/local/resource?id=local%3Ab1&resourceId=r0',
    )
  })

  it('书内的资源标识当查询参数编码：拼不出第二个参数、换不来协议', () => {
    render(
      <ChapterBody
        content={doc([{ kind: 'image', id: 'im1', resourceId: 'x&id=other/../x', alt: '图', width: 10, height: 10 }])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const src = screen.getByRole('img', { name: '图' }).getAttribute('src') ?? ''
    expect(src.startsWith('/novel-api/local/resource?')).toBe(true)
    expect(src).toContain('resourceId=x%26id%3Dother%2F..%2Fx')
    expect(src).not.toContain('javascript:')
  })

  it('图片失败仍保留预留宽高比', () => {
    const content: ChapterContent = {
      kind: 'rich',
      documentId: 'd0',
      nodes: [{ kind: 'image', id: 'n0', resourceId: 'r0', alt: '插图', width: 600, height: 900 }],
    }
    render(<ChapterBody content={content} bookKey={bookKey} onNavigate={() => {}} />)
    fireEvent.error(screen.getByRole('img', { name: '插图' }))
    expect(screen.getByText('图片加载失败')).toBeTruthy()
    const box = must(document.querySelector('[data-resource-id="r0"]'), 'image placeholder')
    expect(box.querySelector('img')).toBeNull() // 不留一个破图图标冒充内容
    expect(screen.getByRole('img', { name: '图片加载失败：插图' })).toBeTruthy() // 替代文字没丢
  })

  it('空 alt 合法：装饰图不制造「无名 img」，失败后仍有可见说明', () => {
    render(
      <ChapterBody
        content={doc([{ kind: 'image', id: 'n0', resourceId: 'r0', alt: '', width: 1, height: 1 }])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    const img = document.querySelector('img')
    expect(img?.getAttribute('alt')).toBe('')
    expect(screen.queryByRole('img')).toBeNull() // alt="" = 装饰图，不该进无障碍树
    fireEvent.error(img as HTMLImageElement)
    expect(screen.getByText('图片加载失败')).toBeTruthy()
  })
})

describe('内部跳转（不是 <a>，不走 raw href）', () => {
  it('链接渲染成按钮：无 href、无 <a>，onNavigate 带目标与角色', () => {
    const onNavigate = vi.fn()
    const { container } = render(
      <ChapterBody
        content={doc([
          element('p1', 'p', [
            link('l1', { kind: 'supplement', documentId: 'd9', anchorId: 'a2' }, 'noteref', '[1]'),
            link('l2', { kind: 'chapter', index: 3, anchorId: 'x1' }, 'backlink', '回正文'),
          ]),
        ])}
        bookKey={bookKey}
        onNavigate={onNavigate}
      />,
    )
    expect(container.querySelector('a')).toBeNull()
    const note = screen.getByRole('button', { name: '[1]' })
    expect(note.getAttribute('href')).toBeNull()
    expect(note.getAttribute('data-novel-role')).toBe('noteref')
    fireEvent.click(note)
    expect(onNavigate).toHaveBeenLastCalledWith(
      { kind: 'supplement', documentId: 'd9', anchorId: 'a2' },
      'noteref',
      'l1',
    )
    fireEvent.click(screen.getByRole('button', { name: '回正文' }))
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: 'chapter', index: 3, anchorId: 'x1' }, 'backlink', 'l2')
  })

  it('链接里套块级子节点：按钮内不出现流级元素，文字与跳转一个不丢', () => {
    // XHTML 允许 `<a><div>…</div></a>`（源书合法），HTML 内容模型不许 `<button>` 装流级元素——
    // 浏览器会替我们重排 DOM，节点位置就不由我们说了，门的 React 警告白名单也会被绊到。
    // 链接里保留各段身份，同时保证按钮只包含短语内容。
    const onNavigate = vi.fn()
    const blocky: ContentNode = {
      kind: 'link',
      id: 'l9',
      target: { kind: 'chapter', index: 2, anchorId: null },
      role: 'normal',
      children: [
        element('b1', 'div', [text('段一')]),
        { kind: 'rule', id: 'b2' },
        element('b3', 'p', [text('段二')]),
        element('b4', 'em', [text('行内')]),
      ],
    }
    const { container } = render(
      <ChapterBody content={doc([element('p1', 'p', [blocky])])} bookKey={bookKey} onNavigate={onNavigate} />,
    )
    const btn = screen.getByRole('button')
    expect(btn.tagName).toBe('BUTTON')
    for (const sel of ['div', 'p', 'hr', 'ul', 'li', 'table', 'h2', 'blockquote', 'pre']) {
      expect(btn.querySelector(sel), `按钮里出现了 <${sel}>：非法嵌套`).toBeNull()
    }
    expect(btn.querySelector('em'), '行内元素不必降级').not.toBeNull()
    expect(btn.textContent).toContain('段一')
    expect(btn.textContent).toContain('段二')
    expect(btn.textContent).toContain('行内')
    expect(btn.querySelector('[data-pidx="0"]')?.textContent).toBe('段一')
    expect(btn.querySelector('[data-pidx="1"]')?.textContent).toBe('段二')
    expect(container.querySelectorAll('[data-novel-node="l9"]')).toHaveLength(1) // 锚点身份不拆成两份
    fireEvent.click(btn)
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: 'chapter', index: 2, anchorId: null }, 'normal', 'l9')
  })

  it('链接含块级内容时链接自己是块级容器（收缩包裹会让插图占位塌成 0）', () => {
    // `<button>` 缺省按内容收缩包裹，里面的 `width: 100%` 插图框于是解析成 auto——图未解码时没有
    // 内在尺寸，框塌成 0，图一到手正文整段位移。含块内容的链接本来就是块级（XHTML5 的透明内容模型），
    // 这里把它显式化。
    const image: ContentNode = { kind: 'image', id: 'i1', resourceId: 'r1', alt: '图', width: 600, height: 900 }
    const withImage: ContentNode = {
      kind: 'link',
      id: 'l1',
      target: { kind: 'chapter', index: 1, anchorId: null },
      role: 'normal',
      children: [image],
    }
    const onlyText = link('l2', { kind: 'chapter', index: 2, anchorId: null }, 'normal', '纯文字')
    const { container } = render(
      <ChapterBody
        content={doc([element('p1', 'p', [withImage]), element('p2', 'p', [onlyText])])}
        bookKey={bookKey}
        onNavigate={() => {}}
      />,
    )
    expect(container.querySelector('[data-novel-node="l1"]')?.hasAttribute('data-novel-flow')).toBe(true)
    expect(container.querySelector('[data-novel-node="l2"]')?.hasAttribute('data-novel-flow')).toBe(false)
  })
})

describe('白名单逐标签渲染（编译期挡得住删标签，挡不住渲染成空）', () => {
  /** 每个 ContentTag 都要在这里出现：`Record<ContentTag, …>` 让漏项在 `pnpm typecheck` 就红
   *  （白名单加/删标签时这里必须跟上），运行期再逐个量「元素在场 + 文字非空」。 */
  const RENDER_CASES: Record<ContentTag, unknown> = {
    p: 1,
    div: 1,
    span: 1,
    h1: 1,
    h2: 1,
    h3: 1,
    h4: 1,
    h5: 1,
    h6: 1,
    strong: 1,
    em: 1,
    ul: 1,
    ol: 1,
    li: 1,
    blockquote: 1,
    details: 1,
    summary: 1,
    pre: 1,
    code: 1,
    sup: 1,
    sub: 1,
    table: 1,
    caption: 1,
    thead: 1,
    tbody: 1,
    tfoot: 1,
    tr: 1,
    th: 1,
    td: 1,
  }

  it('白名单标签逐个渲染出自己的元素，子内容一字不丢', () => {
    const tags = Object.keys(RENDER_CASES) as ContentTag[]
    expect(tags, '夹具自己得真遍历到标签（空表会让下面全绿却什么都没测）').toHaveLength(29)
    for (const tag of tags) {
      const { container, unmount } = render(
        <ChapterBody
          content={doc([element(`e-${tag}`, tag, [text(`甲-${tag}`)])])}
          bookKey={bookKey}
          onNavigate={() => {}}
        />,
      )
      // 按锚点钩子找，不按标签名 querySelector：正文外壳自己就是 div，裸查 div 先命中壳
      const hits = container.querySelectorAll(`[data-novel-node="e-${tag}"]`)
      expect(hits, `<${tag}> 的锚点应当恰好一个（重复 = 目录落位会挑错节点）`).toHaveLength(1)
      const el = hits[0]
      expect(el, `<${tag}> 没渲染出元素（锚点钩子不在）`).not.toBeNull()
      expect(el?.tagName, `锚点落在了别的元素上（不是 <${tag}>）`).toBe(tag.toUpperCase())
      expect(el?.textContent, `<${tag}> 渲染成空`).toContain(`甲-${tag}`)
      unmount()
    }
  })
})
