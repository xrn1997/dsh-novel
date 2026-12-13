import { useEffect, useState } from 'react'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'

/** 已访问章集合：换书清空并按当前章起步；同书内每进一章并进去重。 */
export function useMoyuVisited(input: {
  bookKey: string
  currentChapter: number
  toc: ChapterEntry[] | null
  currentContent: ReaderSessionState['chapters'][number]
  currentLoadError: ReaderSessionState['error']
  resetForBook: () => void
}): Set<number> {
  const { bookKey, currentChapter, toc, currentContent, currentLoadError, resetForBook } = input
  const [visited, setVisited] = useState<Set<number>>(() => new Set())
  const [historyBookKey, setHistoryBookKey] = useState<string | null>(null)
  useEffect(() => {
    if (historyBookKey !== null && historyBookKey !== bookKey) {
      resetForBook()
      setHistoryBookKey(null)
      return
    }
    if (toc === null || (currentContent === null && currentLoadError === null)) return
    if (historyBookKey !== bookKey) {
      setVisited(new Set([currentChapter]))
      setHistoryBookKey(bookKey)
      return
    }
    setVisited((prev) => (prev.has(currentChapter) ? prev : new Set(prev).add(currentChapter)))
  }, [bookKey, currentChapter, toc, currentContent, currentLoadError, historyBookKey, resetForBook])
  return visited
}
