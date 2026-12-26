import { describe, expect, it } from 'vitest'
import {
  MOYU_PIN_RELEASE_PX,
  MOYU_TICK_CHARS,
  MOYU_TICK_MS,
  chapterFileName,
  extractMoyuTurnBlocks,
  formatMoyuBodyNodes,
  isPinnedToTail,
  moyuChapterPath,
  nextPhase,
} from '../../../packages/client/src/moyu/stream.js'
import type { VisibleMoyuBlock } from '../../../packages/client/src/moyu/stream.js'
import type { ChapterContent, ContentNode, ContentTag } from '@dsh-novel/shared/wire.js'

function element(id: string, tag: ContentTag, ...children: (ContentNode | string)[]): ContentNode {
  return {
    kind: 'element',
    id,
    tag,
    children: children.map((child) => (typeof child === 'string' ? { kind: 'text', text: child } : child)),
    rowSpan: null,
    colSpan: null,
    start: null,
    value: null,
  }
}

function paraBlock(text: string, ordinal: number, live = false): VisibleMoyuBlock {
  return {
    block: { kind: 'paragraph', text, paragraphIndex: ordinal, nodeId: null },
    text,
    paragraphOrdinal: ordinal,
    live,
    ttsLive: false,
  }
}

describe('Moyu stream projection', () => {
  it('pins the reveal cadence and tail release threshold', () => {
    expect([MOYU_TICK_MS, MOYU_TICK_CHARS, MOYU_PIN_RELEASE_PX]).toEqual([70, 6, 40])
  })

  it('derives phase from reveal progress and chapter position', () => {
    expect(nextPhase(0, 0, false)).toBe('chapter-ready')
    expect(nextPhase(0, 0, true)).toBe('complete')
    expect(nextPhase(2, 5, false)).toBe('streaming')
    expect(nextPhase(5, 5, false)).toBe('chapter-ready')
    expect(nextPhase(5, 5, true)).toBe('complete')
  })

  it('releases the tail pin only beyond the threshold', () => {
    expect(isPinnedToTail({ scrollHeight: 500, scrollTop: 460, clientHeight: 40 })).toBe(true)
    expect(isPinnedToTail({ scrollHeight: 500, scrollTop: 419, clientHeight: 40 })).toBe(false)
  })

  it('sanitizes, trims boundary underscores, and truncates chapter file names by code point', () => {
    expect(chapterFileName(0, '第1章 开头: before/after')).toBe('0001_开头_ before_after.ts')
    expect(chapterFileName(0, '???')).toBe('0001_chapter.ts')
    expect(chapterFileName(0, '_x_')).toBe('0001_x.ts')
    expect(chapterFileName(9, '')).toBe('0010_chapter.ts')
    expect(chapterFileName(1, '😀'.repeat(40))).toBe(`0002_${'😀'.repeat(32)}.ts`)
    expect(moyuChapterPath(0, '第1章 风起沛县')).toBe('chapters/0001_风起沛县.ts')
  })

  it('extracts canonical text paragraphs and ordered rich attachments', () => {
    expect(extractMoyuTurnBlocks({ kind: 'text', text: '第一段\n\n第二段' })).toEqual([
      { kind: 'paragraph', text: '第一段', paragraphIndex: 0, nodeId: null },
      { kind: 'paragraph', text: '第二段', paragraphIndex: 1, nodeId: null },
    ])

    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc',
      nodes: [
        {
          kind: 'element',
          id: 'p1',
          tag: 'p',
          children: [{ kind: 'text', text: '图文一段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'image', id: 'img1', resourceId: 'asset.png', alt: '插图', width: 320, height: 180 },
        {
          kind: 'link',
          id: 'link1',
          role: 'noteref',
          target: { kind: 'supplement', documentId: 'note', anchorId: null },
          children: [{ kind: 'text', text: '注' }],
        },
        {
          kind: 'element',
          id: 'p2',
          tag: 'p',
          children: [{ kind: 'text', text: '图文二段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    expect(extractMoyuTurnBlocks(rich)).toEqual([
      { kind: 'paragraph', text: '图文一段', paragraphIndex: 0, nodeId: 'p1' },
      {
        kind: 'image',
        resourceId: 'asset.png',
        alt: '插图',
        width: 320,
        height: 180,
        paragraphIndex: 0,
        nodeId: 'img1',
      },
      {
        kind: 'link',
        text: '注',
        target: { kind: 'supplement', documentId: 'note', anchorId: null },
        role: 'noteref',
        paragraphIndex: 0,
        nodeId: 'link1',
      },
      { kind: 'paragraph', text: '图文二段', paragraphIndex: 2, nodeId: 'p2' },
    ])
  })

  it('does not duplicate inline link text or image placeholders inside rich paragraphs', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-inline',
      nodes: [
        {
          kind: 'element',
          id: 'p-inline',
          tag: 'p',
          children: [
            { kind: 'text', text: '正文' },
            {
              kind: 'link',
              id: 'note-inline',
              role: 'noteref',
              target: { kind: 'supplement', documentId: 'note', anchorId: null },
              children: [
                { kind: 'text', text: '脚注' },
                { kind: 'image', id: 'img-inline', resourceId: 'inline.png', alt: '内嵌图', width: 10, height: 10 },
              ],
            },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    expect(extractMoyuTurnBlocks(rich)).toEqual([
      {
        kind: 'paragraph',
        text: '正文脚注',
        paragraphIndex: 0,
        nodeId: 'p-inline',
        segments: [
          { kind: 'text', text: '正文' },
          {
            kind: 'link',
            text: '脚注',
            target: { kind: 'supplement', documentId: 'note', anchorId: null },
            role: 'noteref',
            nodeId: 'note-inline',
          },
        ],
      },
      {
        kind: 'image',
        resourceId: 'inline.png',
        alt: '内嵌图',
        width: 10,
        height: 10,
        paragraphIndex: 0,
        nodeId: 'img-inline',
      },
    ])
  })

  it('《渡口》的嵌套引文、列表、表格和预格式代码按原行起听，同文行各有自己的段号', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'ferry',
      nodes: [
        element('quote', 'blockquote', element('notice', 'p', '雾散后，', element('wait', 'strong', '等船'), '。')),
        element('banks', 'ol', element('east', 'li', '东岸'), element('west', 'li', '西岸')),
        element(
          'schedule',
          'table',
          element('head', 'tr', element('h1', 'th', '渡次'), element('h2', 'th', '时刻')),
          element('first', 'tr', element('a1', 'td', '甲'), element('a2', 'td', '06:15')),
        ),
        element('pre', 'pre', element('code', 'code', 'if ready:\n    go()\n\n    go()')),
        element('route', 'p', { kind: 'image', id: 'map', resourceId: 'r1', alt: '航线', width: 10, height: 8 }),
        element('end', 'p', '东岸'),
      ],
    }
    expect(extractMoyuTurnBlocks(rich).map((b) => [b.kind === 'image' ? b.alt : b.text, b.paragraphIndex])).toEqual([
      ['雾散后，等船。', 0],
      ['东岸', 1],
      ['西岸', 2],
      ['渡次\t时刻', 3],
      ['甲\t06:15', 4],
      ['if ready:', 5],
      ['    go()', 6],
      ['    go()', 7],
      ['航线', 8],
      ['东岸', 9],
    ])
  })

  it('跨块内链保留换行与点击目标，表格多段按原行拼列，不吞掉后文的段号', () => {
    const target = { kind: 'chapter', index: 1, anchorId: 'west' } as const
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'cross-block',
      nodes: [
        element('long', 'p', '甲'.repeat(301)),
        {
          kind: 'link',
          id: 'destination',
          target,
          role: 'normal',
          children: [
            element('q', 'blockquote', element('p', 'p', '候船', { kind: 'break', id: 'br' }, '候船')),
            element('pre', 'pre', '    go()'),
            element(
              'table',
              'table',
              element(
                'row',
                'tr',
                element('a', 'td', element('a1', 'p', '甲'), element('a2', 'p', '甲')),
                element('b', 'td', element('b1', 'p', '06:15'), element('b2', 'p', '06:15')),
              ),
            ),
          ],
        },
        element('tail', 'p', '候船'),
      ],
    }
    const blocks = extractMoyuTurnBlocks(rich).slice(1)
    expect(blocks.map((b) => [b.kind === 'image' ? b.alt : b.text, b.paragraphIndex, b.nodeId])).toEqual([
      ['候船', 2, 'p'],
      ['候船', 3, null],
      ['    go()', 4, 'pre'],
      ['甲', 5, 'a1'],
      ['甲\t06:15', 6, 'a2'],
      ['06:15', 7, 'b2'],
      ['候船', 8, 'tail'],
    ])
    for (const block of blocks.slice(0, -1)) {
      if (block.kind !== 'paragraph') throw new Error('expected linked paragraph')
      expect(block.segments).toContainEqual(expect.objectContaining({ kind: 'link', target, nodeId: 'destination' }))
      expect(block.segments?.map((s) => s.text).join('')).toBe(block.text)
    }
  })

  it('keeps <br> continuation, pre multi-line and root-level text: 原书文字一个字都不删', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-break',
      nodes: [
        {
          kind: 'element',
          id: 'p-br',
          tag: 'p',
          children: [
            { kind: 'text', text: '第一行' },
            { kind: 'break', id: 'br-1' },
            { kind: 'text', text: '第二行' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'text', text: '根级旁白' },
        {
          kind: 'element',
          id: 'pre-1',
          tag: 'pre',
          children: [{ kind: 'text', text: '甲\n乙' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'image', id: 'img-root', resourceId: 'root.png', alt: '整页插图', width: 320, height: 180 },
      ],
    }
    const texts = extractMoyuTurnBlocks(rich).flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
    // 图片占位行仍由附件条承载（不重复成正文），其余每一行原样留在正文里
    expect(texts).toEqual(['第一行', '第二行', '根级旁白', '甲', '乙'])
  })

  it('keeps a pure root-level rich image instead of treating it as empty inline text', () => {
    expect(
      extractMoyuTurnBlocks({
        kind: 'rich',
        documentId: 'doc-root-image',
        nodes: [{ kind: 'image', id: 'root-only', resourceId: 'root.png', alt: '', width: 10, height: 10 }],
      }),
    ).toEqual([
      {
        kind: 'image',
        resourceId: 'root.png',
        alt: '',
        width: 10,
        height: 10,
        paragraphIndex: 0,
        nodeId: 'root-only',
      },
    ])
  })

  it('lifts a root link once and keeps surrounding root text in source order', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-root-link-order',
      nodes: [
        {
          kind: 'element',
          id: 'p-before',
          tag: 'p',
          children: [{ kind: 'text', text: '前文' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'text', text: '甲' },
        {
          kind: 'link',
          id: 'root-link',
          role: 'noteref',
          target: { kind: 'supplement', documentId: 'note', anchorId: null },
          children: [{ kind: 'text', text: '注' }],
        },
        { kind: 'text', text: '乙' },
        {
          kind: 'element',
          id: 'p-after',
          tag: 'p',
          children: [{ kind: 'text', text: '后文' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    expect(
      extractMoyuTurnBlocks(rich).map((block) => (block.kind === 'paragraph' ? block.text : block.nodeId)),
    ).toEqual(['前文', '甲', 'root-link', '乙', '后文'])
  })

  it('根级链接有硬换行和插图时，每一行都能起听，图片只出一次', () => {
    const target = { kind: 'supplement', documentId: 'notes', anchorId: 'n1' } as const
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'root-multiline',
      nodes: [
        element('before', 'p', '见下'),
        {
          kind: 'link',
          id: 'note',
          role: 'noteref',
          target,
          children: [
            element('first', 'strong', '原文'),
            { kind: 'break', id: 'newline' },
            { kind: 'text', text: '底图' },
            { kind: 'image', id: 'map', resourceId: 'map.png', alt: '航线', width: 10, height: 8 },
            { kind: 'text', text: '注释' },
          ],
        },
        element('after', 'p', '注释'),
      ],
    }
    const blocks = extractMoyuTurnBlocks(rich)
    const linked = { kind: 'link', nodeId: 'note', role: 'noteref', target }
    expect(blocks).toMatchObject([
      { text: '见下', paragraphIndex: 0 },
      { kind: 'paragraph', text: '原文', paragraphIndex: 1, segments: [{ ...linked, text: '原文' }] },
      { kind: 'paragraph', text: '底图注释', paragraphIndex: 2, segments: [{ ...linked, text: '底图注释' }] },
      { kind: 'image', nodeId: 'map', paragraphIndex: 2 },
      { text: '注释', paragraphIndex: 3 },
    ])
  })

  it('preserves literal marker-like text in rich paragraphs', () => {
    const literal = '前文\uE000moyu-0-0\uE001后文'
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-marker-collision',
      nodes: [
        {
          kind: 'element',
          id: 'p-lit',
          tag: 'p',
          children: [{ kind: 'text', text: literal }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const texts = extractMoyuTurnBlocks(rich).flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
    expect(texts).toEqual([literal])
  })

  it('preserves a literal marker-like token split across adjacent text nodes', () => {
    const literal = '前文\uE000moyu-0-0\uE001后文'
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-marker-split-collision',
      nodes: [
        {
          kind: 'element',
          id: 'p-split',
          tag: 'p',
          children: [
            { kind: 'text', text: '前文\uE000moyu-0-' },
            { kind: 'text', text: '0\uE001后文' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const texts = extractMoyuTurnBlocks(rich).flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
    expect(texts).toEqual([literal])
  })

  it('preserves a literal marker-like token joined after removing an inline image placeholder', () => {
    const literal = '前文\uE000moyu-0-0\uE001后文'
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-marker-image-collision',
      nodes: [
        {
          kind: 'element',
          id: 'p-image-gap',
          tag: 'p',
          children: [
            { kind: 'text', text: '前文\uE000moyu-0-' },
            { kind: 'image', id: 'img-gap', resourceId: 'gap.png', alt: '插图', width: 1, height: 1 },
            { kind: 'text', text: '0\uE001后文' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const texts = extractMoyuTurnBlocks(rich).flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
    expect(texts).toEqual([literal])
  })

  it('keeps an attachment paragraph whose only text is a literal marker-like token split by an image', () => {
    const literal = '\uE000moyu-0-0\uE001'
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-marker-image-only',
      nodes: [
        {
          kind: 'element',
          id: 'p-marker-only',
          tag: 'p',
          children: [
            { kind: 'text', text: '\uE000moyu-0-' },
            { kind: 'image', id: 'img-marker-only', resourceId: 'gap.png', alt: '插图', width: 1, height: 1 },
            { kind: 'text', text: '0\uE001' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const texts = extractMoyuTurnBlocks(rich).flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
    expect(texts).toEqual([literal])
  })

  it('orders root text around a rule and image by source position', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-root-image-order',
      nodes: [
        {
          kind: 'element',
          id: 'p-one',
          tag: 'p',
          children: [{ kind: 'text', text: '第一段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'text', text: '甲' },
        { kind: 'rule', id: 'rule-root' },
        { kind: 'image', id: 'root-middle', resourceId: 'middle.png', alt: '', width: 10, height: 10 },
        { kind: 'text', text: '乙' },
        {
          kind: 'element',
          id: 'p-two',
          tag: 'p',
          children: [{ kind: 'text', text: '第二段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    expect(
      extractMoyuTurnBlocks(rich).map((block) => (block.kind === 'paragraph' ? block.text : block.nodeId)),
    ).toEqual(['第一段', '甲', 'root-middle', '乙', '第二段'])
  })

  it('preserves ordinary text that happens to equal an image placeholder', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-placeholder-collision',
      nodes: [
        {
          kind: 'element',
          id: 'p-literal',
          tag: 'p',
          children: [{ kind: 'text', text: '原书字面 [图片：地图] 必须留下' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'image', id: 'img-map', resourceId: 'map.png', alt: '地图', width: 10, height: 10 },
      ],
    }
    const blocks = extractMoyuTurnBlocks(rich)
    expect(blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))).toEqual([
      '原书字面 [图片：地图] 必须留下',
    ])
    expect(blocks.flatMap((block) => (block.kind === 'image' ? [block.nodeId] : []))).toEqual(['img-map'])
  })

  it('consumes only the source root link, not an ordinary paragraph with the same text', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-link-collision',
      nodes: [
        {
          kind: 'element',
          id: 'p-before',
          tag: 'p',
          children: [{ kind: 'text', text: '前文' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        {
          kind: 'link',
          id: 'root-note',
          role: 'noteref',
          target: { kind: 'supplement', documentId: 'note', anchorId: null },
          children: [{ kind: 'text', text: '注' }],
        },
        {
          kind: 'element',
          id: 'p-literal',
          tag: 'p',
          children: [{ kind: 'text', text: '注' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const blocks = extractMoyuTurnBlocks(rich)
    expect(blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))).toEqual(['前文', '注'])
    expect(blocks.flatMap((block) => (block.kind === 'link' ? [block.nodeId] : []))).toEqual(['root-note'])
  })

  it('keeps an image-only block between the paragraphs that surround it', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-image-order',
      nodes: [
        {
          kind: 'element',
          id: 'p-one',
          tag: 'p',
          children: [{ kind: 'text', text: '第一段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        {
          kind: 'element',
          id: 'image-only',
          tag: 'div',
          children: [{ kind: 'image', id: 'middle-image', resourceId: 'middle.png', alt: '', width: 10, height: 10 }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        {
          kind: 'element',
          id: 'p-two',
          tag: 'p',
          children: [{ kind: 'text', text: '第二段' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    expect(
      extractMoyuTurnBlocks(rich).map((block) => (block.kind === 'paragraph' ? block.text : block.nodeId)),
    ).toEqual(['第一段', 'middle-image', '第二段'])
  })

  it('reuses canonical inline whitespace when rebuilding clickable link segments', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-inline-space',
      nodes: [
        {
          kind: 'element',
          id: 'p-space',
          tag: 'p',
          children: [
            { kind: 'text', text: '甲  1 ' },
            {
              kind: 'link',
              id: 'inline-note',
              role: 'noteref',
              target: { kind: 'supplement', documentId: 'note', anchorId: null },
              children: [{ kind: 'text', text: ' 注\t' }],
            },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const block = extractMoyuTurnBlocks(rich)[0]
    expect(block?.kind).toBe('paragraph')
    if (block?.kind !== 'paragraph') throw new Error('expected paragraph')
    expect(block.text).toBe('甲 1 注')
    expect(block.segments?.map((segment) => segment.text)).toEqual(['甲 1 ', '注'])
  })

  it('多行元素里的图片不把续行文字再拼回首行（同一句不出两遍），占位也不残留', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-multiline',
      nodes: [
        {
          kind: 'element',
          id: 'p-multi',
          tag: 'p',
          children: [
            { kind: 'text', text: '甲' },
            { kind: 'break', id: 'br-1' },
            { kind: 'image', id: 'img-1', resourceId: 'a.png', alt: '插图', width: 10, height: 10 },
            { kind: 'break', id: 'br-2' },
            { kind: 'text', text: '乙' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        {
          kind: 'element',
          id: 'p-single',
          tag: 'p',
          children: [
            { kind: 'image', id: 'img-2', resourceId: 'b.png', alt: '', width: 10, height: 10 },
            { kind: 'text', text: '图注' },
          ],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
      ],
    }
    const blocks = extractMoyuTurnBlocks(rich)
    expect(blocks.map((b) => [b.kind === 'image' ? b.resourceId : b.text, b.paragraphIndex])).toEqual([
      ['甲', 0],
      ['a.png', 1],
      ['乙', 2],
      ['图注', 3],
      ['b.png', 3],
    ])
  })
})

describe('formatMoyuBodyNodes（宿主 Markdown 原语排版）', () => {
  it('首段恒为普通段落，对话行分组进 blockquote 并遵守冷却间隔', () => {
    const visible = [
      paraBlock('“开篇第一句对话。”', 0),
      paraBlock('“第二句对话。”', 1),
      paraBlock('“第三句对话。”', 2),
      paraBlock('“第四句对话，超过三段应拆开或走下一轮。”', 3),
      paraBlock(
        '过渡旁白段落，需要足够长才能避免被并入短句列表，这里写满四十九个汉字来撑开普通叙事段落的宽度边界。',
        4,
      ),
      paraBlock('“冷却期内不应进引用。”', 5),
      paraBlock(
        '第二段叙事过渡，同样超过四十八字以验证冷却两段之后再出现对话行时能够重新进入引用块结构，保证节律自然。',
        6,
      ),
      paraBlock('“冷却结束后重新成引用。”', 7),
    ]
    const nodes = formatMoyuBodyNodes(visible, 'dsh')
    expect(nodes.map((node) => node.kind)).toEqual(['p', 'blockquote', 'p', 'p', 'p', 'blockquote'])
    const firstBq = nodes[1]
    if (firstBq?.kind !== 'blockquote') throw new Error('expected blockquote')
    expect(firstBq.items.map((item) => item.text)).toEqual([
      '“第二句对话。”',
      '“第三句对话。”',
      '“第四句对话，超过三段应拆开或走下一轮。”',
    ])
  })

  it('连续短句成无序列表，单条短句保持普通段落', () => {
    const visible = [
      paraBlock('首段引子，即使是短句也保持普通段落。', 0),
      paraBlock('他推开木门。', 1),
      paraBlock('院中无人应声。', 2),
      paraBlock('风吹过石阶。', 3),
      paraBlock('接下来是一段长长的叙事描写，用来打断短句列表，确保单条短句不会被孤立放进无序列表里造成突兀感。', 4),
      paraBlock('孤立短句。', 5),
      paraBlock('结尾又是一段较长的叙事描写，完整保留了原书全部字句而不做任何删改或添油加醋。', 6),
    ]
    const nodes = formatMoyuBodyNodes(visible, 'dsh')
    expect(nodes.map((node) => node.kind)).toEqual(['p', 'ul', 'p', 'p', 'p'])
    const list = nodes[1]
    if (list?.kind !== 'ul') throw new Error('expected ul')
    expect(list.items.map((item) => item.text)).toEqual(['他推开木门。', '院中无人应声。', '风吹过石阶。'])
  })

  it('识别场景分隔线与长章节结构分隔线，并对后续首句加粗', () => {
    const longPara = (i: number): string =>
      `第${i}段叙事，这里先写一段较长的上下文说明，再接后续描写，确保超过四十字与六十字阈值并带有逗号。`
    const visible = [
      paraBlock(longPara(0), 0),
      paraBlock('***', 1),
      paraBlock(longPara(2), 2),
      ...Array.from({ length: 17 }, (_, idx) => paraBlock(longPara(idx + 3), idx + 3)),
    ]
    const nodes = formatMoyuBodyNodes(visible, 'dsh', visible.length)
    expect(nodes[0]?.kind).toBe('p')
    expect(nodes[1]?.kind).toBe('hr')
    const afterSceneBreak = nodes[2]
    if (afterSceneBreak?.kind !== 'p') throw new Error('expected p after scene break')
    expect(afterSceneBreak.item.boldPrefixLen).toBeGreaterThan(0)
    expect(nodes.filter((node) => node.kind === 'hr').length).toBe(2)

    // clean 模式只留 p + hr，不包引用、列表或加粗
    const cleanNodes = formatMoyuBodyNodes(visible, 'clean', visible.length)
    expect(cleanNodes.every((node) => node.kind === 'p' || node.kind === 'hr')).toBe(true)
    const cleanAfterHr = cleanNodes[2]
    if (cleanAfterHr?.kind !== 'p') throw new Error('expected clean p')
    expect(cleanAfterHr.item.boldPrefixLen).toBe(0)
  })

  it('绝不改写原书文字：所有输出段落拼接等于非分隔线输入', () => {
    const inputs = [
      '夜色沉沉，城墙上的火把被风吹得东倒西歪。',
      '“谁在那里？”',
      '“是我。”',
      '他收起长剑。',
      '脚步声渐渐远去。',
      '远处的钟声敲了三下，提示众人夜巡已至尾声，城门即将落锁，各营各哨各自归位休息。',
    ]
    const nodes = formatMoyuBodyNodes(
      inputs.map((t, i) => paraBlock(t, i)),
      'dsh',
    )
    const flattened = nodes.flatMap((node) => {
      if (node.kind === 'p') return [node.item.text]
      if (node.kind === 'blockquote' || node.kind === 'ul') return node.items.map((item) => item.text)
      return []
    })
    expect(flattened).toEqual(inputs)
  })
})
