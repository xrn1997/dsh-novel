import { describe, expect, it } from 'vitest'
import { evalJs, resetSourceRuntimeStats, sourceRuntimeStats, withSourceRuntime } from '@dsh-novel/engine/js-sandbox.js'
import { RuntimeWorkerError, SourceRuntimeFrame, nestHostCall } from '@dsh-novel/engine/source-runtime.js'
import type { EvalContext } from '@dsh-novel/engine/types.js'

const ctxOf = (over: Partial<EvalContext> = {}): EvalContext => ({
  baseUrl: 'https://m.example.com/read/1',
  source: 'https://m.example.com',
  vars: {},
  fetch: async () => ({ body: 'ok', contentType: 'text/html' }),
  ...over,
})

const run = (code: string, over: Partial<EvalContext> = {}) =>
  evalJs({
    code,
    host: { result: '', baseUrl: 'https://m.example.com', source: 'https://m.example.com' },
    ctx: ctxOf(over),
    loc: { segmentIndex: 0, segmentRaw: '@js:runtime' },
    facet: 'rule',
  })

const textOf = (v: Awaited<ReturnType<typeof run>>): string =>
  v.value.kind === 'value' ? v.value.text : `<${v.value.kind}>`

describe('源运行时：per-source-operation 复用', () => {
  it('同一帧内的多次求值只起一枚 worker，且每次是新 context（全局不泄漏）', async () => {
    resetSourceRuntimeStats()
    await withSourceRuntime(async () => {
      expect(textOf(await run('1 + 1'))).toBe('2')
      expect(textOf(await run('globalThis.__leak = 7; "set"'))).toBe('set')
      expect(textOf(await run('typeof globalThis.__leak'))).toBe('undefined')
      expect(textOf(await run('2 + 2'))).toBe('4')
    })
    expect(sourceRuntimeStats().workersCreated).toBe(1)
  })

  it('不同源操作各起各的 worker（不跨操作复用）', async () => {
    resetSourceRuntimeStats()
    await withSourceRuntime(() => run('1'))
    await withSourceRuntime(() => run('2'))
    expect(sourceRuntimeStats().workersCreated).toBe(2)
  })

  it('帧 dispose 后迟到求值直接拒绝，不再起 worker（帧没有复活路径）', async () => {
    resetSourceRuntimeStats()
    const frame = new SourceRuntimeFrame(undefined)
    frame.dispose()
    const err = await frame
      .run(
        { bootstrap: '', init: '', code: '1', wrapped: 'return 1', jsLib: '', timeout: 100, scriptForm: false },
        () => '{}',
      )
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RuntimeWorkerError)
    expect(sourceRuntimeStats().workersCreated).toBe(0)
  })

  it('嵌套动词复用外层帧（不在同一操作里再起一枚）', async () => {
    resetSourceRuntimeStats()
    await withSourceRuntime(async () => {
      await run('1')
      await withSourceRuntime(() => run('2'))
    })
    expect(sourceRuntimeStats().workersCreated).toBe(1)
  })

  it('宿主回调重入：depth>0 时不再派回阻塞中的 worker（java.ajax 走一次性路径）', async () => {
    resetSourceRuntimeStats()
    await withSourceRuntime(async () => {
      await run('1')
      const nested = await nestHostCall(() => run('java.ajax("https://m.example.com/x").length'))
      expect(textOf(nested)).toBe('2')
    })
    // 只计帧内 worker；重入走的一次性 worker 不在「源运行时」读数里（用完即弃）。
    expect(sourceRuntimeStats().workersCreated).toBe(1)
  })

  it('超时只废当前求值：换新 worker 后同操作后续字段仍可执行', async () => {
    resetSourceRuntimeStats()
    const err = await withSourceRuntime(async () => {
      const first = await run('while (true) {}', { jsTimeoutMs: 80 }).then(
        () => null,
        (e: unknown) => e,
      )
      expect((first as Error).message).toContain('脚本超时')
      return run('3 + 3', { jsTimeoutMs: 1_000 })
    })
    expect(textOf(err)).toBe('6')
    // 同步死循环被 worker 内的 vm timeout 杀掉，worker 本身还活着；后续求值复用同一枚、新 context。
    expect(sourceRuntimeStats().workersCreated).toBe(1)
  })

  it('日志仍随本次求值回传（console.log 过宿主桥）', async () => {
    const out = await withSourceRuntime(() => run('console.log("从worker里打一行"); return "ok"'))
    expect(out.logs).toContain('从worker里打一行')
    expect(textOf(out)).toBe('ok')
  })

  it('坏 jsLib 语法只让本求值编译失败：worker 不崩，同配置后续继续失败，换好 jsLib 即恢复', async () => {
    resetSourceRuntimeStats()
    const frame = new SourceRuntimeFrame(undefined)
    try {
      const job = {
        bootstrap: '',
        init: '',
        code: '"ok"',
        wrapped: 'return "ok"',
        jsLib: 'function (',
        timeout: 1_000,
        scriptForm: true,
      }
      const bad = await frame.run(job, () => '{}')
      expect(bad.ok, '坏 jsLib 走 job 失败回执，不是 worker 崩溃').toBe(false)
      expect(bad.phase, '坏 jsLib 保留 phase 标记以映射到 jsLib 前缀').toBe('jsLib')
      expect(bad.message).toBeTruthy() // 编译期 SyntaxError 的原文（不凭类名，跨 realm）
      const badAgain = await frame.run(job, () => '{}') // 同文本不再重传：worker 仍须按同一错误失败
      expect(badAgain.ok).toBe(false)
      expect(badAgain.phase).toBe('jsLib')
      const badBootstrap = await frame.run({ ...job, bootstrap: 'function (', jsLib: '' }, () => '{}')
      expect(badBootstrap.ok).toBe(false)
      expect(badBootstrap.phase).toBe('bootstrap')
      expect(sourceRuntimeStats().workersCreated, '编译期错误都没有重建 worker').toBe(1)
      const fixed = await frame.run({ ...job, bootstrap: '', jsLib: 'function lib() { return 1 }' }, () => '{}')
      expect(fixed.ok).toBe(true)
    } finally {
      frame.dispose()
    }
  })
})
