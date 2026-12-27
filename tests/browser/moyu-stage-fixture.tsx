import { createRoot } from 'react-dom/client'
import { TTS_DEFAULTS } from '@dsh-novel/shared/wire.js'
import { apiGet } from '../../packages/client/src/app/api.js'
import { DEFAULT_PREFS } from '../../packages/client/src/app/store.js'
import type { ReaderSceneState } from '../../packages/client/src/reader/reader-scene.js'
import type { ReaderSessionState } from '../../packages/client/src/reader/reader-session.js'
import { ttsPlayer } from '../../packages/client/src/tts/player.js'
import { MoyuStage } from '../../packages/client/src/moyu/views/MoyuStage.js'
import { attachMoyuHost, bindMoyuWorkspace, refreshMoyuWorkspaces } from '../../packages/client/src/moyu/host.js'
import { makeFakeMoyuHost } from '../client/moyu/fake-moyu-host.js'

const state: ReaderSessionState = {
  layout: null,
  toc: [
    { name: '第一章', url: 'u1' },
    { name: '第二章', url: 'u2' },
    { name: '第三章', url: 'u3' },
  ],
  navigation: null,
  chapters: [
    { kind: 'text', text: '第一段正文。\n第二段正文。' },
    { kind: 'text', text: '第二章正文。' },
    { kind: 'text', text: '第三章正文。' },
  ],
  loadingIdx: null,
  error: null,
  domRevision: 0,
  currentChapter: 0,
  returnDepth: 0,
}

const sceneState: ReaderSceneState = {
  surface: null,
  note: null,
  askShelf: false,
  seatAdded: false,
  joinBusy: false,
  joinError: null,
  mask: false,
  escOwner: 'none',
}

export interface StageFixture {
  left?: number
  top?: number
  width?: number
  height?: number
  onListenFrom?: (chapterIndex: number, paragraphIndex: number) => void
  dockOpen?: boolean
  workspace?: boolean
  listening?: boolean
  text?: string
  listenParagraph?: number
}

// 浏览器仅运行本地组件和内存工作区，网络边界由布局门拦截。
const host = makeFakeMoyuHost({ launchFaces: true })
export function failUpload(): void {
  const id = host.conversation.attachmentsOf('s-1')[0]?.id
  if (id === undefined) throw new Error('missing draft file')
  host.conversation.setUploadStates({ [id]: { status: 'error', message: '网络中断' } })
}

export function mount({
  left = 0,
  top = 0,
  width,
  height,
  onListenFrom = () => {},
  dockOpen = true,
  workspace = false,
  listening = false,
  text,
  listenParagraph = 1,
}: StageFixture): void {
  const container = document.querySelector('[data-novel-scope]')
  if (container === null) throw new Error('missing panel')
  if (workspace) {
    attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    bindMoyuWorkspace('w-1')
  }
  const session = { requestJump: () => {}, waitingForShelf: false, pageTargetPlaced: () => {} }
  const scene = { toggle: () => {}, exitToShelf: () => {} }
  // 听书控制器的进料：真播放层的 store 先落到「正在听」状态，使第四格渲染出在听态读数。
  if (listening)
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: listenParagraph,
      paragraphCount: text?.split('\n').length ?? 3,
      playing: true,
      rate: 1,
      engineId: TTS_DEFAULTS.engineId,
      mode: 'bytes',
    })
  createRoot(container).render(
    <div data-novel-main style={{ position: 'absolute', inset: `${top}px 0 0 ${left}px`, width, height }}>
      <MoyuStage
        session={session}
        sourceId="s1"
        bookKey="k1"
        title="几何样本书"
        state={
          text === undefined ? state : { ...state, chapters: [{ kind: 'text', text }, ...state.chapters.slice(1)] }
        }
        prefs={{ ...DEFAULT_PREFS, readingMode: 'moyu', moyuReveal: 'instant' }}
        follow={{
          yielded: false,
          takeOver: () => {},
          resume: () => {},
          syncPlayback: () => ({ follow: false, explicit: false, jumpTo: null }),
        }}
        scene={scene}
        sceneState={sceneState}
        listen={{
          showing: listening,
          active: listening,
          busy: listening,
          chapterIndex: 0,
          paragraphIndex: listenParagraph,
        }}
        importNotesCount={0}
        onOpenExport={() => {}}
        onListen={() => {}}
        onStartFromReading={() => {}}
        onListenFrom={onListenFrom}
        onClose={() => {}}
        onNavigate={() => {}}
        onTtsError={(cause) => {
          throw cause
        }}
        apiGet={apiGet}
        defaultDockOpen={dockOpen}
      />
    </div>,
  )
}
