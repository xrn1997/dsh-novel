import { describe, expect, it, vi } from 'vitest'
import {
  MAX_REPLY_CHARS,
  normalizeDirectorLlm,
  readDirectorModels,
  type DirectorLlmStreamRequest,
} from '@dsh-novel/server/services/tts/director/llm-bridge.js'

/**
 * 宿主 `llm` 是**可选**服务，桥只认发布物里的真实面
 * （`@deepseek-ai/dsh-llm` 0.2.2-rc.5：`LlmRuntime.stream(GenerateOptions)`），
 * 另外收一个极窄的 `complete(prompt, { signal })` 注入面供测试与替身使用。
 * 路由由用户显式选择后传入，桥**不**从 `listProviders()` 的第一条推断；缺席 / 形状不认识 /
 * 没选路由一律「不可用」，绝不把插件挂载拖炸。
 */

const ROUTE = { provider: 'deepseek', model: 'deepseek-chat' }

function signal(): AbortSignal {
  return new AbortController().signal
}

describe('normalizeDirectorLlm：缺席即不可用', () => {
  it('null / undefined / 原始值 / 空对象都回 undefined', () => {
    const values: unknown[] = [null, undefined, 42, 'llm', {}, []]
    values.forEach((value, index) => {
      expect(normalizeDirectorLlm(value, ROUTE), `case ${index}`).toBeUndefined()
    })
  })

  it('只有未知方法（没有 complete / stream）也回 undefined', () => {
    expect(normalizeDirectorLlm({ chat: () => 'hi', generate: () => 'hi' }, ROUTE)).toBeUndefined()
  })

  it('只有 stream 但没选路由 / 路由留白 → undefined（绝不用注册顺序补空）', async () => {
    const service = {
      listProviders: () => [{ id: 'deepseek' }],
      stream: async function* () {
        yield { type: 'text-delta', index: 0, text: 'x' }
      },
    }
    expect(normalizeDirectorLlm(service)).toBeUndefined()
    expect(normalizeDirectorLlm(service, { provider: ' ', model: 'm' })).toBeUndefined()
    expect(normalizeDirectorLlm(service, { provider: 'p', model: '' })).toBeUndefined()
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
    await expect(client?.complete('prompt-body', { signal: controller.signal })).resolves.toBe('{"fragmentPatches":[]}')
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

  it('显式路由在场时 complete 替身不再接管：外送对象仍由两格决定', async () => {
    const complete = vi.fn(async () => '{"fragmentPatches":[]}')
    const client = normalizeDirectorLlm(
      {
        complete,
        stream: async function* () {
          yield { type: 'text-delta', index: 0, text: '{"fragmentPatches":[]}' }
        },
      },
      ROUTE,
    )
    expect(client?.route).toBe('stream')
    await expect(client?.complete('p', { signal: signal() })).resolves.toBe('{"fragmentPatches":[]}')
    expect(complete).not.toHaveBeenCalled()
  })
})

describe('宿主 stream 面（真实 LlmRuntime 签名）', () => {
  it('按显式 route 组 GenerateOptions，并拼 text-delta', async () => {
    const requests: DirectorLlmStreamRequest[] = []
    const client = normalizeDirectorLlm(
      {
        stream: async function* (options: DirectorLlmStreamRequest) {
          requests.push(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '{"fragment' }
          yield { type: 'text-delta', index: 0, text: 'Patches":[]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      ROUTE,
    )
    await expect(client?.complete('导演 prompt', { signal: signal() })).resolves.toBe('{"fragmentPatches":[]}')
    expect(requests).toHaveLength(1)
    const request = requests[0]
    expect(request?.provider).toBe('deepseek')
    expect(request?.model).toBe('deepseek-chat')
    expect(request?.signal).toBeInstanceOf(AbortSignal)
    expect(request?.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '导演 prompt' }] }])
  })

  it('route 两端先 trim 再发（配置里的尾随空白不改路由身份）', async () => {
    const requests: DirectorLlmStreamRequest[] = []
    const client = normalizeDirectorLlm(
      {
        stream: async function* (options: DirectorLlmStreamRequest) {
          requests.push(options)
          yield { type: 'text-delta', index: 0, text: 'ok' }
        },
      },
      { provider: ' p ', model: ' m ' },
    )
    await expect(client?.complete('p', { signal: signal() })).resolves.toBe('ok')
    expect(requests[0]?.provider).toBe('p')
    expect(requests[0]?.model).toBe('m')
  })

  it('回执超过量纲上限 → 拒绝，不把无界文本累进进程', async () => {
    const client = normalizeDirectorLlm(
      {
        stream: async function* () {
          yield { type: 'text-delta', index: 0, text: 'x'.repeat(MAX_REPLY_CHARS + 1) }
        },
      },
      ROUTE,
    )
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow(/超长/u)
  })

  it('终止块 reason.kind = error / aborted 时拒绝并带原因', async () => {
    const failed = normalizeDirectorLlm(
      {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 500' } } }
        },
      },
      ROUTE,
    )
    await expect(failed?.complete('p', { signal: signal() })).rejects.toThrow(/upstream 500/u)
    const aborted = normalizeDirectorLlm(
      {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'canceled' } } }
        },
      },
      ROUTE,
    )
    await expect(aborted?.complete('p', { signal: signal() })).rejects.toThrow(/aborted|canceled/iu)
  })

  it('已 abort 的 signal 不启动宿主调用', async () => {
    let started = 0
    const client = normalizeDirectorLlm(
      {
        stream: async function* () {
          started += 1
          yield { type: 'text-delta', index: 0, text: 'x' }
        },
      },
      ROUTE,
    )
    const controller = new AbortController()
    controller.abort()
    await expect(client?.complete('p', { signal: controller.signal })).rejects.toThrow(/已取消|abort/iu)
    expect(started).toBe(0)
  })

  it('stream 返回非 async iterable → 拒绝（形状不认识，不猜）', async () => {
    const client = normalizeDirectorLlm(
      {
        stream: () => Promise.resolve('not iterable'),
      },
      ROUTE,
    )
    await expect(client?.complete('p', { signal: signal() })).rejects.toThrow(/async iterable/u)
  })
})

describe('readDirectorModels：配置页下拉的读面', () => {
  it('服务缺席 / 形状不认识 → available:false（不是空目录）', async () => {
    for (const value of [null, undefined, 42, {}, []]) {
      await expect(readDirectorModels(value, signal())).resolves.toEqual({
        available: false,
        providers: [],
        failedProviders: 0,
      })
    }
  })

  it('按注册顺序列服务商与模型，保留显示名并去重', async () => {
    const catalog = await readDirectorModels(
      {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'deepseek' }, { id: 'local' }],
        listModels: (provider: string) =>
          Promise.resolve(
            provider === 'deepseek'
              ? [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }]
              : [{ id: 'qwen4-35b-a3b' }],
          ),
      },
      signal(),
    )
    expect(catalog).toEqual({
      available: true,
      failedProviders: 0,
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner' }],
        },
        { id: 'local', models: [{ id: 'qwen4-35b-a3b' }] },
      ],
    })
  })

  it('失败半径按服务商剪：一家 listModels 抛错只少这一家，其余照常列出', async () => {
    const catalog = await readDirectorModels(
      {
        listProviders: () => [{ id: 'ok' }, { id: 'broken' }],
        listModels: (provider: string) => {
          if (provider === 'broken') return Promise.reject(new Error('network down'))
          return Promise.resolve([{ id: 'm1' }])
        },
      },
      signal(),
    )
    expect(catalog.available).toBe(true)
    expect(catalog.failedProviders).toBe(1)
    expect(catalog.providers.map((provider) => provider.id)).toEqual(['ok'])
  })

  it('已 abort 的 signal 在遍历服务商前就拒绝', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      readDirectorModels(
        {
          listProviders: () => [{ id: 'p' }],
          listModels: () => Promise.resolve([{ id: 'm' }]),
        },
        controller.signal,
      ),
    ).rejects.toThrow(/已取消|abort/iu)
  })
})
