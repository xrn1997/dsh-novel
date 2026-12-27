import type { ShelfEntry, TtsChapterPlan } from '@dsh-novel/shared/wire.js'

/** 阅读与听书共用的书架夹具，非关键字段取稳定缺省值。 */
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

export function chapterPlan(patch: Partial<TtsChapterPlan> = {}): TtsChapterPlan {
  return {
    planKey: 'k0',
    planVersion: 1,
    bookKey: 'book-1',
    identityKey: 'identity-1',
    chapterIndex: 3,
    effectiveTier: 'T1',
    mode: 'multi',
    profileFingerprint: 'fp',
    fragments: [],
    castSummary: [],
    generatedAt: 1,
    ...patch,
  }
}
