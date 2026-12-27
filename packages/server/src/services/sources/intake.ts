import { setImmediate } from 'node:timers/promises'
import { normalizeSource } from './normalize.js'
import type { NormalizeIssue } from './normalize.js'
import type { SourceRegistry } from './sources.js'
import type { NovelSource } from '../types.js'

/**
 * 源入库（intake）：「书源进入系统」规则的唯一实现——
 * normalize → 批内去重（留首条）→ 按址去重（同 baseUrl 只留一条，
 * 已有 verified 优先保留；无可用者 → 新条替换 preferred，复用旧 id，清同键脏数据）。
 *
 * 规则只住这里：后台导入任务（import-job.runImport）与同步 importOne（工具面）
 * 都必须经本模块去重；任一路自己入库会让同一 baseUrl 重复入库，入库规则只剩半套。
 * 批 = 一个 SourceIntake 实例的生命周期：批次只记已接纳的地址，库内现状由每条串行编辑裁定。
 */

/** 去重键：trim + 去尾部斜杠——不改大小写（站点地址区分路径大小写，魔改会误判） */
export function dedupKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

/** 入库裁决（唯一判定输出）：调用方（任务计数 / 工具投影）只做呈现映射，不再各自判去重 */
export type IntakeDecision =
  | { kind: 'failed'; name: string; missing: NormalizeIssue[]; warnings: NormalizeIssue[] }
  | { kind: 'added'; source: NovelSource; warnings: NormalizeIssue[] }
  | { kind: 'replaced'; source: NovelSource; clearedRest: number; warnings: NormalizeIssue[] }
  | {
      kind: 'skipped'
      reason: 'batch' | 'verified'
      name: string
      existing: NovelSource | null
      warnings: NormalizeIssue[]
    }

export class SourceIntake {
  private sliceStart = performance.now()
  /** 批内已落键：批内重复留首条（不与「库内已有」的替换语义混用） */
  private readonly batchKeys = new Set<string>()
  private readonly registry: SourceRegistry

  constructor(registry: SourceRegistry) {
    this.registry = registry
  }

  /** 单条入库：裁决 + 落库一步完成（failed/skipped 不动库；added/replaced 经 registry.edit 合并落盘） */
  async intake(raw: unknown): Promise<IntakeDecision> {
    // 先同步登记本次编辑，保证并发导入同址时仍按发起顺序裁定。长批次在两条之间让出事件循环。
    try {
      return await this.accept(raw)
    } finally {
      if (performance.now() - this.sliceStart >= 8) {
        await setImmediate()
        this.sliceStart = performance.now()
      }
    }
  }

  private accept(raw: unknown): IntakeDecision | Promise<IntakeDecision> {
    const result = normalizeSource(raw)
    const source = result.source
    if (!result.ok || source === undefined) {
      return { kind: 'failed', name: rawName(raw), missing: result.missing, warnings: result.warnings }
    }
    const name = source.name
    const key = dedupKey(source.baseUrl)
    const warnings = result.warnings
    return this.registry.edit<IntakeDecision>(
      (tx) => {
        const existing = tx.atAddress(source.baseUrl)
        const head = existing[0]
        const verified = existing.find((s) => s.status === 'verified')
        if (this.batchKeys.has(key)) {
          return { kind: 'skipped', reason: 'batch', name, existing: verified ?? head ?? null, warnings }
        }
        if (head === undefined) return { kind: 'added', source: tx.add(result), warnings }
        if (verified !== undefined) return { kind: 'skipped', reason: 'verified', name, existing: verified, warnings }
        const replaced = tx.replace(head.id, result)
        const rest = existing.slice(1).map((s) => s.id)
        if (rest.length > 0) tx.removeAll(rest)
        return { kind: 'replaced', source: replaced, clearedRest: rest.length, warnings }
      },
      {
        skipUnchanged: true,
        batchAdditions: this.batchKeys.size > 0,
        // 只在接纳后占键，验证通过的已有源也算。下一条同址可能已经排队，不能等 edit 返回后再登记。
        onCommit: () => {
          this.batchKeys.add(key)
        },
      },
    )
  }
}

/** 归一化前的名称兜底（同步/任务两条路必须共用这一份，否则口径会分叉） */
function rawName(item: unknown): string {
  const r = item as Record<string, unknown> | null
  return typeof r?.bookSourceName === 'string' && r.bookSourceName !== '' ? r.bookSourceName : '(未命名)'
}
