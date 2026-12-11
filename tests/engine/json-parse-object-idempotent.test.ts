import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/index.js'
import type { EvalContext } from '@dsh-novel/engine/index.js'

/**
 * 回归钉子（目录面上的两个静默 bug 形态）：
 * ① JSON 页 result 按对象绑定（字段访问口径），`JSON.parse(result)` 那个对象
 *    对象 ToString 成 "[object Object]" → 运行时 SyntaxError；
 * ② 脚本形态判别若把**运行时** SyntaxError 误判成顶层 return 语法错，会回落 wrapped IIFE
 *    → 表达式脚本无 return → 完成值 undefined → 整段静默 Miss（init 脚本经 evaluate 链路取空）。
 * 口径：BOOTSTRAP 对 JSON.parse 做对象幂等 wrap，判别落在**编译期**（落点共享体 runInContextVm）。
 */
const PAGE = JSON.stringify({ code: 200, data: { articleid: 362912, articlename: '斗破苍穹' } })
const ctx = (): EvalContext => ({ html: PAGE, baseUrl: 'https://novel.cooks.tw' })

describe('JSON.parse 对象幂等 + 编译期 SyntaxError 判别', () => {
  it('JSON 页 result 是对象（字段访问形态仍工作——既定口径不动）', async () => {
    const v = await evaluate('@js:result.data.articleid', ctx(), 'detail', 'list')
    expect(v).toEqual({ kind: 'value', text: '362912' })
  })
  it('JSON.parse(result) 形态：对象幂等 wrap 后 roundtrip 成功', async () => {
    const v = await evaluate('@js:JSON.stringify(JSON.parse(result))', ctx(), 'detail', 'list')
    expect(v.kind).toBe('value')
    expect((v as { text: string }).text).toContain('362912')
  })
  it('init 脚本经 evaluate 链路取到值（不静默 Miss）', async () => {
    const INIT = `@js:\n(function(result){\n    result = JSON.parse(result);\n    const data = result.data;\n    let articleid = data.articleid;\n    cache.putMemory('articleid', articleid);\n    return data;\n})(result);`
    const v = await evaluate(INIT, ctx(), 'detail', 'list')
    expect(v.kind).toBe('value')
    expect((v as { text: string }).text).toContain('362912')
  })
  it('运行时 SyntaxError（JSON.parse 坏串）→ 如实上抛 JsSandboxError，不再静默 Miss', async () => {
    await expect(evaluate('@js:JSON.parse("{bad")', ctx(), 'detail', 'list')).rejects.toThrow()
  })
  it('顶层 return 形态仍回落 wrapped（编译期判别不误伤既有形态）', async () => {
    const v = await evaluate('@js:if (result) { return "ret-ok"; }', ctx(), 'detail', 'list')
    expect(v).toEqual({ kind: 'value', text: 'ret-ok' })
  })
})

/**
 * 两条路同口径：worker 路不许靠「捕获到 SyntaxError 就重跑 wrapped」判别形态。
 * 改这里注意：运行时 SyntaxError 时脚本已经跑过一遍（ajax 已发出去），重跑 = 站点两趟 +
 * 非幂等写入两遍；若第二遍恰好不抛，wrapped 形态无 return → 完成值 undefined → **静默 Miss**
 * ——本仓定的最高罪（空结果冒充失败）。fetch 计数自证真走了 worker 那条路。
 */
/** 走 worker 路的上下文：fetch 计数自证真进了 worker（主线程那条路不碰 fetch）。 */
function workerCtx(counts: { fetch: number }): EvalContext {
  return {
    html: '',
    baseUrl: 'https://x.com',
    source: 'https://x.com',
    fetch: async () => {
      counts.fetch++
      return { body: 'BODY' }
    },
  }
}

describe('worker 路与主线程同口径（运行时 SyntaxError 不靠重跑判别）', () => {
  it('运行时 SyntaxError → 如实上抛，脚本只执行一遍（fetch 计数为 1）', async () => {
    const counts = { fetch: 0 }
    const run = evaluate(
      '@js:java.ajax("https://x.com/p"); JSON.parse("{bad"); "done"',
      workerCtx(counts),
      'detail',
      'list',
    )
    await expect(run).rejects.toThrow()
    expect(counts.fetch).toBe(1)
  })

  it('脚本自带状态、第二遍不抛时，也不许把首遍的运行时 SyntaxError 洗成 Miss', async () => {
    const counts = { fetch: 0 }
    const code =
      'java.ajax("https://x.com/p");' +
      ' source.put("attempt", String(Number(source.get("attempt") || "0") + 1));' +
      ' if (source.get("attempt") === "1") JSON.parse("{bad"); "done";'
    const run = evaluate('@js:' + code, workerCtx(counts), 'detail', 'list')
    await expect(run).rejects.toThrow()
    expect(counts.fetch).toBe(1)
  })

  it('worker 路的顶层 return 仍回落 wrapped，且回落不多打站点', async () => {
    const counts = { fetch: 0 }
    const v = await evaluate('@js:java.ajax("https://x.com/p"); return "ret-ok"', workerCtx(counts), 'detail', 'list')
    expect(v).toEqual({ kind: 'value', text: 'ret-ok' })
    expect(counts.fetch).toBe(1)
  })
})

describe('JSON.parse 保留自定义 toString() 对象语义（不破坏 Java 字符串 / Response / 元素包装）', () => {
  it('Packages.java.lang.String / StrResponse / Jsoup 元素 / Response 与纯对象/数组各自正确解析', async () => {
    const v = await evaluate(
      `@js:
      const js = JSON.parse(new Packages.java.lang.String('{"a":1}'));
      const sr = JSON.parse(new Packages.io.legado.app.help.http.StrResponse('https://x', '{"b":2}'));
      const el = JSON.parse(org.jsoup.Jsoup.parse('{"c":3}'));
      const plainObj = JSON.parse({ d: 4 });
      const plainArr = JSON.parse([5, 6]);
      JSON.stringify([js.a, sr.b, el.c, plainObj.d, plainArr[1]])
    `,
      ctx(),
      'detail',
      'list',
    )
    expect(v).toEqual({ kind: 'value', text: '[1,2,3,4,6]' })
  })

  it('java.get 返回的 Response 对象过 JSON.parse 走 body 字符串，不序列化内部 __host 壳', async () => {
    const v = await evaluate(
      `@js:
      const resp = java.get('https://x.com/api', {});
      const data = JSON.parse(resp);
      data.title
    `,
      {
        html: '',
        baseUrl: 'https://x.com',
        fetchGet: async () => ({
          url: 'https://x.com/api',
          statusCode: 200,
          statusMessage: 'OK',
          headers: {},
          body: '{"title":"测试书"}',
          contentType: 'application/json',
          charset: 'utf-8',
          cookies: {},
        }),
      },
      'detail',
      'list',
    )
    expect(v).toEqual({ kind: 'value', text: '测试书' })
  })
})
