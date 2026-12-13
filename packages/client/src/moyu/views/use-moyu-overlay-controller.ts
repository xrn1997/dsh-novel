import { useRef, useState } from 'react'

import { usePreviewTabs } from './moyu-preview-tabs.js'

import { useMoyuStageLayout } from './moyu-stage-layout.js'

import { useMoyuNotice } from './use-moyu-notice.js'

import { useMoyuMenus } from './use-moyu-menus.js'

import type { ReadingPosition } from '../../reader/reading-probe.js'

import { moyuDraftStore } from '../draft.js'

import { useStore } from '../../app/store.js'

import type { MoyuListenDraft } from './MoyuListenMenu.js'

export function useMoyuOverlayController(defaultDockOpen: boolean | undefined) {
  const [composing, setComposing] = useState(false)
  const [openEditorsOpen, setOpenEditorsOpen] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchSettingsOpen, setSearchSettingsOpen] = useState(false)
  const [searchScope, setSearchScope] = useState<'name' | 'nameBody'>('name')
  const [hideVisited, setHideVisited] = useState(false)
  const [filter, setFilter] = useState('')
  const [dockOpen, setDockOpen] = useState(() => defaultDockOpen ?? false)
  const [dockFullscreen, setDockFullscreen] = useState(false)
  const [chaptersOpen, setChaptersOpen] = useState(true)
  const [activeTab, setActiveTab] = useState<'chat' | 'trajectory'>('chat')
  const [trajQuery, setTrajQuery] = useState('')
  const [trajSelected, setTrajSelected] = useState<string | null>(null)
  const [listenPanelOpen, setListenPanelOpen] = useState(false)
  /** 听书弹层内的视图：控制卡 / 设置 / 演员表——同一张卡切换，ADR-0037 至多一角。 */
  const [listenSettingsView, setListenSettingsView] = useState<'settings' | 'cast'>('settings')
  const [listenDraft, setListenDraft] = useState<MoyuListenDraft>({})
  const [showToBottom, setShowToBottom] = useState(false)
  const [foldedTurns, setFoldedTurns] = useState<Set<number>>(() => new Set())
  const [expandedThinking, setExpandedThinking] = useState<Set<number>>(() => new Set())
  const [openResults, setOpenResults] = useState<Set<number>>(() => new Set())
  /** 已收口轮的过程组默认折叠（宿主标准视图口径）；仅流式轮与手动展开的轮打开。 */
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(() => new Set())
  const draftSnapshot = useStore(moyuDraftStore)
  const draft = draftSnapshot.draft
  const [launching, setLaunching] = useState(false)
  const { notices, setNotices, toast, setToast } = useMoyuNotice()
  const stageRef = useRef<HTMLDivElement | null>(null)
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const dockRef = useRef<HTMLElement | null>(null)
  const { menu, setMenu, ctxMenu, setCtxMenu, quickOpen, setQuickOpen, closeQuickOpen, focusDockTabOrTree } =
    useMoyuMenus({ dockRef, treeRef, dockOpen })
  const {
    previewTabs,
    activeDockTab,
    setActiveDockTab,
    openPreviewTab,
    closePreviewTab,
    closeOtherPreviewTabs,
    activePreview,
  } = usePreviewTabs({ setDockOpen, setQuickOpen })
  const {
    stageRect,
    stageWidth,
    setStageNode,
    quickBox,
    savedDockWidth,
    setDragDockWidth,
    dragDockWidthRef,
    dockDragRef,
    dockWidth,
    dockBounds,
    commitDockWidth,
  } = useMoyuStageLayout({ stageRef, dockRef, quickOpen })
  const addTabBtnRef = useRef<HTMLButtonElement | null>(null)
  const filesMoreBtnRef = useRef<HTMLButtonElement | null>(null)
  const stripTabsRef = useRef<HTMLDivElement | null>(null)
  const [stripScrollSides, setStripScrollSides] = useState<string>('')
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement | null>(null)
  const viewsBtnRef = useRef<HTMLButtonElement | null>(null)
  const commandBtnRef = useRef<HTMLButtonElement | null>(null)
  const searchSettingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const chapterBtnRef = useRef<HTMLButtonElement | null>(null)
  const chapterDetailBtnRef = useRef<HTMLButtonElement | null>(null)
  const readingStatsBtnRef = useRef<HTMLButtonElement | null>(null)
  const listenBtnRef = useRef<HTMLButtonElement | null>(null)
  const listenSettingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const wasListenPanelOpenRef = useRef(false)
  const chapterListRef = useRef<HTMLDivElement | null>(null)
  /** 状态坞的阅读位置采样：滚动时按 rAF 合并，只在不同段时落 state——每帧 setState 会拖慢整棵舞台。 */
  const [readingPos, setReadingPos] = useState<ReadingPosition | null>(null)
  const [chapterTail, setChapterTail] = useState<{ chapter: number; tail: boolean }>({ chapter: -1, tail: false })
  const [chapterFilter, setChapterFilter] = useState('')
  const workspaceBtnRef = useRef<HTMLButtonElement | null>(null)
  const presetBtnRef = useRef<HTMLButtonElement | null>(null)
  const permissionBtnRef = useRef<HTMLButtonElement | null>(null)
  const launchingRef = useRef(false)
  return {
    composing,
    setComposing,
    openEditorsOpen,
    setOpenEditorsOpen,
    searchOpen,
    setSearchOpen,
    searchSettingsOpen,
    setSearchSettingsOpen,
    searchScope,
    setSearchScope,
    hideVisited,
    setHideVisited,
    filter,
    setFilter,
    dockOpen,
    setDockOpen,
    dockFullscreen,
    setDockFullscreen,
    chaptersOpen,
    setChaptersOpen,
    activeTab,
    setActiveTab,
    trajQuery,
    setTrajQuery,
    trajSelected,
    setTrajSelected,
    listenPanelOpen,
    setListenPanelOpen,
    listenSettingsView,
    setListenSettingsView,
    listenDraft,
    setListenDraft,
    showToBottom,
    setShowToBottom,
    foldedTurns,
    setFoldedTurns,
    expandedThinking,
    setExpandedThinking,
    openResults,
    setOpenResults,
    expandedGroups,
    setExpandedGroups,
    draftSnapshot,
    draft,
    launching,
    setLaunching,
    notices,
    setNotices,
    toast,
    setToast,
    stageRef,
    conversationRef,
    treeRef,
    dockRef,
    menu,
    setMenu,
    ctxMenu,
    setCtxMenu,
    quickOpen,
    setQuickOpen,
    closeQuickOpen,
    focusDockTabOrTree,
    previewTabs,
    activeDockTab,
    setActiveDockTab,
    openPreviewTab,
    closePreviewTab,
    closeOtherPreviewTabs,
    activePreview,
    stageRect,
    stageWidth,
    setStageNode,
    quickBox,
    savedDockWidth,
    setDragDockWidth,
    dragDockWidthRef,
    dockDragRef,
    dockWidth,
    dockBounds,
    commitDockWidth,
    addTabBtnRef,
    filesMoreBtnRef,
    stripTabsRef,
    stripScrollSides,
    setStripScrollSides,
    inputRef,
    fileInputRef,
    moreBtnRef,
    viewsBtnRef,
    commandBtnRef,
    searchSettingsBtnRef,
    chapterBtnRef,
    chapterDetailBtnRef,
    readingStatsBtnRef,
    listenBtnRef,
    listenSettingsBtnRef,
    wasListenPanelOpenRef,
    chapterListRef,
    readingPos,
    setReadingPos,
    chapterTail,
    setChapterTail,
    chapterFilter,
    setChapterFilter,
    workspaceBtnRef,
    presetBtnRef,
    permissionBtnRef,
    launchingRef,
  }
}
