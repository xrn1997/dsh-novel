import type { ShelfEntry } from '@dsh-novel/shared/wire.js'

/** 书架条目的最小夹具（听书面用例共用）：只写判据关心的格，其余给稳定的缺省。
 *  两处用例曾各抄一份（`tts-bar` / `tts-mini`）；字段集由 `ShelfEntry` 钉，抄本会各自漂移。 */
export function shelfEntry(over: Partial<ShelfEntry> = {}): ShelfEntry {
  return {
    sourceId: 's1',
    bookKey: 'k1',
    title: '书一',
    sourceName: null,
    progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 0 },
    addedAt: 0,
    ...over,
  }
}
