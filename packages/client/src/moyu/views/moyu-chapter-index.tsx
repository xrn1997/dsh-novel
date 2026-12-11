import { useMemo } from 'react'
import type { ReactNode } from 'react'
import type { Translate } from '../../copy/index.js'
import { MOYU_README_NAME, chapterFileName } from '../stream.js'
import { MOYU_PROJECT_FILES } from '../project-files.js'
import { MdSheetIcon, ProjectFileIcon } from './moyu-icons.js'
import type { PreviewTargetProject, PreviewTargetReadme } from './types.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'

export interface ChapterIndexInput {
  toc: ChapterEntry[] | null
  t: Translate
  currentChapter: number
  visited: Set<number>
  filter: string
  hideVisited: boolean
  searchScope: 'name' | 'nameBody'
  turnProjections: MoyuTurnProjection[]
  chapterFilter: string
}

export interface ChapterIndex {
  chapterFiles: Array<{ index: number; name: string; fileName: string }>
  chapterOptions: Array<{ index: number; name: string }>
  filteredChapters: Array<{ index: number; name: string; fileName: string }>
  filteredRootRows: Array<{
    id: string
    name: string
    iconClass: string
    icon: ReactNode
    target: PreviewTargetReadme | PreviewTargetProject
  }>
}

/** 文件坞的章节索引与过滤：千章名只随 toc 重算，过滤只随查询 / 已访问 / 搜索范围重算。 */
export function useChapterIndex(input: ChapterIndexInput): ChapterIndex {
  const { toc, t, currentChapter, visited, filter, hideVisited, searchScope, turnProjections, chapterFilter } = input

  const chapterFiles = useMemo(
    () =>
      (toc ?? []).map((entry, index) => ({
        index,
        name: entry.name,
        fileName: chapterFileName(index, entry.name),
      })),
    [toc],
  )

  /** 章节目录弹层的一页：无过滤时给当前章前后各 15 章；有过滤时按章名或章号匹配取前 40 条。 */
  const chapterOptions = useMemo(() => {
    if (toc === null) return []
    const labelOf = (index: number, raw: string): string =>
      raw.trim() === '' ? t('reader.chapterFallback', { n: index + 1 }) : raw
    const query = chapterFilter.trim().toLowerCase()
    if (query === '') {
      const windowSize = 31
      const start = Math.max(0, Math.min(currentChapter - 15, toc.length - windowSize))
      return toc.slice(start, start + windowSize).map((entry, offset) => {
        const index = start + offset
        return { index, name: labelOf(index, entry.name) }
      })
    }
    const matched: { index: number; name: string }[] = []
    for (const [index, entry] of toc.entries()) {
      const name = labelOf(index, entry.name)
      if (name.toLowerCase().includes(query) || String(index + 1).includes(query)) matched.push({ index, name })
      if (matched.length >= 40) break
    }
    return matched
  }, [chapterFilter, currentChapter, toc, t])

  const filteredChapters = useMemo(() => {
    const rawQuery = filter.trim()
    const query = rawQuery.toLowerCase()
    return chapterFiles.filter(({ index, name, fileName }) => {
      if (hideVisited && visited.has(index) && index !== currentChapter) return false
      if (query === '') return true
      if (fileName.toLowerCase().includes(query) || name.includes(rawQuery)) return true
      if (searchScope === 'nameBody') {
        const text = (turnProjections[index]?.blocks ?? [])
          .flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
          .join('\n')
        return text.toLowerCase().includes(query)
      }
      return false
    })
  }, [chapterFiles, filter, hideVisited, visited, currentChapter, searchScope, turnProjections])

  /** 根目录行的固定名册（布景文件 + README），按文件名排序：目录在前、文件按字母。 */
  const rootFileRows = useMemo(() => {
    const rows: Array<{
      id: string
      name: string
      iconClass: string
      icon: ReactNode
      target: PreviewTargetReadme | PreviewTargetProject
    }> = [
      { id: 'readme', name: MOYU_README_NAME, iconClass: 'md', icon: <MdSheetIcon />, target: { kind: 'readme' } },
      ...MOYU_PROJECT_FILES.map((file) => ({
        id: file.id,
        name: file.name,
        iconClass: file.icon,
        icon: <ProjectFileIcon file={file} />,
        target: { kind: 'project' as const, fileId: file.id },
      })),
    ]
    return rows.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  }, [])

  const filteredRootRows = useMemo(() => {
    const query = filter.trim().toLowerCase()
    return query === '' ? rootFileRows : rootFileRows.filter((row) => row.name.toLowerCase().includes(query))
  }, [rootFileRows, filter])

  return { chapterFiles, chapterOptions, filteredChapters, filteredRootRows }
}
