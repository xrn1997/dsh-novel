import { describe, expect, it } from 'vitest'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { evalJs, resetSourceRuntimeStats, sourceRuntimeStats, withSourceRuntime } from '@dsh-novel/engine/js-sandbox.js'
import type { EngineValue, EvalContext } from '@dsh-novel/engine/types.js'

/**
 * `DSH_EVENT_LOOP=1`：20 源并发搜索形态下的事件循环读数（p99 延迟 + 最长长任务）。
 *
 * 门同时钉住验收阈值（p99 < 50ms、最长长任务 < 100ms）与「读数确实是量出来的」；原始读数写在本文件末尾，
 * 供改动前后对照（`AGENTS.md` 的第四步验收）。
 * 两段负载分开量：
 * - **A 脚本出站**：20 源按 `searchParallel` 分批，每源一个源操作帧，串里的 `java.ajax` 共用一枚 worker。
 * - **B CPU 密集**：每段脚本一个源操作帧，主线程只做调度——长任务应落在 worker，不落在事件循环。
 *
 * 读数写在本文件末尾的注释里（读数的家按仓规在测试注释，不抄进文档正文）。
 */

const SOURCES = 20
const EVALS_PER_SOURCE = 12
const CPU_ROUNDS = 4
/** 与 `DEFAULT_SEARCH_PARALLEL` 同值；门不 import config，改那边时同步这枚常量。 */
const PARALLEL = 5

const ctxOf = (): EvalContext => ({
  baseUrl: 'https://m.example.com/read/1',
  source: 'https://m.example.com',
  vars: {},
  fetch: async () => ({ body: 'ok', contentType: 'text/html' }),
})

interface Reading {
  p50Ms: number
  p99Ms: number
  maxMs: number
  /** 单次求值的最长墙钟（主线程被一次 vm 执行占住的上界；同步负载靠它量，直方图只作旁证） */
  maxEvalMs: number
  evals: number
  failures: number
}

/** 事件循环采样：monitorEventLoopDelay 的量是宏任务延迟直方图；单次求值墙钟另量（同步负载的阻塞上界）。 */
async function measure(
  workload: () => Promise<{ evals: number; failures: number; maxEvalMs: number }>,
): Promise<Reading> {
  const histogram = monitorEventLoopDelay({ resolution: 5 })
  histogram.enable()
  try {
    const { evals, failures, maxEvalMs } = await workload()
    return {
      p50Ms: histogram.percentile(50) / 1e6,
      p99Ms: histogram.percentile(99) / 1e6,
      maxMs: histogram.max / 1e6,
      maxEvalMs,
      evals,
      failures,
    }
  } finally {
    histogram.disable()
  }
}

/** 跑一次求值并记墙钟：同步脚本的阻塞时间主要落在这一格。 */
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now()
  const value = await fn()
  return { value, ms: performance.now() - started }
}

function valueOf(v: EngineValue): string {
  return v.kind === 'value' ? v.text : v.kind
}

describe.skipIf(process.env.DSH_EVENT_LOOP !== '1')('事件循环读数（20 源并发）', () => {
  it('A 脚本出站：20 源并发，每源一串 java.ajax 求值', async () => {
    resetSourceRuntimeStats()
    const reading = await measure(async () => {
      let evals = 0
      let failures = 0
      let maxEvalMs = 0
      // 与生产同形：20 源按 searchParallel（缺省 5）分批并发，每源一个操作帧。
      for (let start = 0; start < SOURCES; start += PARALLEL) {
        await Promise.all(
          Array.from({ length: PARALLEL }, async (_, k) => {
            const si = start + k
            // 一次单源搜索 = 一个源操作帧，串里的 12 次求值共用同一枚 worker。
            await withSourceRuntime(async () => {
              for (let i = 0; i < EVALS_PER_SOURCE; i++) {
                const { value: out, ms } = await timed(() =>
                  evalJs({
                    code: `var b = java.ajax("https://m.example.com/s${si}/${i}"); return b + ":" + ${i}`,
                    host: { result: '', baseUrl: 'https://m.example.com', source: 'https://m.example.com' },
                    ctx: ctxOf(),
                    loc: { segmentIndex: 0, segmentRaw: '@js:event-loop' },
                    facet: 'rule',
                  }),
                )
                evals += 1
                maxEvalMs = Math.max(maxEvalMs, ms)
                const text = valueOf(out.value)
                if (!text.startsWith('ok:')) failures += 1
              }
            })
          }),
        )
      }
      return { evals, failures, maxEvalMs }
    })
    console.log('EVENT_LOOP_A', JSON.stringify(reading))
    const stats = sourceRuntimeStats()
    console.log('EVENT_LOOP_WORKERS', JSON.stringify(stats))
    expect(reading.evals).toBe(SOURCES * EVALS_PER_SOURCE)
    expect(reading.failures).toBe(0)
    // per-source-operation：worker 创建数与源操作数同阶，不随 evalJs 次数线性增长。
    expect(stats.workersCreated).toBeLessThanOrEqual(SOURCES)
    // 第四步验收：20 源并发下事件循环 p99 < 50ms、无 >100ms 长任务。
    expect(reading.p99Ms).toBeLessThan(50)
    expect(reading.maxMs).toBeLessThan(100)
  }, 300_000)

  it('B 主线程计算：CPU 密集脚本并发（量长任务）', async () => {
    const reading = await measure(async () => {
      let evals = 0
      let failures = 0
      let maxEvalMs = 0
      await Promise.all(
        Array.from({ length: CPU_ROUNDS }, async (_, i) => {
          const { value: out, ms } = await timed(() =>
            withSourceRuntime(() =>
              evalJs({
                code: `let s = 0; for (let i = 0; i < 8e6; i++) s += i; return "done:" + ${i} + ":" + (s > 0)`,
                host: { result: '', baseUrl: 'https://m.example.com', source: 'https://m.example.com' },
                ctx: ctxOf(),
                loc: { segmentIndex: 0, segmentRaw: '@js:event-loop-cpu' },
                facet: 'rule',
              }),
            ),
          )
          evals += 1
          maxEvalMs = Math.max(maxEvalMs, ms)
          const text = valueOf(out.value)
          if (!text.startsWith('done:')) failures += 1
        }),
      )
      return { evals, failures, maxEvalMs }
    })
    console.log('EVENT_LOOP_B', JSON.stringify(reading))
    expect(reading.evals).toBe(CPU_ROUNDS)
    expect(reading.failures).toBe(0)
    // 墙钟仍 >10ms（工作确实做了），但它落在 worker：主线程事件循环 p99 应远低于 50ms。
    expect(reading.maxEvalMs).toBeGreaterThan(10)
    expect(reading.p99Ms).toBeLessThan(50)
  }, 300_000)
})

/*
 * 读数（2026-12-10，本机 Node 26 / Linux，同一份语料：20 源 × 12 次 java.ajax + 4 段 8e6 次循环）：
 * - 改动前（per-eval worker）：A p50 ≈ 7.7–12.5ms、p99 ≈ 313–433ms、单次求值最长 ≈ 536ms，240 次 = 240 枚 worker；
 *   B 单次墙钟 ≈ 193ms，且同步 vm 独占主线程。
 * - 改动后（per-source-operation，20 源按 5 路分批）：A p50 ≈ 5.5ms、p99 ≈ 11.5ms、max ≈ 14.8ms、worker 20 枚；
 *   B 事件循环 p99 ≈ 5.9ms、单次墙钟 ≈ 145ms（工作落在 worker）。
 * 门只钉 p99 < 50ms 与 max < 100ms；具体数字是本机读数，换机器以门为准。
 */
