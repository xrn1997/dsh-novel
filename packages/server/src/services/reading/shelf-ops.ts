import { BookNotOnShelfError, InvalidRequestError } from '../http/errors.js'
import { LOCAL_SOURCE_ID } from '../local/localbooks.js'
import type { LocalLifecycle } from '../local/local-lifecycle.js'
import type { Shelf } from '../local/shelf.js'
import type { SourceRegistry } from '../sources/sources.js'
import type { BookDerivedStateCoordinator } from './book-derived-state.js'
import { identityOf } from '../tts/book-identity.js'
import { TTS_RATE, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type {
  BatchRemoved,
  BookIdentity,
  ListenState,
  RemoveReceipt,
  ShelfBook,
  ShelfEntry,
  ShelfMetaPatch,
} from '@dsh-novel/shared/wire.js'

/**
 * 书架写读面（`ReadingService` 的门面动词委托到这里）：字段判别、身份迁移、进度值域门与本地书删除顺序
 * 都只在这一个模块里。`reading.ts` 只留编排与跨面子系统（搜索/阅读/听书）。
 *
 * 身份迁移的派生状态（计划失效 / 图谱换键 / carry 挪位）统一归 `BookDerivedStateCoordinator`。
 */
export interface ShelfOpsDeps {
  shelf: Shelf
  registry: SourceRegistry
  localBooks: LocalLifecycle
  derived: BookDerivedStateCoordinator
}

export class ShelfOps {
  private readonly deps: ShelfOpsDeps

  constructor(deps: ShelfOpsDeps) {
    this.deps = deps
  }

  /** 书架读取面：落盘条目 + 来源投影（sourceName），按最近阅读排序。 */
  list(): ShelfEntry[] {
    return this.deps.shelf
      .list()
      .map((b) => ({ ...b, sourceName: this.sourceNameOf(b.sourceId) }))
      .sort(
        (a, b) =>
          b.progress.updatedAt - a.progress.updatedAt ||
          b.addedAt - a.addedAt ||
          (a.bookKey < b.bookKey ? -1 : a.bookKey > b.bookKey ? 1 : 0),
      )
  }

  /** 来源投影的唯一算式：本地书恒 null；注册表里没有该 id → null。 */
  private sourceNameOf(sourceId: string): string | null {
    if (sourceId === LOCAL_SOURCE_ID) return null
    return this.deps.registry.get(sourceId)?.name ?? null
  }

  /** 加书（title 形态）：title / sourceId 必填非空；值域门在门面而非路由。 */
  add(bookKey: string, meta: ShelfMetaPatch & { title: string }): ShelfBook {
    const sourceId = meta.sourceId
    if (typeof sourceId !== 'string' || sourceId === '') {
      throw new InvalidRequestError('加书需带非空 sourceId')
    }
    if (meta.title === '') throw new InvalidRequestError('加书需带非空 title')
    const before = this.deps.shelf.get(bookKey)
    // 书架就地改同一个对象：身份必须在写之前快照，写后再读已经是新值
    const oldIdentity = before === undefined ? null : identityOf(before.title, before.author ?? null)
    const added = this.deps.shelf.add({ ...meta, bookKey, sourceId, title: meta.title })
    this.migrateTtsIdentity(oldIdentity, added)
    return added
  }

  /** 打补丁（patch 形态）：没有这本书 → 抛 `BookNotOnShelfError`（不静默造书）。 */
  patch(bookKey: string, patch: ShelfMetaPatch): ShelfBook {
    const before = this.deps.shelf.get(bookKey)
    const oldIdentity = before === undefined ? null : identityOf(before.title, before.author ?? null)
    const patched = this.deps.shelf.update(bookKey, patch)
    if (patched === null) throw new BookNotOnShelfError(bookKey)
    this.migrateTtsIdentity(oldIdentity, patched)
    return patched
  }

  /** 书名 / 作者变化 → 派生状态迁移统一委托协调器。 */
  private migrateTtsIdentity(oldIdentity: BookIdentity | null, after: ShelfBook): void {
    this.deps.derived.migrateIdentity(oldIdentity, after)
  }

  /** 存进度：不存在 → `BookNotOnShelfError`；值域门在这里（Infinity 会被 JSON 写成 null）。 */
  saveProgress(bookKey: string, chapterIndex: number, offsetRatio: number): ShelfBook {
    if (
      !Number.isInteger(chapterIndex) ||
      chapterIndex < 0 ||
      !Number.isFinite(offsetRatio) ||
      offsetRatio < 0 ||
      offsetRatio > 1
    ) {
      throw new InvalidRequestError('progress.chapterIndex 需为非负整数、offsetRatio 需为 [0,1] 有限数')
    }
    const saved = this.deps.shelf.updateProgress(bookKey, chapterIndex, offsetRatio)
    if (saved === null) throw new BookNotOnShelfError(bookKey)
    return saved
  }

  /** 存听书位置：只写 listen 细节轨；值域门在这里。 */
  saveListen(bookKey: string, p: ListenState): ShelfBook {
    if (
      !Number.isInteger(p.chapterIndex) ||
      p.chapterIndex < 0 ||
      !Number.isInteger(p.paragraphIndex) ||
      p.paragraphIndex < 0 ||
      !Number.isFinite(p.rate) ||
      p.rate < TTS_RATE.min ||
      p.rate > TTS_RATE.max ||
      !Number.isFinite(p.volume) ||
      p.volume < TTS_VOLUME.min ||
      p.volume > TTS_VOLUME.max ||
      (p.engineId !== null && (typeof p.engineId !== 'string' || p.engineId.trim() === '')) ||
      (p.voice !== null && typeof p.voice !== 'string')
    ) {
      throw new InvalidRequestError(
        'listen.chapterIndex/paragraphIndex 需为非负整数、rate 需在语速档内、volume 需在音量档内（有限数）、engineId 需为非空白 string|null、voice 需为 string|null',
      )
    }
    const saved = this.deps.shelf.updateListen(bookKey, p)
    if (saved === null) throw new BookNotOnShelfError(bookKey)
    return saved
  }

  /** 删书：副本连删与「先副本、后架位」的顺序归本地书生命周期，门面只委托。 */
  async removeBook(bookKey: string): Promise<RemoveReceipt> {
    return this.deps.localBooks.removeBook(bookKey)
  }

  /** 批量删书：未知键静默跳过、返回实际删除数。 */
  async removeBooks(bookKeys: readonly string[]): Promise<BatchRemoved> {
    return this.deps.localBooks.removeBooks(bookKeys)
  }
}
