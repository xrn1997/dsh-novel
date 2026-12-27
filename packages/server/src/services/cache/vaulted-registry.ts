import path from 'node:path'
import type { SourceAuth } from '../types.js'
import { log } from '../http/log.js'
import { PERSIST_WINDOW_MS, createDebouncedWriter } from './storage.js'
import { CredentialStoreReadOnlyError, parseAuth } from './vault.js'
import type { SecretKind, SecretVault } from './vault.js'

/** 带凭据的业务清单的一条记录（书源 / 朗读引擎）共有的最小形状。 */
export interface VaultedRow {
  id: string
  auth?: SourceAuth
}

/** 两份 auth 的规范形比较：只比 parseAuth 认得的格，避免键序/多余键造成假分歧。 */
export function sameAuth(a: SourceAuth, b: SourceAuth): boolean {
  return JSON.stringify(parseAuth(a).auth) === JSON.stringify(parseAuth(b).auth)
}

export function sameAuthOrUndefined(a: SourceAuth | undefined, b: SourceAuth | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return sameAuth(a, b)
}

export interface VaultedStoreOptions<Row extends VaultedRow> {
  kind: SecretKind
  dir: string
  fileName: string
  /** 日志与报错里的实体称呼（书源 / 朗读引擎）。 */
  noun: string
  rows: Row[]
  vault?: SecretVault
  /** 合并落盘阈值（书源清单 20；缺省交给防抖窗口）。 */
  threshold?: number
  /** 主清单之外仍算凭据属主的条目（书源隔离行）：按 id 给出现值；主清单已有同 id 时不覆盖。 */
  extraOwners?: () => Iterable<readonly [string, SourceAuth | undefined]>
}

/** 一次 `edit` 事务的登记口：配方内同步改内存，提交与回滚由 store 统一收口。 */
export interface VaultedEditTx {
  /** 登记内存撤销动作：回滚时逆序执行。 */
  undo(action: () => void): void
  /** 登记本次删掉的实体数（>0 = 业务写是提交点）。 */
  removed(count?: number): void
  /** 登记凭据实际变更（等值 no-op 不调用）；logout 且该 id 在 legacy 窗口时自动进 legacyDeletions。 */
  authChanged(id: string, opts?: { logout?: boolean }): void
  /** 登记坏内嵌原文清理：提交确认后生效，回滚自动恢复。 */
  clearUnparsed(id: string): void
  /** 本次事务是否真的改过内存（写口 / 删除至少一次）。 */
  readonly changed: boolean
}

export interface VaultedEditOptions<T> {
  recipe(tx: VaultedEditTx): T
  /** 回滚收尾（撤销动作逆序跑完后调用），例如重建索引。 */
  afterRollback?(): void
  /** 跳过提交（不落盘、不同步凭据）：批量导入未命中任何变更时用。 */
  skipUnchanged?: boolean
  /** 仅合并批量导入新增行的清单写，不改变删除和凭据的提交点。 */
  batchAdditions?: boolean
  /** 提交点前的额外写盘（如隔离名单）；返回失败时恢复盘面的动作。 */
  preCommit?(): Promise<(() => Promise<void>) | undefined>
  /** 提交成功、释放锁前调用。 */
  onCommit?(): void
}

/**
 * 凭据支撑的注册表持久化（书源 / 朗读引擎共用）：
 * 业务清单常驻内存镜像 + 按文件名排队的防抖原子写 + 凭据层 `secrets.json` 的事务提交。
 *
 * 事务口径（`ADR-0186` / `ADR-0187`）：
 * - 每个注册表一把异步编辑锁；配方在锁内同步执行，提交（强制业务写 / 凭据 sync）也在锁内 await。
 * - 事务期间暂停前一次的惰性防抖定时器，避免异步提交途中把未提交修改或未剥离的明文 auth 写进清单。
 * - 只有凭据提交失败（或 legacy 登出的强制业务写失败）回滚内存；普通元数据写失败由 writer 记账、在 flush 如实抛。
 * - 实体删除的业务写是提交点；之后的孤儿清理失败只告警、下次 edit 重试。legacy 登出先确认业务写抹掉内嵌 auth 再删 store。
 */
export class VaultedRegistryStore<Row extends VaultedRow> {
  readonly rows: Row[]
  readonly file: string
  private readonly kind: SecretKind
  private readonly noun: string
  private readonly fileName: string
  private readonly vault: SecretVault | undefined
  private readonly extraOwners: (() => Iterable<readonly [string, SourceAuth | undefined]>) | undefined
  /** 落盘调度只住 writer：注册表只排写（schedule）与等 flush，不持 timer、不自己写盘。 */
  private readonly writer: ReturnType<typeof createDebouncedWriter>
  /** 加载时内嵌有效过的 id（会话级）：删除走「先确认业务写」的顺序，防止 store 删了、内嵌还在。 */
  private readonly legacy = new Set<string>()
  /** 内嵌原文但无法解析的 id：内存不启用，写回时原样放回，不销毁证据。 */
  private readonly unparsed = new Map<string, unknown>()
  /** 上次删实体后的孤儿凭据清理失败待重试：下次任意 edit（含纯元数据）再试一次 sync。 */
  private vaultSyncPending = false
  /** 注册表级串行：配方同步跑，提交异步；撤销只在锁内发生。 */
  private editTail: Promise<unknown> = Promise.resolve()
  private disposed = false // 只拒绝新编辑，已入队的编辑仍须完整提交

  constructor(opts: VaultedStoreOptions<Row>) {
    this.kind = opts.kind
    this.rows = opts.rows
    this.noun = opts.noun
    this.fileName = opts.fileName
    this.file = path.join(opts.dir, opts.fileName)
    this.vault = opts.vault
    this.extraOwners = opts.extraOwners
    // 清单含登录态（auth）：落盘与新建目录都按敏感口径，别让一次 edit 把 hardenDataDir 的 0600 写回 0644。
    this.writer = createDebouncedWriter(PERSIST_WINDOW_MS, {
      snapshotRows: true,
      ...(opts.threshold === undefined ? {} : { threshold: opts.threshold }),
      mode: 0o600,
      dirMode: 0o700,
    })
  }

  /**
   * 加载期凭据水合：内嵌只作种子，store 有已确认条目即权威；坏内嵌原文保留但不启用。
   * 先确认 store 写成，再由调用方重写业务清单剥 auth；失败只降级为继续内嵌，下次 edit/启动重试。
   * 返回凭据层是否要求重写业务清单（迁移 / 剥除 / store 胜出）。
   */
  async hydrate(): Promise<boolean> {
    const { kind, vault } = this
    const live = new Map<string, SourceAuth | undefined>()
    let changed = false
    let hadInline = false
    for (const row of this.rows) {
      const rawAuth = row.auth
      if (rawAuth === undefined) {
        const stored = vault?.get(kind, row.id)
        if (stored !== undefined) row.auth = stored
        live.set(row.id, stored)
        continue
      }
      hadInline = true
      const { auth, issues } = parseAuth(rawAuth)
      if (issues.length > 0) {
        log.warn(
          `${this.noun} ${row.id} 的登录态字段无法识别（坏格已剪除；无可用 auth 时保留原文）：${issues.join('；')}`,
        )
      }
      if (auth === undefined) {
        const stored = vault?.get(kind, row.id)
        if (stored !== undefined) {
          // 凭据文件有可用值：以它为准，内嵌坏原文不再写回。
          row.auth = stored
          live.set(row.id, stored)
          changed = true
        } else {
          // 唯一副本是坏原文：原样留在业务 JSON 里（写回时放回），内存不启用。
          this.unparsed.set(row.id, rawAuth)
          delete row.auth
          live.set(row.id, undefined)
        }
        continue
      }
      this.legacy.add(row.id)
      const stored = vault?.get(kind, row.id)
      if (stored !== undefined) {
        if (!sameAuth(stored, auth)) {
          log.warn(`${this.noun} ${row.id} 的登录态在业务清单与凭据文件不一致（以凭据文件为准）`)
        }
        row.auth = stored
        live.set(row.id, stored)
        changed = true // 盘上那份内嵌 auth 要重写掉
      } else {
        row.auth = auth
        live.set(row.id, auth)
      }
    }
    // 隔离的坏行不是「属主消失」：只要 id 还在隔离名单里就算活属主，凭据按 store 现值带入投影，保留待修复重导。
    for (const [id, auth] of this.extraOwners?.() ?? []) {
      if (!live.has(id)) live.set(id, auth)
    }
    if (vault !== undefined && !vault.readOnly) {
      try {
        await vault.sync(kind, live)
        if (hadInline) changed = true // 迁移/剥除已确认，调用方重写业务清单
      } catch (e) {
        log.error(`${this.noun}凭据同步失败：${this.fileName} 继续内嵌 auth，下次 edit/启动重试`, e)
      }
    }
    return changed
  }

  /** 加载期收敛 / 凭据迁移后的清单重写：等齐落盘；失败只留痕（继续内嵌 auth，下次启动重试）。 */
  async rewriteAfterLoad(): Promise<void> {
    await this.scheduleWrite()
    await this.writer.flush(this.file).catch((e: unknown) => {
      log.error(`${this.fileName} 凭据重写失败：本次继续内嵌 auth，下次启动重试`, e)
    })
  }

  edit<T>(opts: VaultedEditOptions<T>): Promise<T> {
    if (this.disposed) throw new Error(`${this.noun}写闸已关闭（插件已卸载）：拒绝写入`)
    return this.exclusive(async () => {
      // 事务期间暂停前一次的惰性防抖定时器：避免异步提交（写隔离名单 / vault.sync）途中触发 `persistedRows()`
      // 把未提交修改或未剥离的明文 auth 写进业务清单；回滚或跳过写盘时由 finally 恢复定时器。
      const releaseHold = this.writer.hold(this.file)
      try {
        const initialLength = this.rows.length
        const undo: (() => void)[] = []
        const authChanges = new Set<string>()
        const legacyDeletions = new Set<string>()
        let removals = 0
        const rollback = (): void => {
          for (const revert of undo.reverse()) revert()
          opts.afterRollback?.()
        }
        const tx: VaultedEditTx = {
          undo: (action) => undo.push(action),
          removed: (count = 1) => {
            removals += count
          },
          authChanged: (id, change = {}) => {
            authChanges.add(id)
            if (change.logout === true && this.legacy.has(id)) legacyDeletions.add(id)
          },
          clearUnparsed: (id) => {
            const raw = this.unparsed.get(id)
            if (raw === undefined) return
            this.unparsed.delete(id)
            undo.push(() => this.unparsed.set(id, raw))
          },
          get changed() {
            return undo.length > 0 || removals > 0
          },
        }
        let result: T
        try {
          result = opts.recipe(tx)
        } catch (error) {
          rollback()
          throw error
        }
        // 提交确认在释放串行锁前同步完成；只读裁决也要确认。防抖写仍由 flush 确认落盘。
        const committed = (): T => {
          opts.onCommit?.()
          return result
        }
        // 导入批内重复、保留已验证书源仅查表，不为每条跳过的记录同步凭据或消耗落盘阈值。
        if (opts.skipUnchanged === true && !tx.changed) return committed()
        // 两种提交点不能同批：一个已提交、另一个失败时无法用一次撤销同时保证。
        if (removals > 0 && (authChanges.size > 0 || legacyDeletions.size > 0)) {
          rollback()
          throw new Error('同一次 edit 不允许同时删除实体与变更凭据（提交点不同）')
        }
        const vault = this.vault
        // 凭据变更先判只读：只读时只撤销内存，绝不先抹业务清单再撞 store。
        if ((authChanges.size > 0 || legacyDeletions.size > 0) && vault?.readOnly === true) {
          rollback()
          throw new CredentialStoreReadOnlyError(vault.degradedReason ?? '只读会话')
        }
        // 隔离名单等附加写先确认，再提交主清单；主清单的业务写是提交点，写完即提交。
        if (removals > 0) {
          let restore: (() => Promise<void>) | undefined
          try {
            restore = await opts.preCommit?.()
            await this.forceWrite()
          } catch (e) {
            rollback()
            if (restore !== undefined) {
              try {
                await restore()
              } catch (restoreError) {
                throw new AggregateError([e, restoreError], `${this.noun}清单写入失败，附加清单也未能恢复`, {
                  cause: restoreError,
                })
              }
            }
            throw e
          }
        }
        // legacy 登出：先让业务文件确认「没有 auth」，再删 store（反过来会复活）。
        if (legacyDeletions.size > 0) {
          try {
            await this.forceWrite()
          } catch (e) {
            rollback()
            throw e
          }
        }
        // 凭据层：只有真正有变更 / 删除 / legacy 种子 / 上次孤儿清理待重试时才 sync。
        if (vault !== undefined && !vault.readOnly) {
          const touched = authChanges.size > 0 || legacyDeletions.size > 0
          if (touched || removals > 0 || this.legacy.size > 0 || this.vaultSyncPending) {
            try {
              await vault.sync(this.kind, this.projection())
              this.vaultSyncPending = false
            } catch (e) {
              if (!touched) {
                // 仅孤儿清理（删实体）：凭据层重试失败不阻断本次编辑，下次 edit 再试。
                this.vaultSyncPending = true
                log.error(`${this.noun}凭据同步失败（本次沿用内嵌/上次确认值，下次 edit 再试）`, e)
              } else {
                rollback()
                if (legacyDeletions.size > 0) {
                  try {
                    await this.forceWrite()
                  } catch (restoreError) {
                    throw new AggregateError([e, restoreError], `${this.noun}凭据同步失败且清单回滚写盘失败`, {
                      cause: restoreError,
                    })
                  }
                }
                throw e
              }
            }
          }
        }
        for (const id of legacyDeletions) this.legacy.delete(id)
        if (removals === 0 && legacyDeletions.size === 0) {
          const batch = opts.batchAdditions === true && this.rows.length > initialLength && authChanges.size === 0
          await this.scheduleWrite(batch ? 'batch' : 'edit')
        }
        return committed()
      } finally {
        releaseHold()
      }
    })
  }

  /** 先拒绝新编辑，再通过 flush 等齐已入队编辑（含凭据同步）及其清单写入。 */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.flush()
  }

  /** 调用方接住了 `edit` 的落盘失败、但仍要让收尾 `flush` 看见时，把失败移交 writer 的失败账；同一文件下一次写成功即清账（批量探针用）。 */
  retainWriteFailure(error: unknown): void {
    this.writer.retainFailure(this.file, error)
  }

  /** 等待全部待写落地（任务收尾 / 测试断言）；先等注册表锁尾，再等业务 writer 与凭据队列。 */
  async flush(): Promise<void> {
    await this.editTail
    // 两半都等到落地再抛：`Promise.all` 会在第一笔失败时提前 reject，断言方接着读盘会读到在途的旧文件。
    const settled = await Promise.allSettled([this.writer.flush(this.file), this.vault?.flush() ?? Promise.resolve()])
    for (const result of settled) if (result.status === 'rejected') throw result.reason
  }

  /** 注册表级串行：前一编辑（含其异步提交）完成后才轮到下一次。 */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.editTail.then(run, run)
    this.editTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 强制把当前内存快照落盘（删除/legacy 登出的提交点）。 */
  private async forceWrite(): Promise<void> {
    await this.scheduleWrite()
    await this.writer.flush(this.file)
  }

  private scheduleWrite(mode?: 'batch' | 'edit'): Promise<void> | undefined {
    // 惰性快照：防抖窗内被顶替的调度不付全表克隆 + 凭据解析的成本，真正落盘时才求值。
    return this.writer.schedule(this.file, () => this.persistedRows(), mode)
  }

  /** 落盘快照：**按条**剥 auth——只有 store 已有该 id 的已确认条目才删；种子/迁移失败保留内嵌。
   *  损坏原文（`unparsed`）写回，避免一次元数据写销毁证据。 */
  private persistedRows(): unknown[] {
    return this.rows.map((row) => {
      const out = { ...row } as Record<string, unknown>
      if (this.vault?.get(this.kind, row.id) !== undefined) delete out.auth
      const raw = this.unparsed.get(row.id)
      if (raw !== undefined) out.auth = raw
      return out
    })
  }

  /** 凭据投影：全部活体条目 + 额外属主（书源隔离行）；主清单活体优先。 */
  private projection(): Map<string, SourceAuth | undefined> {
    const live = new Map<string, SourceAuth | undefined>()
    for (const row of this.rows) live.set(row.id, row.auth)
    for (const [id, auth] of this.extraOwners?.() ?? []) {
      if (!live.has(id)) live.set(id, auth)
    }
    return live
  }
}
