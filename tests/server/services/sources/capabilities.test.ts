import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CAPABILITIES,
  DEFAULT_CPU_MS,
  DEFAULT_MEMORY_MB,
  MAX_CPU_MS,
  MAX_MEMORY_MB,
  MIN_CPU_MS,
  MIN_MEMORY_MB,
  applyCapabilityPatch,
  capabilitiesOf,
  normalizeCapabilities,
} from '@dsh-novel/server/services/sources/capabilities.js'
import { DEFAULT_JS_BUDGET_MS } from '@dsh-novel/server/services/sources/source-eval.js'
import type { NovelSource, SourceCapabilities } from '@dsh-novel/server/services/types.js'

function sourceWith(capabilities: unknown): NovelSource {
  return {
    id: 'i',
    name: 'S',
    baseUrl: 'https://s.com',
    enabled: true,
    groups: [],
    type: 'text',
    raw: {},
    rules: {} as NovelSource['rules'],
    status: 'unverified',
    importedAt: 0,
    // 存量源的字段可能整格缺席：只在真给了时才建键（exactOptionalPropertyTypes）
    ...(capabilities === undefined ? {} : { capabilities: capabilities as SourceCapabilities }),
  }
}

describe('能力表默认值：最小必要 + 高危拒绝', () => {
  it('默认拒绝私网 / WebView / 文件系统，保留同站 Cookie 与全局 JS 预算', () => {
    expect(DEFAULT_CAPABILITIES).toEqual({
      net: 'public',
      cookie: 'site',
      webview: false,
      cpuMs: DEFAULT_CPU_MS,
      memoryMb: DEFAULT_MEMORY_MB,
      filesystem: 'none',
    })
    expect(DEFAULT_CAPABILITIES.webview).toBe(false)
    expect(DEFAULT_CAPABILITIES.filesystem).toBe('none')
  })

  it('cpuMs 默认与 js 预算同一读数（两处各写一个数就会漂）', () => {
    expect(DEFAULT_CPU_MS).toBe(DEFAULT_JS_BUDGET_MS)
  })

  it('每次取默认值都是新对象：改一份不会污染下一份', () => {
    const a = normalizeCapabilities(undefined)
    a.webview = true
    expect(normalizeCapabilities(undefined).webview).toBe(false)
  })
})

describe('normalizeCapabilities：盘上旧数据 / 手改 JSON 的收敛', () => {
  it('缺键 / 非对象 → 全默认', () => {
    expect(normalizeCapabilities(undefined)).toEqual(DEFAULT_CAPABILITIES)
    expect(normalizeCapabilities(null)).toEqual(DEFAULT_CAPABILITIES)
    expect(normalizeCapabilities('x')).toEqual(DEFAULT_CAPABILITIES)
    expect(normalizeCapabilities([])).toEqual(DEFAULT_CAPABILITIES)
  })

  it('部分合法字段按最小必要合并，其余回落默认', () => {
    expect(normalizeCapabilities({ net: 'private', cookie: 'none' })).toEqual({
      ...DEFAULT_CAPABILITIES,
      net: 'private',
      cookie: 'none',
    })
  })

  it('认不出的枚举一律回落最保守值（不是放行）', () => {
    expect(normalizeCapabilities({ net: 'lan', cookie: 'all', webview: 'true', filesystem: 'read' })).toEqual({
      ...DEFAULT_CAPABILITIES,
      cookie: 'site',
    })
  })

  it('越界 / 非整数的预算回落默认，合法整数原样保留', () => {
    const bad = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5000', 1.5, MAX_CPU_MS + 1, MIN_CPU_MS - 1]
    for (const cpuMs of bad) expect(normalizeCapabilities({ cpuMs }).cpuMs, String(cpuMs)).toBe(DEFAULT_CPU_MS)
    expect(normalizeCapabilities({ cpuMs: 30_000 }).cpuMs).toBe(30_000)
    expect(normalizeCapabilities({ cpuMs: MIN_CPU_MS }).cpuMs).toBe(MIN_CPU_MS)
    expect(normalizeCapabilities({ cpuMs: MAX_CPU_MS }).cpuMs).toBe(MAX_CPU_MS)

    const badMem = [0, -8, Number.NaN, '512', 0.5, MAX_MEMORY_MB + 1, MIN_MEMORY_MB - 1]
    for (const memoryMb of badMem)
      expect(normalizeCapabilities({ memoryMb }).memoryMb, String(memoryMb)).toBe(DEFAULT_MEMORY_MB)
    expect(normalizeCapabilities({ memoryMb: 512 }).memoryMb).toBe(512)
  })

  it('filesystem 只有 none 一格：认得的其它值也拒绝（能力未实现前的 fail-closed）', () => {
    expect(normalizeCapabilities({ filesystem: 'read' }).filesystem).toBe('none')
    expect(normalizeCapabilities({ filesystem: 'none' }).filesystem).toBe('none')
  })
})

describe('capabilitiesOf：源上的持久字段', () => {
  it('缺字段的存量源读成默认', () => {
    expect(capabilitiesOf(sourceWith(undefined))).toEqual(DEFAULT_CAPABILITIES)
  })

  it('持久字段原样收敛（引用不被改写）', () => {
    const stored = { net: 'private' as const }
    const got = capabilitiesOf(sourceWith(stored))
    expect(got.net).toBe('private')
    expect(stored).toEqual({ net: 'private' })
  })
})

describe('applyCapabilityPatch：grant / revoke 只改给了的格', () => {
  it('授予私网：其余格不动', () => {
    expect(applyCapabilityPatch(DEFAULT_CAPABILITIES, { net: 'private' })).toEqual({
      ...DEFAULT_CAPABILITIES,
      net: 'private',
    })
  })

  it('撤销：回到 public / false，不删键也不留 undefined', () => {
    const granted = applyCapabilityPatch(DEFAULT_CAPABILITIES, { net: 'private', webview: true })
    const revoked = applyCapabilityPatch(granted, { net: 'public', webview: false })
    expect(revoked).toEqual(DEFAULT_CAPABILITIES)
    expect(Object.values(revoked).every((v) => v !== undefined)).toBe(true)
  })

  it('空 patch 是幂等读：结果与输入等值且是新对象', () => {
    const current = applyCapabilityPatch(DEFAULT_CAPABILITIES, { cookie: 'none' })
    const same = applyCapabilityPatch(current, {})
    expect(same).toEqual(current)
    expect(same).not.toBe(current)
  })

  it('patch 里的非法值不会把当前授权升级或降级成意外值（回落默认）', () => {
    const current = applyCapabilityPatch(DEFAULT_CAPABILITIES, { net: 'private', webview: true })
    expect(applyCapabilityPatch(current, { net: 'lan' as never }).net).toBe('public')
    expect(applyCapabilityPatch(current, { webview: 'yes' as never }).webview).toBe(false)
  })
})
