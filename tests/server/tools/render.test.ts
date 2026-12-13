import { describe, expect, it } from 'vitest'
import {
  renderImport,
  renderRead,
  renderSearch,
  renderShelfBook,
  renderShelfList,
  renderShelfRemove,
  renderSourceAiToggle,
  renderSourceList,
  renderSourceProbe,
  renderSourceRemove,
  renderSourceToggle,
  renderToc,
  TOC_RENDER_CAP,
} from '@dsh-novel/server/tools/render.js'
import type { SourceRenderItem } from '@dsh-novel/server/tools/render.js'
import type { ShelfItem } from '@dsh-novel/server/tools/shelf-item.js'

/** 围栏是 transport 包装：断言文案内容时剥掉首尾两行（围栏本身另有专门用例钉）。 */
const plain = (text: string): string => text.split('\n').slice(1, -1).join('\n')

const shelfItem = (over: Partial<ShelfItem> = {}): ShelfItem => ({
  sourceId: 's1',
  bookKey: 'k1',
  title: '斗罗',
  progress: { chapterIndex: 2, offsetRatio: 0.5, updatedAt: 1 },
  addedAt: 1,
  ...over,
})

describe('renderSearch（工具面搜索文案）', () => {
  it('摘要恒在、缺作者不印幽灵、未答话逐家点名、截断如实', () => {
    const text = renderSearch({
      books: [
        {
          title: '斗罗',
          author: '唐家',
          sourceCount: 2,
          sources: [
            { sourceName: 'A', url: 'https://a/1' },
            { sourceName: 'B', url: 'https://b/1' },
          ],
        },
        { title: '斗罗外传', sourceCount: 1, sources: [{ sourceName: 'A', url: 'https://a/2' }] },
      ],
      failed: [{ sourceName: 'C', code: 'FetchError' }],
      searched: 3,
      eligible: 5,
      answered: 2,
      filtered: 1,
      truncated: '本轮共 9 本，只返回前 2 本',
    })
    expect(text).toContain('2 本（跑了 3 家、答话 2 家、滤去 1 条不相关）')
    expect(text).toContain('AI 搜索候选 5 家（本轮跑了 3 家）')
    expect(text).toContain('《斗罗》 / 唐家 · 2 家源')
    expect(text).toContain('《斗罗外传》 · 1 家源')
    expect(text).not.toContain('undefined')
    expect(text).toContain('1 家未答话：C：FetchError')
    expect(text).toContain('本轮共 9 本，只返回前 2 本')
  })

  it('空结果只留摘要行；AI 源为 0 时给出配置指引；一家超 3 行按行数省略', () => {
    const empty = renderSearch({ books: [], failed: [], searched: 0, eligible: 0, answered: 0, filtered: 0 })
    expect(empty).toContain('0 本（跑了 0 家、答话 0 家、滤去 0 条不相关）：')
    expect(empty).toContain('AI 搜索候选 0 家（本轮跑了 0 家）')
    expect(empty).toContain('本轮没有候选源')
    expect(empty).toContain('sourceIds 收窄到空')
    const wide = renderSearch({
      books: [
        {
          title: '甲',
          sourceCount: 1,
          sources: ['A', 'B', 'C', 'D'].map((n) => ({ sourceName: n, url: `https://${n}/1` })),
        },
      ],
      failed: [],
      searched: 1,
      eligible: 1,
      answered: 1,
      filtered: 0,
    })
    expect(wide).toContain('A(https://A/1)；B(https://B/1)；C(https://C/1)…')
  })
})

describe('renderRead / renderToc（截断口径）', () => {
  it('正文超 2000 字截断并标注规范值含全文', () => {
    const short = renderRead({ bookKey: 'k', chapterIndex: 0, chapterName: '一', text: '甲' })
    expect(plain(short)).toBe('《k》[0] 一 共 1 字：\n甲')
    const long = renderRead({ bookKey: 'k', chapterIndex: 1, chapterName: '二', text: '甲'.repeat(2001) })
    expect(long).toContain('…（截断，规范值含全文）')
  })

  it('目录只印前 TOC_RENDER_CAP 章，超过时标注（渲染上限按常数走，不再写死字面量）', () => {
    const chapters = Array.from({ length: TOC_RENDER_CAP + 2 }, (_, i) => ({ chapterIndex: i, name: `第${i}章` }))
    const text = renderToc({ bookKey: 'k', total: chapters.length, chapters })
    expect(text).toContain(`[${TOC_RENDER_CAP - 1}] 第${TOC_RENDER_CAP - 1}章`)
    expect(text).not.toContain(`[${TOC_RENDER_CAP}] 第${TOC_RENDER_CAP}章`)
    expect(text).toContain('…（截断，规范值含全部）')
  })

  it('书 URL 不按 200 字符字段上限截断：模型要原样回传给 toc/read', () => {
    const url = `https://s.example/book/1?token=${'a'.repeat(300)}`
    expect(plain(renderRead({ bookKey: url, chapterIndex: 0, chapterName: '一', text: '甲' }))).toContain(url)
    expect(plain(renderToc({ bookKey: url, total: 1, chapters: [{ chapterIndex: 0, name: '一' }] }))).toContain(url)
    expect(
      plain(
        renderSearch({
          books: [{ title: '书', sourceCount: 1, sources: [{ sourceName: 'A', url }] }],
          failed: [],
          searched: 1,
          eligible: 1,
          answered: 1,
          filtered: 0,
        }),
      ),
    ).toContain(url)
  })

  it('空章名在工具面读出「第 N 章」，不留空括号或空行', () => {
    expect(plain(renderRead({ bookKey: 'k', chapterIndex: 0, chapterName: '', text: '甲' }))).toBe(
      '《k》[0] 第 1 章 共 1 字：\n甲',
    )
    expect(
      plain(
        renderToc({
          bookKey: 'k',
          total: 2,
          chapters: [
            { chapterIndex: 0, name: '' },
            { chapterIndex: 1, name: '   ' },
          ],
        }),
      ),
    ).toBe('《k》共 2 章：\n[0] 第 1 章\n[1] 第 2 章')
  })
})

describe('renderShelf（列表 / 单本 / 移除）', () => {
  it('空架是一句结论；非空逐本给进度', () => {
    expect(plain(renderShelfList({ books: [] }))).toBe('书架是空的。')
    expect(plain(renderShelfList({ books: [shelfItem({ author: '唐家' })] }))).toBe(
      '《斗罗》 / 唐家 读到第 2 章（50%）',
    )
  })
  it('加书 / 存进度 / 移除回执', () => {
    expect(plain(renderShelfBook('add', { book: shelfItem() }))).toBe('已加书：《斗罗》')
    expect(plain(renderShelfBook('save_progress', { book: shelfItem() }))).toBe('已存进度：《斗罗》读到第 2 章')
    expect(plain(renderShelfRemove({ removed: true }))).toBe('已移出书架（removed=true）')
  })
  it('规范值缺块时炸，不编「书目缺失」式回执', () => {
    expect(() => renderShelfList({})).toThrow(/缺少 books/)
    expect(() => renderShelfBook('add', {})).toThrow(/缺少 book/)
    expect(() => renderShelfRemove({})).toThrow(/缺少 removed/)
  })
})

describe('renderSource（列表 / 探针 / 启停 / AI 搜索标记 / 删除）', () => {
  const sources: SourceRenderItem[] = [
    {
      sourceId: 's1',
      name: 'A',
      baseUrl: 'https://a',
      enabled: true,
      aiSearch: true,
      type: 'text',
      status: 'verified',
    },
    {
      sourceId: 's2',
      name: 'B',
      baseUrl: 'https://b',
      enabled: false,
      aiSearch: false,
      type: 'text',
      status: 'broken',
      statusDetail: 'x',
    },
  ]
  it('列表报启用数、AI 搜索数与逐源状态', () => {
    expect(plain(renderSourceList({ sources }))).toBe(
      '共 2 个源（启用 1，AI 搜索 1）：A（verified）；B（broken，已停用，非 AI 搜索）',
    )
  })
  it('探针成功/失败', () => {
    expect(plain(renderSourceProbe({ ok: true, itemCount: 3, firstTitle: '斗罗' }))).toBe(
      '源可用：命中 3 条，首条「斗罗」',
    )
    expect(
      plain(renderSourceProbe({ ok: false, status: 'broken', error: { code: 'FetchError', message: '超时' } })),
    ).toBe('源不可用：FetchError 超时')
  })
  it('探针失败回执按落定状态出文案：verified 沿用结论、review 待复核都不说成「源不可用」', () => {
    expect(
      plain(renderSourceProbe({ status: 'verified', ok: false, error: { code: 'FetchError', message: '超时' } })),
    ).toBe('源仍可用（沿用上次可用结论）：FetchError 超时')
    expect(
      plain(renderSourceProbe({ status: 'review', ok: false, error: { code: 'FetchError', message: '超时' } })),
    ).toBe('源待复核：FetchError 超时')
    // 缺 status（旧回执）仍按结论兜底：ok=false 即「源不可用」
    expect(plain(renderSourceProbe({ ok: false, error: { code: 'RuleEvalError', message: '规则炸' } }))).toBe(
      '源不可用：RuleEvalError 规则炸',
    )
  })
  it('启停与删除', () => {
    expect(plain(renderSourceToggle({ enabled: true, sourceId: 's1' }))).toBe('已启用源 s1')
    expect(plain(renderSourceToggle({ enabled: false, sourceId: 's1' }))).toBe('已停用源 s1')
    expect(plain(renderSourceRemove({ sourceId: 's1', removed: true }))).toBe('已删除源 s1（removed=true）')
    // 幂等成功不是「已删除」：源本来就不在时要说清没删到东西，别让上屏读数撒谎
    expect(plain(renderSourceRemove({ sourceId: 'ghost', removed: false }))).toBe(
      '源 ghost 不在清单里（removed=false）',
    )
  })
  it('AI 搜索标记：加入 / 移出', () => {
    expect(plain(renderSourceAiToggle({ aiSearch: true, sourceId: 's1' }))).toBe('已把源 s1 加入 AI 搜索')
    expect(plain(renderSourceAiToggle({ aiSearch: false, sourceId: 's1' }))).toBe('已把源 s1 移出 AI 搜索')
    expect(() => renderSourceAiToggle({ sourceId: 's1' })).toThrow(/缺少 aiSearch/)
  })
  it('规范值缺块时炸，不打印 undefined', () => {
    expect(() => renderSourceList({})).toThrow(/缺少 sources/)
    expect(() => renderSourceProbe({})).toThrow(/缺少 ok/)
    expect(() => renderSourceProbe({ ok: false })).toThrow(/缺少 error/)
    expect(() => renderSourceToggle({})).toThrow(/缺少 enabled\/sourceId/)
    expect(() => renderSourceRemove({})).toThrow(/缺少 sourceId\/removed/)
    expect(() => renderImport({})).toThrow(/缺少 outcomes/)
  })
})

describe('renderImport（逐条导入回执）', () => {
  it('失败点名缺什么、去重命中说明保留、成功标注未验证', () => {
    const text = renderImport({
      outcomes: [
        {
          name: '坏源',
          ok: false,
          missing: [
            { field: 'bookSourceUrl', message: '缺字段' },
            { field: 'searchUrl', message: '缺字段' },
          ],
        },
        { name: '旧源', ok: true, dupSkipped: true },
        { name: '新源', ok: true },
      ],
    })
    expect(text).toContain('✗ 坏源：缺 bookSourceUrl、searchUrl')
    expect(text).toContain('↷ 旧源：同址已有可用源')
    expect(text).toContain('✓ 新源（已导入，未验证')
  })
})
