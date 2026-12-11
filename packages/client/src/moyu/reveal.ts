/** 摸鱼台的「已揭示」台账。
 *
 *  揭示进度原本是组件状态，而摸鱼台每次 `Alt+M` 进出都会卸载重挂——照组件状态算，同一章会从头再流
 *  一遍：既晃眼，也把阅读位置往回拽；同一本书里回看已读章同理。所以「这一章揭示过没有、当时花了
 *  多久」必须活在组件以外，按书 × 章记：揭示只在该书该章的第一次呈现时发生。
 *
 *  台账只回答两件事：这一章要不要再揭示、上次揭示花了多少秒（轨迹指标 / 吞吐 / 轮尾时刻取同一份
 *  读数）。它不存正文、不存进度——正文仍归会话，读到哪里仍归书架。
 */

/** 一本书的揭示台账：已揭示完的章与各自的真实耗时（秒）。 */
export interface MoyuRevealMemory {
  readonly chapters: Set<number>
  readonly seconds: Map<number, number>
}

/** 台账上限：按访问顺序保留最近 N 本（`Map` 的插入序就是 LRU 序，命中即移到队尾）。
 *  摸鱼一次只读一本，回看已读章也总在同一本；上限只防「逐本切换读完整个书城」把台账撑成
 *  永不释放的全局缓存——淘汰的只是已揭示记录，重进那一本再流一遍即可，不是数据丢失。 */
const MAX_MOYU_REVEAL_BOOKS = 16

const memories = new Map<string, MoyuRevealMemory>()

/**
 * 取一本书的揭示台账（没有就建）。命中即刷新访问顺序；超上限时淘汰最久未访问的一本。
 * @param bookKey - 书身份；空串（尚未知道是哪本）各调用点拿到的是同一份空键台账。
 * @returns 这本书的台账（可变，由本模块的写入函数维护）。
 */
export function moyuRevealMemoryOf(bookKey: string): MoyuRevealMemory {
  const existing = memories.get(bookKey)
  if (existing !== undefined) {
    // Map 迭代序＝插入序：删了再插即把这本书移到「最近访问」端。
    memories.delete(bookKey)
    memories.set(bookKey, existing)
    return existing
  }
  const created: MoyuRevealMemory = { chapters: new Set(), seconds: new Map() }
  memories.set(bookKey, created)
  while (memories.size > MAX_MOYU_REVEAL_BOOKS) {
    const oldest = memories.keys().next()
    if (oldest.done === true) break
    memories.delete(oldest.value)
  }
  return created
}

/**
 * 这一章是否已经揭示过（真＝再进来直接满篇，不再流一遍）。
 * @param memory - 该书台账。
 * @param chapterIndex - 章序。
 * @returns 是否已揭示。
 */
export function isMoyuRevealed(memory: MoyuRevealMemory, chapterIndex: number): boolean {
  return memory.chapters.has(chapterIndex)
}

/**
 * 记下「这一章揭示完了」与它的耗时（重复记只覆盖耗时）。
 * @param memory - 该书台账。
 * @param chapterIndex - 章序。
 * @param seconds - 真实揭示耗时（秒，至少 1）。
 */
export function markMoyuRevealed(memory: MoyuRevealMemory, chapterIndex: number, seconds: number): void {
  memory.chapters.add(chapterIndex)
  memory.seconds.set(chapterIndex, Math.max(1, Math.round(seconds)))
}

/**
 * 这一章上次揭示用了多少秒。
 * @param memory - 该书台账。
 * @param chapterIndex - 章序。
 * @returns 秒数；没记过就是 undefined（调用方自备估算）。
 */
export function moyuRevealSecondsOf(memory: MoyuRevealMemory, chapterIndex: number): number | undefined {
  return memory.seconds.get(chapterIndex)
}

/** 测试用：清空全部台账（跨用例不串书、不串章）。 */
export function resetMoyuRevealForTests(): void {
  memories.clear()
}
