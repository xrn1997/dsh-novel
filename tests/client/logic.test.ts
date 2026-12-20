import { describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { anchorTop, locateChapter } from '../../packages/client/src/reader/progress.js'
import { debounce } from '../../packages/client/src/app/util.js'
import { createStore } from '../../packages/client/src/app/store.js'
import { ApiClientError, apiGet, apiUpload } from '../../packages/client/src/app/api.js'
import { streamExport } from '../../packages/client/src/app/download.js'
import { coverFallbackChar, searchPct } from '../../packages/client/src/ui/bits.js'
import { LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'

describe('封面首字', () => {
  it('取首字；空/全空白标题回退「书」', () => {
    expect(coverFallbackChar('斗破苍穹')).toBe('斗')
    expect(coverFallbackChar('  𠮷祥如意')).toBe('𠮷')
    expect(coverFallbackChar('📚夜航')).toBe('📚')
    expect(coverFallbackChar('')).toBe('书')
    expect(coverFallbackChar('  ')).toBe('书')
  })
})

describe('progress 数学', () => {
  // 跨度口径：**该章量到的高度**。不借「到下一章的距离」——那个口径下最后一个已载章的
  // 比例算不出来（next 缺失 → 恒 0），而最后一个已载章正是用户正在读的那一章。
  const anchors = [
    { index: 0, start: 0, height: 1000 },
    { index: 1, start: 1000, height: 1500 },
    { index: 2, start: 2500, height: 800 },
  ]
  it('locateChapter：锚点边界与章内比例', () => {
    expect(locateChapter(anchors, 0)).toEqual({ chapterIndex: 0, offsetRatio: 0 })
    expect(locateChapter(anchors, 999)).toEqual({ chapterIndex: 0, offsetRatio: 0.999 })
    expect(locateChapter(anchors, 1000)).toEqual({ chapterIndex: 1, offsetRatio: 0 })
    expect(locateChapter(anchors, 1750)).toEqual({ chapterIndex: 1, offsetRatio: 0.5 })
  })
  it('尾章也有章内比例', () => {
    expect(locateChapter(anchors, 2900)).toEqual({ chapterIndex: 2, offsetRatio: 0.5 })
    expect(locateChapter(anchors, 99999)).toEqual({ chapterIndex: 2, offsetRatio: 1 }) // 滚过头夹到 1
  })
  it('anchorTop 与 locateChapter 互逆（尾章同样往返）', () => {
    for (const [i, inside] of [
      [0, 300],
      [1, 750],
      [2, 400],
    ] as const) {
      const at = pick(anchors, i).start + inside
      const { offsetRatio } = locateChapter(anchors, at)
      expect(anchorTop(anchors, i, offsetRatio, 4000, 500)).toBeCloseTo(at, 5)
    }
  })
  it('anchorTop：越界章回 0；结果夹在可滚动范围内', () => {
    expect(anchorTop(anchors, 99, 0.5, 4000, 500)).toBe(0)
    expect(anchorTop(anchors, 2, 1, 3000, 500)).toBe(2500) // 原始 3300 → 夹到 scrollHeight-clientHeight
    expect(anchorTop(anchors, 0, 0.5, 4000, 500)).toBe(500)
  })
  it('debounce：合并调用 + flush/cancel', () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const d = debounce(fn, 2000)
    d(1)
    d(2)
    d(3)
    expect(fn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2000)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith(3) // 只留最后一次
    d(4)
    d.flush()
    expect(fn).toHaveBeenLastCalledWith(4) // flush 立即触发挂起调用
    d(5)
    d.cancel()
    vi.advanceTimersByTime(2000)
    expect(fn).toHaveBeenCalledTimes(2) // cancel 丢弃
    vi.useRealTimers()
  })
})

describe('store', () => {
  it('get/set/subscribe 语义 + patch 合并', () => {
    const s = createStore({ a: 1, b: 'x' })
    const seen: Array<{ a: number; b: string }> = []
    const un = s.subscribe(() => seen.push(s.get()))
    s.set({ a: 2 })
    s.set({ b: 'y' })
    expect(s.get()).toEqual({ a: 2, b: 'y' })
    expect(seen).toHaveLength(2)
    un()
    s.set({ a: 3 })
    expect(seen).toHaveLength(2) // 退订后不再通知
  })
})

describe('api', () => {
  it('信封解析：ok→value；error→ApiClientError 带 segment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: 'RuleEvalError',
                message: 'boom',
                segment: { facet: 'toc', segmentIndex: 1, segmentRaw: 'class.x' },
              },
            }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          ),
      ),
    )
    await expect(apiGet('toc?a=1')).rejects.toMatchObject({
      name: 'ApiClientError',
      code: 'RuleEvalError',
      status: 422,
      segment: { facet: 'toc', segmentIndex: 1 },
    })
    vi.unstubAllGlobals()
  })
  it('网络层失败 → ApiClientError NetworkError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    )
    await expect(apiGet('shelf')).rejects.toBeInstanceOf(ApiClientError)
    vi.unstubAllGlobals()
  })
})

describe('streamExport', () => {
  it('流式累积 → Blob；进度回调字节数单调；信封错误 → ApiClientError', async () => {
    const BOM = '\uFEFF' // BOM 字面量不可见、易被传输破坏——必须写成显式转义，绝不写裸字符
    const chunk = (s: string) => new TextEncoder().encode(s)
    const fetchMock = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(chunk(`${BOM}《书》· 第一章\n\n正文`))
              controller.enqueue(chunk('二'))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/plain', 'x-novel-total-chapters': '2' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const seen: number[] = []
    const ctrl = new AbortController()
    const blob = await streamExport({
      sourceId: 's',
      bookKey: 'b',
      title: '书',
      onProgress: (bytes) => seen.push(bytes),
      signal: ctrl.signal,
    })
    expect(seen).toEqual([new TextEncoder().encode(`${BOM}《书》· 第一章\n\n正文`).length, blob.size])
    expect(blob.size).toBeGreaterThan(0)
    expect(fetchMock).toHaveBeenCalledWith('/novel-api/export?sourceId=s&url=b&title=%E4%B9%A6', {
      signal: ctrl.signal,
    })
    vi.unstubAllGlobals()

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: { code: 'FetchError', message: '网络炸了' } }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    await expect(
      streamExport({
        sourceId: 's',
        bookKey: 'b',
        title: '书',
        onProgress: () => {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ name: 'ApiClientError', code: 'FetchError' })
    vi.unstubAllGlobals()
  })
})

describe('streamExport 范围参数', () => {
  it('from/to 传入时进 query（缺省不出现——全本旧链接零参数）', async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('x'))
              c.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/plain' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    await streamExport({
      sourceId: 's',
      bookKey: 'b',
      title: '书',
      from: 5,
      to: 80,
      onProgress: () => {},
      signal: new AbortController().signal,
    })
    expect(pick(pick(fetchMock.mock.calls, 0), 0)).toContain('from=5&to=80')
    vi.unstubAllGlobals()
  })
})

describe('apiUpload 信封', () => {
  it('POST 原始 Blob（无 content-type）；ok → value；error → ApiClientError；非 JSON → NetworkError', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            value: { bookKey: 'b', title: '书', sourceId: LOCAL_SOURCE_ID, chapterCount: 12, encoding: 'utf-8' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const body = new Blob(['正文'])
    await expect(apiUpload('local/import?name=a.txt', body)).resolves.toMatchObject({
      bookKey: 'b',
      title: '书',
      sourceId: LOCAL_SOURCE_ID,
    })
    expect(fetchMock).toHaveBeenCalledWith('/novel-api/local/import?name=a.txt', { method: 'POST', body })
    vi.unstubAllGlobals()

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: { code: 'DecodeError', message: '无法识别的编码' } }), {
            status: 422,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    await expect(apiUpload('local/import?name=a.txt', body)).rejects.toMatchObject({
      name: 'ApiClientError',
      code: 'DecodeError',
      status: 422,
    })
    vi.unstubAllGlobals()

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>炸了</html>', { status: 200 })),
    )
    await expect(apiUpload('local/import?name=a.txt', body)).rejects.toMatchObject({
      name: 'ApiClientError',
      code: 'NetworkError',
    })
    vi.unstubAllGlobals()
  })
})

import { NOVEL_CSS } from '../../packages/client/src/styles.js'

describe('styles 的 token 口径', () => {
  it('不留 --ds- 形态的假名；语义 token 全在位；fallback 保留兜底', () => {
    // --dsw-alias-* 含子串 "--dsw-"，不会误命中 "--ds-"——逐名断言最稳
    for (const stale of ['--ds-border', '--ds-btn-bg', '--ds-btn-hover', '--ds-input-bg', '--ds-panel']) {
      expect(NOVEL_CSS).not.toContain(stale)
    }
    for (const real of [
      '--dsw-alias-bg-base',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-bg-layer-3',
      '--dsw-alias-border-l1',
      '--dsw-alias-border-l2',
      '--dsw-alias-border-l4',
      '--dsw-alias-interactive-bg-hover',
      '--dsw-alias-interactive-bg-active',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-label-tertiary',
      '--dsw-alias-label-primary-foreground',
      '--dsw-alias-brand-primary',
      '--dsw-alias-button-primary-fill',
      '--dsw-alias-button-primary-hover',
      '--dsw-alias-bg-skeleton',
      '--dsw-alias-interactive-bg-hover-danger',
      '--dsw-alias-state-success-primary',
      '--dsw-alias-state-error-primary',
      '--dsw-alias-state-warn-primary',
    ]) {
      expect(NOVEL_CSS, `缺 ${real}`).toContain(real)
    }
    expect(NOVEL_CSS).toContain('var(--dsw-alias-border-l2, #ffffff1f)') // fallback 保留（暗底兜底）
  })
  it('不引用冻结词表外的宿主 token（--dsw-alias-border-l 是假名；名单的家在 theme-tokens.test.ts）', () => {
    expect(NOVEL_CSS).not.toMatch(/var\(\s*--dsw-alias-border-l\s*[,)]/)
    expect(NOVEL_CSS).not.toMatch(/var\(\s*--dsw-alias-bg-layer-4\s*[,)]/)
  })
  it('视觉规则只读本地 --novel-* 局部 token（配色不在规则里散写宿主 token）', () => {
    // 只放行两个「token 层」声明块（根与 .novel-dark），其余规则体里不允许出现裸 --dsw-*
    const stripped = NOVEL_CSS.replace(/\.novel-root,\s*\[data-novel-scope\] \{[\s\S]*?\n\}/, '').replace(
      /\.novel-dark \{[\s\S]*?\n\}/,
      '',
    )
    expect(stripped).not.toContain('--dsw-')
  })
  it('命中行是 flex 行（回归钉：.novel-row 丢 display:flex 会让「＋ 加书架」掉到标题下方堆叠）', () => {
    // 这一行必须自带 display 与 align-items：缺一条整行就退化成块级堆叠，右侧按钮的 marginLeft:auto 失效
    const mOf = NOVEL_CSS.match(/\.novel-row\s*\{[^}]*\}/)
    expect(mOf, 'NOVEL_CSS 里找不到 .novel-row 规则').toBeTruthy()
    const m = must(mOf, 'NOVEL_CSS 里的 .novel-row 规则')
    expect(m[0], '.novel-row 必须是 flex 行').toContain('display: flex')
    expect(m[0]).toContain('align-items: center')
  })
  it('客户端视图源码（packages/client/src/**/*.tsx）只引用语义 token，不留 --ds- 形态的假名', async () => {
    // 按目录重排后视图散在各特性目录里：判据是「整个浏览器半的 .tsx」，不是某一个目录。
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../packages/client/src/')
    const walk = async (dir: string): Promise<string[]> => {
      const out: string[] = []
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...(await walk(full)))
        else if (entry.name.endsWith('.tsx')) out.push(full)
      }
      return out
    }
    const files = await walk(root)
    expect(files.length).toBeGreaterThan(0)
    // 逐全名断言：'--ds-border' 等全名不会误命中 '--dsw-alias-border-l'（含 '--dsw-' 前缀子串）
    for (const file of files) {
      const text = await fs.readFile(file, 'utf8')
      for (const stale of ['--ds-border', '--ds-btn-bg', '--ds-btn-hover', '--ds-input-bg', '--ds-panel']) {
        expect(text, `${path.relative(root, file)} 含 --ds- 形态的假名 ${stale}`).not.toContain(stale)
      }
    }
  })
})

describe('搜索进度百分比（搜索面的唯一算式，bits.searchPct）', () => {
  it('按源数算：满格是算出来的，被停止的轮次停在它真实走到的位置', () => {
    expect(searchPct(null)).toBe(0)
    expect(searchPct({ done: 0, total: 0 }), '空参与集（源全停用/未导入）不许显示成满格').toBe(0)
    expect(searchPct({ done: 29, total: 431 }), '进度按源数算，与是否收尾无关：29/431 不许显示满格').toBe(7)
    expect(searchPct({ done: 431, total: 431 })).toBe(100)
  })
  it('done 越过 total（跑到一半源被停用/删掉）clamp 到 100，不出现 >100 的读数', () => {
    expect(searchPct({ done: 5, total: 2 })).toBe(100)
  })
})
