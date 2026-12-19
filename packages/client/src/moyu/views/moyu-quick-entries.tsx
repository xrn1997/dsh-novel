import { useMemo } from 'react'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import { MOYU_README_NAME, moyuChapterPath } from '../stream.js'
import { MOYU_PROJECT_FILES } from '../project-files.js'
import { MdSheetIcon, ProjectFileIcon, TsBadgeIcon } from './moyu-icons.js'
import type { PreviewTarget, QuickEntry } from './types.js'

/** 加号打开文件选择，直接打开 README 会跳过这一步。布景文件只加入预览候选，
 *  如果把它们编进章节目录，就会影响章号和阅读进度。 */
export function useQuickEntries(input: {
  chapterFiles: Array<{ index: number; fileName: string }>
  toc: ChapterEntry[] | null
  openPreviewTab: (target: PreviewTarget) => void
  focusDockTabOrTree: () => void
}): { quickEntries: QuickEntry[]; openQuickEntry: (entry: QuickEntry) => void } {
  const { chapterFiles, toc, openPreviewTab, focusDockTabOrTree } = input
  const quickEntries = useMemo<QuickEntry[]>(() => {
    const roots: QuickEntry[] = [
      {
        key: 'readme',
        name: MOYU_README_NAME,
        path: MOYU_README_NAME,
        keywords: MOYU_README_NAME,
        target: { kind: 'readme' },
        icon: <MdSheetIcon />,
        iconClass: 'md',
      },
      ...MOYU_PROJECT_FILES.map((file) => ({
        key: `f-${file.id}`,
        name: file.name,
        path: file.name,
        keywords: file.name,
        target: { kind: 'project' as const, fileId: file.id },
        icon: <ProjectFileIcon file={file} />,
        iconClass: file.icon,
      })),
    ]
    roots.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    const chapterRows: QuickEntry[] = chapterFiles.map(({ index, fileName }) => {
      const tocName = toc?.[index]?.name ?? ''
      return {
        key: `c-${index}`,
        name: fileName,
        path: moyuChapterPath(index, tocName),
        keywords: `${fileName} ${tocName}`,
        target: { kind: 'chapter', chapterIndex: index },
        icon: <TsBadgeIcon />,
        iconClass: 'ts',
      }
    })
    return [...roots, ...chapterRows]
  }, [chapterFiles, toc])

  const openQuickEntry = (entry: QuickEntry): void => {
    openPreviewTab(entry.target)
    focusDockTabOrTree()
  }

  return { quickEntries, openQuickEntry }
}
