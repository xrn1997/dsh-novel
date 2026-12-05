import { describe, expect, it } from 'vitest'
import {
  MAX_REPLY_CHARS,
  normalizeDirectorLlm,
  type DirectorLlmStreamRequest,
} from '../../../../src/services/tts/director/llm-bridge.js'

/**
 * Task 2 的机器面：宿主 `llm` 是**可选**服务，桥只认发布物里的真实面
 * （`@deepseek-ai/dsh-llm` 0.2.2-rc.5：`LlmRuntime.stream(GenerateOptions)`），
 * 另外收一个极窄的 `complete(prompt, { signal })` 注入面供测试与替身使用。
 * 缺席 / 形状不认识 / 返回非字符串一律「不可用」，绝不把插件挂载拖炸。
 */

function signal(): AbortSignal {
  return new AbortController().signal
}

describe('normalizeDirectorLlm：缺席即不可用', () => {
  it('null / undefined / 原始值 / 空对象都回 undefined', () => {
    const values: unknown[] = [null, undefined, 42, 'llm', {}, []]
    values.forEach((value, index) => {
      expect(normalizeDirectorLlm(value), `case ${index}`).toBeUndefined()
    })
  })

  it('只有未知方法（没有 complete / stream）也回 undefined', () => {
    expect(normalizeDirectorLlm({ chat: () => 'hi', generate: () => 'hi' })).toBeUndefined()
  })
})

describe('complete 注入面', () => {
  it('把 prompt 与 signal 原样交给替身，并回它的字符串', async () => {
    const calls: { prompt: string; signal: AbortSignal }[] = []
    const client = normalizeDirectorLlm({
      complete: (prompt: string, opts: { signal: AbortSignal }) => {
        calls.push({ prompt, signal: opts.signal })
        return Promise.resolve('{"fragmentPatches":[]}')
      },
    })
    const controller = new AbortController()
    await expect(client?.complete('prompt-body', { signal: controller.signal }))
      .resolves.toBe('{"fragmentPatches":[]}')
    expect(calls).toEqual([{ prompt: 'prompt-body', signal: controller.signal }])
  })

  it('返回非字符串 / 空白串按不可用抛出（插件据此 100% 回退规则版）', async () => {
    const nonString = normalizeDirectorLlm({ complete: () => Promise.resolve({ text: 'x' }) })
    await expect(nonString?.complete('p', { signal: signal() })).rejects.toThrow(/非字符串/u)
    const blank = normalizeDirectorLlm({ complete: () => Promise.resolve('   ') })
    await expect(blank?.complete('p', { signal: signal() })).rejects.toThrow(/空/u)
  })

  it('替身抛错原样传播（收口归调用方，桥不吞异常）', async () => {
    const client = normalizeDirectorLlm({ complete: () => Promise.reject(new Error('boom')) })
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow('boom')
  })
})

describe('宿主 stream 面（真实 LlmRuntime 签名）', () => {
  it('先从 listProviders/listModels 解析路由，再按 GenerateOptions 组请求并拼 text-delta', async () => {
    const requests: DirectorLlmStreamRequest[] = []
    const client = normalizeDirectorLlm({
      listProviders: () => [{ id: 'deepseek' }, { id: 'other' }],
      listModels: (provider: string) => Promise.resolve(
        provider === 'deepseek' ? [{ id: 'deepseek-chat' }] : [{ id: 'other-model' }],
      ),
      stream: async function* (options: DirectorLlmStreamRequest) {
        requests.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '{"fragment' }
        yield { type: 'text-delta', index: 0, text: 'Patches":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    await expect(client?.complete('导演 prompt', { signal: signal() })).resolves.toBe('{"fragmentPatches":[]}')
    expect(requests).toHaveLength(1)
    const request = requests[0]
    expect(request?.provider).toBe('deepseek')
    expect(request?.model).toBe('deepseek-chat')
    expect(request?.signal).toBeInstanceOf(AbortSignal)
    expect(request?.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '导演 prompt' }] },
    ])
  })

  it('回执超过量纲上限 → 拒绝，不把无界文本累进进程', async () => {
    const client = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: async function* () {
        yield { type: 'text-delta', index: 0, text: 'x'.repeat(MAX_REPLY_CHARS + 1) }
      },
    })
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow(/超长/u)
  })

  it('stream 缺席但服务上带 provider/model 字符串时也可用', async () => {
    const client = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: async function* (options: DirectorLlmStreamRequest) {
        expect(options.provider).toBe('p')
        expect(options.model).toBe('m')
        yield { type: 'text-delta', index: 0, text: 'ok' }
      },
    })
    await expect(client?.complete('p', { signal: signal() })).resolves.toBe('ok')
  })

  it('找不到 provider/model 路由 → 拒绝，而不是拿空路由硬调', async () => {
    const client = normalizeDirectorLlm({
      listProviders: () => [],
      stream: async function* () { yield { type: 'text-delta', index: 0, text: 'never' } },
    })
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow(/provider\/model/u)
  })

  it('终止块 reason.kind = error / aborted 时拒绝并带原因', async () => {
    const failed = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 500' } } }
      },
    })
    await expect(failed?.complete('p', { signal: signal() })).rejects.toThrow(/upstream 500/u)
    const aborted = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'canceled' } } }
      },
    })
    await expect(aborted?.complete('p', { signal: signal() })).rejects.toThrow(/aborted|canceled/iu)
  })

  it('已 abort 的 signal 不启动宿主调用', async () => {
    let started = 0
    const client = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: async function* () {
        started += 1
        yield { type: 'text-delta', index: 0, text: 'x' }
      },
    })
    const controller = new AbortController()
    controller.abort()
    await expect(client?.complete('p', { signal: controller.signal })).rejects.toThrow(/已取消|abort/iu)
    expect(started).toBe(0)
  })

  it('stream 返回非 async iterable → 拒绝（形状不认识，不猜）', async () => {
    const client = normalizeDirectorLlm({
      provider: 'p', model: 'm',
      stream: () => Promise.resolve('not iterable'),
    })
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow(/async iterable/u)
  })
})