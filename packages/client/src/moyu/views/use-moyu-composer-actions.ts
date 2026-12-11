import type { RefObject } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import { addMoyuDraftFiles, setMoyuDraftText } from '../draft.js'
import { copyText } from '../../app/util.js'
import type { MoyuMenuKey } from '../stage-chrome.js'

export interface MoyuComposerActions {
  copyPath: (path: string) => void
  addDraftFiles: (files: readonly File[]) => void
  insertCurrentChapterRef: () => void
}

/** 输入座的三枚动作：复制路径、粘贴/拖放附件、把「书名 · 本章」引用插进草稿。 */
export function useMoyuComposerActions(input: {
  t: Translate
  title: string
  setToast: (message: string) => void
  toc: ChapterEntry[] | null
  currentChapter: number
  draft: string
  commandController: { dismiss(): void } | null
  setMenu: (menu: MoyuMenuKey) => void
  inputRef: RefObject<HTMLTextAreaElement | null>
}): MoyuComposerActions {
  const { t, title, setToast, toc, currentChapter, draft, commandController, setMenu, inputRef } = input

  const copyPath = (path: string): void => {
    void copyText(path).then((copied) => {
      setToast(t(copied ? 'reader.moyu.pathCopied' : 'reader.moyu.copyFailed', { path }))
    })
  }

  const addDraftFiles = (files: readonly File[]): void => {
    void addMoyuDraftFiles(files).then((accepted) => {
      if (!accepted) setToast(t('reader.moyu.draft.uploadFailed'))
    })
  }

  const insertCurrentChapterRef = (): void => {
    const rawName = toc?.[currentChapter]?.name ?? ''
    const chapter = rawName === '' ? t('reader.chapterFallback', { n: currentChapter + 1 }) : rawName
    const snippet = t('reader.moyu.bookRefSnippet', { title, chapter })
    const next = draft === '' ? snippet : `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${snippet}`
    if (!setMoyuDraftText(next)) setToast(t('reader.moyu.draft.chipPartial'))
    commandController?.dismiss()
    setMenu(null)
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  return { copyPath, addDraftFiles, insertCurrentChapterRef }
}
