import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { Store } from '../../app/store.js'
import type { Prefs } from '../../app/store.js'
import type { Translate } from '../../copy/index.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { PageActions } from '../../reader/reading-layout.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { MoyuClock } from '../clock.js'
import type { MoyuRevealMemory } from '../reveal.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import type { MoyuStageProps } from './MoyuStage.js'
import type { MoyuStageShell, MoyuStageShellState } from './stage-shell.js'
import type { MoyuStageRefs } from './stage-shell-view.js'
import type { MoyuComposerEnv, MoyuComposerSession, MoyuComposerState } from '../composer-session.js'
import type { MoyuChatDomain, MoyuChatState } from '../chat-follow.js'

export interface MoyuStageReaderModel {
  t: Translate
  bookKey: string
  title: string
  sourceId: string
  state: ReaderSessionState
  toc: ChapterEntry[] | null
  prefs: Prefs
  scene: MoyuStageProps['scene']
  sceneState: ReaderSceneState
  listen: ListenScope
  importNotesCount: number
  turnProjections: MoyuTurnProjection[]
  currentProjection: MoyuTurnProjection
  totalChars: number
  currentContent: ChapterContent | null
  currentLoadError: ReaderSessionState['error']
  turns: number[]
  actions: PageActions
  clockRef: React.RefObject<MoyuClock>
  revealMemory: MoyuRevealMemory
}

export interface MoyuStageRuntime {
  props: MoyuStageProps
  shell: MoyuStageShell
  refs: MoyuStageRefs
  composer: MoyuComposerSession
  chat: MoyuChatDomain
  reader: MoyuStageReaderModel
  composerEnv: Omit<MoyuComposerEnv, 'hostPort' | 'workspace' | 'draftSnapshot'>
  focusDockTabOrTree: () => void
}

const MoyuStageContext = createContext<MoyuStageRuntime | null>(null)

export function MoyuStageProvider({
  runtime,
  children,
}: {
  runtime: MoyuStageRuntime
  children: ReactNode
}): ReactNode {
  return <MoyuStageContext.Provider value={runtime}>{children}</MoyuStageContext.Provider>
}

export function useMoyuRuntime(): MoyuStageRuntime {
  const runtime = useContext(MoyuStageContext)
  if (runtime === null) throw new Error('MoyuStageRuntime missing: render inside MoyuStageProvider')
  return runtime
}

function useStoreSlice<S extends object, T>(store: Store<S>, select: (state: S) => T): T {
  const selectRef = useRef(select)
  selectRef.current = select
  const read = useCallback(() => selectRef.current(store.get()), [store])
  return useSyncExternalStore(store.subscribe, read, read)
}

export function useShellSlice<T>(select: (state: MoyuStageShellState) => T): T {
  return useStoreSlice(useMoyuRuntime().shell.store, select)
}

export function useComposerSlice<T>(select: (state: MoyuComposerState) => T): T {
  return useStoreSlice(useMoyuRuntime().composer.store, select)
}

export function useChatSlice<T>(select: (state: MoyuChatState) => T): T {
  return useStoreSlice(useMoyuRuntime().chat.store, select)
}
