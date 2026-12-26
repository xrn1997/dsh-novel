import { useMemo, useRef } from 'react'
import { chapterBodyProjection } from '../../app/util.js'
import { extractMoyuTurnBlocks } from '../stream.js'
import type { ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { MoyuTurnProjection } from './MoyuBody.js'

/** 投影的正文：只取 paragraph 片，按给定分隔符拼回（章节预览 / 复制 / 轨迹共用）。 */
export function paragraphTextOf(blocks: MoyuTurnProjection['blocks'], separator = '\n\n'): string {
  return blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.text] : [])).join(separator)
}

export const EMPTY_PROJECTION: MoyuTurnProjection = {
  blocks: [],
  lengths: [],
  paragraphCount: 0,
  chars: 0,
  total: 0,
  paragraphStarts: [],
  paragraphChars: [],
}

/**
 * 章轮投影成品（每章只提取一次）：阅读会话的滚动窗口会把视口后方的章裁成 null，
 * 对话流是「读过的轮次」不能因裁章退化——按内容对象缓存，被裁的格留最后一次投影。
 * 换书时两本缓存都清空（不串书）。
 */
export function useMoyuTurnProjections(
  chapters: ReaderSessionState['chapters'],
  toc: ChapterEntry[] | null,
  bookKey: string,
): MoyuTurnProjection[] {
  const projectionCacheRef = useRef(new Map<number, MoyuTurnProjection>())
  const projectionByContentRef = useRef<WeakMap<ChapterContent, Map<string, MoyuTurnProjection>>>(new WeakMap())
  const projectionBookRef = useRef(bookKey)
  return useMemo<MoyuTurnProjection[]>(() => {
    if (projectionBookRef.current !== bookKey) {
      projectionBookRef.current = bookKey
      projectionCacheRef.current.clear()
      projectionByContentRef.current = new WeakMap()
    }
    return chapters.map((content, index) => {
      if (content === null) return projectionCacheRef.current.get(index) ?? EMPTY_PROJECTION
      const chapterName = toc?.[index]?.name ?? ''
      const cached = projectionByContentRef.current.get(content)?.get(chapterName)
      if (cached !== undefined) {
        projectionCacheRef.current.set(index, cached)
        return cached
      }
      const body = chapterBodyProjection(content, chapterName)
      const projected = extractMoyuTurnBlocks(body.content, chapterName).map((block) => ({
        ...block,
        paragraphIndex: block.paragraphIndex + body.paragraphBase,
      }))
      let total = 0
      let chars = 0
      let paragraphCount = 0
      const paragraphStarts: number[] = []
      const paragraphChars: number[] = []
      const lengths = projected.map((block) => {
        const isParagraph = block.kind === 'paragraph'
        const length = isParagraph ? Array.from(block.text).length : 1
        if (isParagraph) {
          paragraphCount += 1
          chars += length
          paragraphStarts.push(block.paragraphIndex)
          paragraphChars.push(length)
        }
        total += length
        return length
      })
      const projection = { blocks: projected, lengths, paragraphCount, chars, total, paragraphStarts, paragraphChars }
      const byName = projectionByContentRef.current.get(content) ?? new Map<string, MoyuTurnProjection>()
      byName.set(chapterName, projection)
      projectionByContentRef.current.set(content, byName)
      projectionCacheRef.current.set(index, projection)
      return projection
    })
  }, [chapters, bookKey, toc])
}
