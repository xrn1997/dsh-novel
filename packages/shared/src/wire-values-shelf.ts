/** 书架面：条目、进度、书目字段表与 patch 投影。 */
// ── 书架面 ──────────────────────────────────────────────────────────────

/** type 别名而非 interface：工具输出 schema 会把它推断进 Record<string, JsonValue>，interface 无隐式 index signature 会炸。 */
export type ShelfProgress = { chapterIndex: number; offsetRatio: number; updatedAt: number }

/** 按书听书位置（`ShelfBook.listen`）：段号 + 播放参数，只服务精确续听与按书记住的参数；章+比例的共用位置住
 *  `progress`。`engineId` / `voice` 为 null = 没显式选过、回退全局缺省。type 别名理由同上。 */
export type ListenState = {
  chapterIndex: number
  paragraphIndex: number
  engineId: string | null
  voice: string | null
  rate: number
  volume: number
}

/** 书架条目：元数据 + 阅读进度 + 按书听书位置 */
export interface ShelfBook {
  sourceId: string
  bookKey: string
  title: string
  author?: string
  coverUrl?: string
  intro?: string
  lastChapterName?: string
  kind?: string
  wordCount?: string
  /** 全书章数（可选——旧数据无此字段；首页进度条用） */
  totalChapters?: number
  progress: ShelfProgress
  /** 听书位置（可选——从未听过这本书）。系统状态字段，不是书目元数据：不进 `SHELF_META`。 */
  listen?: ListenState
  addedAt: number
}

/** 书目元数据字段集（唯一主人）：9 个元数据字段的「名称 × wire 类型判别」只活在这张表 + `pickShelfMeta`。
 *  数值落盘归一化归 `services/local/shelf.ts` 的 `Shelf.applyPatch`（客户端 body 只交形状）。消费面：applyPatch、
 *  `bodies.shelfAdd` / `shelfPatch`、`dispatch.shelfPut`。加书目字段 = 改这张表；bookKey / progress / addedAt
 *  与来源投影 sourceName 不属于元数据写口，不进表。
 */
export const SHELF_META = {
  sourceId: 'string',
  title: 'string',
  author: 'string',
  coverUrl: 'string',
  intro: 'string',
  lastChapterName: 'string',
  kind: 'string',
  wordCount: 'string',
  totalChapters: 'number',
} as const

export type ShelfMetaField = keyof typeof SHELF_META

/** 书架读取面条目：落盘 `ShelfBook` + 来源投影 `sourceName`（list 时按 sourceId join；源已删 → null，本地书恒 null）。
 *  不可 patch、不进 shelf.json，故不进 `SHELF_META`；加书那刻快照源名会让改名后陈旧，已否决。 */
export type ShelfEntry = ShelfBook & { sourceName: string | null }

/** 书目元数据 patch：null/undefined 键 = 保值（Shelf.update 的 interface 语义，见 shelf.ts） */
export type ShelfMetaPatch = { [K in ShelfMetaField]?: ShelfBook[K] | null }

/** 任意 JSON → 合法元数据字段（类型判别单点）：类型不符 / null / undefined / 未知键缺席；数值只过
 *  `Number.isFinite`，不夹紧（归一化归 `Shelf`）。空串保留——「title 非空才加书」归 dispatch。 */
export function pickShelfMeta(raw: Record<string, unknown>): ShelfMetaPatch {
  const out: Record<string, string | number> = {}
  for (const [k, kind] of Object.entries(SHELF_META)) {
    const v = raw[k]
    if (v === undefined || v === null) continue
    if (kind === 'string' && typeof v === 'string') out[k] = v
    else if (kind === 'number' && typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}
