import { CAPABILITY_PATCH_KEYS } from '@dsh-novel/shared/wire.js'
import type { SourceCapabilities, SourceCapabilityPatch } from '@dsh-novel/shared/wire.js'
import type { NovelSource } from '../types.js'

/**
 * 书源能力表的**唯一叶子**：默认值、收敛、grant/revoke 合并都住这里，不 import 任何出站/沙箱模块
 * （`source-request` / `source-eval` 反向读本模块，反过来会成值环）。
 *
 * 默认值是「最小必要 + 高危拒绝」：私网、WebView、文件系统默认拒绝；同站 Cookie 保留（登录态是
 * 书源功能的前提）。用户授予只走 `POST sources/:id/capabilities`，不混进普通编辑/导入路径。
 */

/** 键集与 patch 形状的唯一主人是 wire（客户端 inline 那份也要用）；这里只转出类型，保住服务侧 import 路径。 */
export type { SourceCapabilities, SourceCapabilityPatch } from '@dsh-novel/shared/wire.js'

/** JS 预算的边界（毫秒）：低于 1s 等于把正常源判死，高于 2min 等于没有超时。 */
export const MIN_CPU_MS = 1_000
export const MAX_CPU_MS = 120_000
/** 源运行时 worker 的堆预算边界（MB）。 */
export const MIN_MEMORY_MB = 64
export const MAX_MEMORY_MB = 2_048
/** 默认 JS 预算与 `source-eval.DEFAULT_JS_BUDGET_MS` 同一读数（钉子用例对读两处，防两处各写一个数）。 */
export const DEFAULT_CPU_MS = 15_000
export const DEFAULT_MEMORY_MB = 256

/** 默认能力表：一份冻结的字面量。要改一律经 grant/revoke 产出新对象，不在调用点就地改。 */
export const DEFAULT_CAPABILITIES: SourceCapabilities = Object.freeze({
  net: 'public',
  cookie: 'site',
  webview: false,
  cpuMs: DEFAULT_CPU_MS,
  memoryMb: DEFAULT_MEMORY_MB,
  filesystem: 'none',
})

/** 闭区间整数判定：越界/非整数/NaN/Infinity 一律回落默认（读侧 fail-closed，不把坏值当预算）。 */
function budgetOf(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return fallback
  return v
}

/**
 * 盘上旧数据/手改 JSON 的收敛：认不出的值回落**最保守**那一档，不抛（加载期抛会把整个插件拒在门外）。
 * 写口另走 `readBodies.sourceCapabilities`：非法值在那里 400，不静默改写成默认。
 */
export function normalizeCapabilities(raw: unknown): SourceCapabilities {
  const obj = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    net: obj.net === 'private' ? 'private' : 'public',
    cookie: obj.cookie === 'none' ? 'none' : 'site',
    webview: obj.webview === true,
    cpuMs: budgetOf(obj.cpuMs, MIN_CPU_MS, MAX_CPU_MS, DEFAULT_CPU_MS),
    memoryMb: budgetOf(obj.memoryMb, MIN_MEMORY_MB, MAX_MEMORY_MB, DEFAULT_MEMORY_MB),
    // 能力未实现前只有 none 一格：给别的值也当拒绝，不假装支持。
    filesystem: 'none',
  }
}

/** 源上的能力表读口：缺字段的存量源读成默认。 */
export function capabilitiesOf(source: Pick<NovelSource, 'capabilities'>): SourceCapabilities {
  return normalizeCapabilities(source.capabilities)
}

/**
 * grant/revoke 的唯一合并口：只改 patch 里**在场**的键，其余沿用当前值；结果仍过一遍收敛
 * （patch 里的非法值回落默认，不会把授权升级成意外值）。返回新对象，不改入参。
 */
export function applyCapabilityPatch(current: SourceCapabilities, patch: SourceCapabilityPatch): SourceCapabilities {
  const next: Record<string, unknown> = { ...current }
  for (const key of CAPABILITY_PATCH_KEYS) {
    const v = patch[key]
    if (v !== undefined) next[key] = v
  }
  return normalizeCapabilities(next)
}
