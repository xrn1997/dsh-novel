import { type CSSProperties, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { apiGet } from '../../packages/client/src/app/api.js'
import { BookStage } from '../../packages/client/src/reader/views/BookStage.js'
import { ChapterBody } from '../../packages/client/src/reader/views/ChapterBody.js'
import {
  ListenFromButton,
  useListenFromParagraph,
} from '../../packages/client/src/reader/views/listen-from-paragraph.js'
import { TtsBar } from '../../packages/client/src/tts/TtsBar.js'
import { ttsPlayer } from '../../packages/client/src/tts/player.js'
import { mount as mountMoyu } from './moyu-stage-fixture.js'

export interface FixtureConfig {
  variant: 'page' | 'scroll' | 'moyu'
  spread?: number
  narrow?: boolean
  alignWithHint?: boolean
  fontSize?: number
  stageLeft?: number
  stageTop?: number
  stageWidth?: number
  stageHeight?: number
  withTtsBar?: boolean
  decorated?: 'list' | 'blockquote'
}

type Start = { chapterIndex: number; paragraphIndex: number }
export const starts: Start[] = []
const record = ({ chapterIndex, paragraphIndex }: Start) => {
  starts.push({ chapterIndex, paragraphIndex })
}
const longParagraph = '这是一段用来测试多栏跨页长段落定位的正文内容，它在多栏排版中会继续换栏显示。'.repeat(180)
const scrollingText = Array.from(
  { length: 32 },
  (_, i) => `第 ${i + 1} 段：这是一段用于悬停与拖选验证的连续滚动正文内容，篇幅足够长以便滚动容器真的可滚。`,
).join('\n')
const nothing = () => {}

function Paper({ variant, fontSize = 18, narrow, withTtsBar }: FixtureConfig) {
  const paged = variant === 'page'
  const reader = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const top = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const chapters = useRef<Array<HTMLDivElement | null>>([])
  const from = useListenFromParagraph({
    containerRef: body,
    mountRef: reader,
    kind: paged ? 'page' : 'scroll',
    ...(paged
      ? { clipSelector: '[data-novel-spread]', stageSelector: '[data-novel-book-stage]' }
      : {
          topInset: () => top.current?.getBoundingClientRect().height ?? 0,
          bottomInset: () => bottom.current?.getBoundingClientRect().height ?? 0,
        }),
    liveActive: false,
    suppressed: false,
  })
  return (
    <div className="novel-main" data-novel-main style={{ height: '100vh' }}>
      <div
        ref={reader}
        className={paged ? 'novel-rdr is-paged' : 'novel-rdr'}
        style={
          {
            [paged ? 'height' : 'minHeight']: '100vh',
            '--novel-paper': '#f7f3e8',
            '--novel-paper-ink': '#222222',
          } as CSSProperties
        }
      >
        <div ref={top} className="novel-rdr-bar" style={{ minHeight: 48, flex: 'none' }} />
        <div data-fixture-paper className="novel-rdr-main">
          {paged ? (
            <BookStage
              bookKey="k1"
              state={{
                currentChapter: 0,
                toc: [{ name: '第一章', url: '1' }],
                chapters: [{ kind: 'text', text: longParagraph }],
                loadingIdx: null,
                error: null,
              }}
              prefs={{
                fontSize,
                lineHeight: 1.8,
                measure: 680,
                pageColumns: narrow ? 'single' : 'double',
                pageAnimation: 'none',
                paperColor: '#ffffff',
              }}
              session={{
                currentPosition: { chapterIndex: 0, offsetRatio: 0 },
                requestJump: () => {},
                reportPosition: () => {},
                pageTargetPlaced: () => {},
                takeModeAnchorFor: () => null,
              }}
              anchors={{ chapterRefs: chapters, bodyRef: body, stageProbeRef: { current: null } }}
              listenParagraph={null}
              listenFollowing={false}
              keyboardBlocked={false}
              onNavigate={nothing}
              onUserIntent={nothing}
            />
          ) : (
            <div
              ref={body}
              className="novel-rdr-body"
              style={{ fontSize, lineHeight: 1.8, '--novel-measure': '680px' } as CSSProperties}
            >
              {withTtsBar && <div data-spacer aria-hidden="true" />}
              <div data-chapter="0">
                <ChapterBody
                  content={{ kind: 'text', text: scrollingText }}
                  bookKey="k1"
                  onNavigate={nothing}
                  listenParagraph={null}
                />
              </div>
            </div>
          )}
        </div>
        <ListenFromButton
          at={from.at}
          variant="paper"
          buttonHandlers={from.buttonHandlers}
          onClear={from.clear}
          onListen={record}
        />
        {withTtsBar && (
          <TtsBar
            rootRef={bottom}
            darkController={false}
            apiGet={apiGet}
            pushError={nothing}
            onLocate={nothing}
            onStartFromReading={nothing}
          />
        )}
      </div>
    </div>
  )
}

export function mount(config: FixtureConfig) {
  if (config.variant === 'moyu') {
    const text =
      config.decorated === 'list'
        ? '清单如下。\n红茶。\n咖啡。'
        : config.decorated === 'blockquote'
          ? '对话如下。\n“走吧。”\n“好。”'
          : '第一段是用于选择和朗读的普通段落。\n第二段用来验证输入座附近的悬停按钮。\n第三段用于选择。'
    mountMoyu({
      left: config.stageLeft ?? 0,
      top: config.stageTop ?? 0,
      ...(config.stageWidth === undefined ? {} : { width: config.stageWidth }),
      ...(config.stageHeight === undefined ? {} : { height: config.stageHeight }),
      dockOpen: false,
      text,
      onListenFrom: (chapterIndex, paragraphIndex) => record({ chapterIndex, paragraphIndex }),
    })
    return
  }
  const root = document.querySelector('[data-novel-scope]')
  if (!root) throw new Error('缺少阅读面板')
  if (config.withTtsBar) {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 0,
      paragraphCount: scrollingText.split('\n').length,
    })
  }
  createRoot(root).render(<Paper {...config} />)
}
