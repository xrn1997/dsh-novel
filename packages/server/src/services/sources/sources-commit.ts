/** 书源清单 `edit` 的提交段协作件：凭据投影、按条剥 auth 的落盘快照，以及 legacy 登出 / 凭据同步的回滚顺序。
 *  从 `sources.ts` 抽出（单文件行数上限约束）；不持有注册表状态，全部经窄依赖回调。 */
import type { NovelSource, SourceAuth } from '../types.js'
import type { SecretVault } from '../cache/vault.js'
import { log } from '../http/log.js'

/**
 * legacy 登出 / 凭据同步的提交与回滚：
 * - legacy 登出先让业务文件确认「没有 auth」，再删 store（反过来会复活）；legacy 标记推迟到凭据同步成功后移除，
 *   sync 失败时内存回滚、标记未动，并把已被重写的业务清单按回滚后原文补写（否则盘上已剥 auth、与内存口径对不上）。
 * - 纯元数据编辑且没有待迁移的内嵌 legacy 凭据时跳过整库 sync；有 legacy 种子时仍每次重试迁移收敛。
 */
export async function commitCredentialEdits(deps: {
  vault: SecretVault | undefined
  legacy: Set<string>
  legacyDeletions: ReadonlySet<string>
  requiredWrites: ReadonlySet<string>
  removalCount: number
  rollback(): void
  forceWrite(): Promise<void>
  projection(): Map<string, SourceAuth | undefined>
  /** 上次非阻塞 sync（孤儿清理）失败待重试：普通元数据编辑也据此再跑一次 sync，不让孤儿凭据永久滞留。 */
  syncPending: { value: boolean }
}): Promise<void> {
  const { vault, legacyDeletions, requiredWrites } = deps
  if (legacyDeletions.size > 0) {
    try {
      await deps.forceWrite()
    } catch (e) {
      deps.rollback()
      throw e
    }
  }
  if (vault !== undefined && !vault.readOnly) {
    const touched = requiredWrites.size > 0 || legacyDeletions.size > 0
    if (touched || deps.removalCount > 0 || deps.legacy.size > 0 || deps.syncPending.value) {
      try {
        await vault.sync('source', deps.projection())
        deps.syncPending.value = false
      } catch (e) {
        if (!touched) {
          // 仅孤儿清理（删源）：凭据层重试失败不阻断本次编辑，下次 edit 再试。
          deps.syncPending.value = true
          log.error('凭据同步失败（本次沿用内嵌/上次确认值，下次 edit 再试）', e)
        } else {
          deps.rollback()
          if (legacyDeletions.size > 0) {
            try {
              await deps.forceWrite()
            } catch (restoreError) {
              throw new AggregateError([e, restoreError], '凭据同步失败且书源清单回滚写盘失败', {
                cause: restoreError,
              })
            }
          }
          throw e
        }
      }
    }
  }
  for (const id of legacyDeletions) deps.legacy.delete(id)
}

/** 落盘快照：**按条**剥 auth——只有 store 已有该 id 的已确认条目才删；种子/迁移失败保留内嵌。
 *  损坏原文（`unparsed`）写回，避免一次元数据写销毁证据。 */
export function persistedRowsOf(
  sources: readonly NovelSource[],
  vault: SecretVault | undefined,
  unparsed: ReadonlyMap<string, unknown>,
): unknown[] {
  return sources.map((source) => {
    const row: Record<string, unknown> = { ...source }
    if (vault?.get('source', source.id) !== undefined) delete row.auth
    const raw = unparsed.get(source.id)
    if (raw !== undefined) row.auth = raw
    return row
  })
}

/** 凭据投影：全部活体条目 + 隔离行仍算活属主（损坏条目 get 给不出值，commit 按损坏保留原文）。 */
export function credentialProjectionOf(
  sources: readonly NovelSource[],
  quarantined: readonly unknown[],
  vault: SecretVault | undefined,
  rowIdOf: (row: unknown) => string | undefined,
): Map<string, SourceAuth | undefined> {
  const live = new Map<string, SourceAuth | undefined>()
  for (const source of sources) live.set(source.id, source.auth)
  for (const row of quarantined) {
    const id = rowIdOf(row)
    if (id === undefined || live.has(id)) continue
    live.set(id, vault?.get('source', id))
  }
  return live
}
