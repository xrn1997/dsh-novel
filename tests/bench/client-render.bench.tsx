// @vitest-environment jsdom
import { createRef, Profiler } from 'react'
import { cleanup, render } from '@testing-library/react'
import { describe, test } from 'vitest'
import { planarNavigation, type ChapterEntry, type SourcePublic } from '@dsh-novel/shared/wire.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { CopyProvider } from '../../packages/client/src/copy/index.js'
import { SourceList } from '../../packages/client/src/sources/views/SettingsSourceList.js'
import { ReaderTocDrawer } from '../../packages/client/src/reader/views/ReaderTocDrawer.js'
import { MoyuFilesTree } from '../../packages/client/src/moyu/views/MoyuFilesTree.js'
import { makeDeps } from '../client/fake-deps.js'

const sources200: SourcePublic[] = Array.from({ length: 200 }, (_, i) => ({
  id: `s-${i}`,
  name: `测试书源 ${String(i).padStart(3, '0')}`,
  baseUrl: `https://s${i}.example`,
  enabled: i % 2 === 0,
  aiSearch: false,
  groups: ['精选'],
  type: 'text',
  status: 'verified',
  importedAt: i,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities: DEFAULT_CAPABILITIES,
}))

const toc3000: ChapterEntry[] = Array.from({ length: 3000 }, (_, i) => ({
  index: i,
  name: `第${i + 1}章 风云再起`,
  url: `/ch/${i}`,
}))
const nav3000 = planarNavigation(toc3000)

const moyuChapters1000 = Array.from({ length: 1000 }, (_, i) => ({
  index: i,
  fileName: `chapter-${String(i + 1).padStart(4, '0')}.ts`,
}))

const deps = makeDeps()
const noop = (): void => {}
const visitedSet = new Set<number>([0, 1, 2])

const logResult = (r: { name: string; latency: { mean: number; p99: number }; throughput: { mean: number } }): void => {
  console.log(
    `[BENCH] ${r.name} | mean=${r.latency.mean.toFixed(3)}ms | p99=${r.latency.p99.toFixed(3)}ms | ops/s=${r.throughput.mean.toFixed(1)}`,
  )
}

describe('client UI render hotspots', () => {
  test('SourceList re-render x 5 ticks with 200 sources', async ({ bench }) => {
    const r = await bench('SourceList 5 ticks (200 sources)', () => {
      let commits = 0
      const view = render(
        <CopyProvider>
          <Profiler
            id="sources"
            onRender={() => {
              commits += 1
            }}
          >
            <SourceList sources={sources200} job={null} onChanged={noop} onProbe={noop} onImport={noop} deps={deps} />
          </Profiler>
        </CopyProvider>,
      )
      for (let tick = 0; tick < 5; tick++) {
        view.rerender(
          <CopyProvider>
            <Profiler
              id="sources"
              onRender={() => {
                commits += 1
              }}
            >
              <SourceList sources={sources200} job={null} onChanged={noop} onProbe={noop} onImport={noop} deps={deps} />
            </Profiler>
          </CopyProvider>,
        )
      }
      if (commits === 0) throw new Error('expected commits')
      cleanup()
    }).run({ time: 300, iterations: 5 })
    logResult(r)
  })

  test('ReaderTocDrawer mount with 3,000 chapters', async ({ bench }) => {
    const r = await bench('ReaderTocDrawer mount (3k chapters)', () => {
      render(
        <CopyProvider>
          <ReaderTocDrawer
            drawerRef={createRef()}
            darkController={false}
            toc={toc3000}
            items={nav3000}
            matchedLeaves={3000}
            totalLeaves={3000}
            query=""
            activeId={null}
            onQueryChange={noop}
            onLocateCurrent={noop}
            onClose={noop}
            onNavigate={noop}
          />
        </CopyProvider>,
      )
      cleanup()
    }).run({ time: 300, iterations: 5 })
    logResult(r)
  })

  test('MoyuFilesTree mount + 5 ticks with 1,000 chapters', async ({ bench }) => {
    const r = await bench('MoyuFilesTree 5 ticks (1k chapters)', () => {
      const view = render(
        <CopyProvider>
          <MoyuFilesTree
            treeRef={createRef()}
            chaptersOpen={true}
            setChaptersOpen={noop}
            filteredChapters={moyuChapters1000}
            filteredRootRows={[]}
            currentChapter={0}
            visited={visitedSet}
            filter=""
            jumpFromTree={noop}
            openPreviewTab={noop}
            setCtxMenu={noop}
            t={(k) => k}
          />
        </CopyProvider>,
      )
      for (let tick = 0; tick < 5; tick++) {
        view.rerender(
          <CopyProvider>
            <MoyuFilesTree
              treeRef={createRef()}
              chaptersOpen={true}
              setChaptersOpen={noop}
              filteredChapters={moyuChapters1000}
              filteredRootRows={[]}
              currentChapter={0}
              visited={visitedSet}
              filter=""
              jumpFromTree={noop}
              openPreviewTab={() => {}}
              setCtxMenu={noop}
              t={(k) => k}
            />
          </CopyProvider>,
        )
      }
      cleanup()
    }).run({ time: 300, iterations: 5 })
    logResult(r)
  })
})
