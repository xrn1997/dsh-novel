import type { CSSProperties, ReactNode, RefObject } from 'react'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { ExportRunState } from '../../app/export-run.js'
import { plural, useCopy } from '../../copy/index.js'
import { displayChapterTitle } from '../../app/util.js'
import type { ReaderSurface } from '../reader-surfaces.js'

/**
 * 阅读器顶条（sticky 控制器层）：返回 / 书名与章读数 / 导入说明 / 下载 / Aa / 目录 / 听书 + 章进度。
 *
 * 三条口径：
 *  ① **只摆当场面**：面板与遮罩在同一条内置还是浮在外层由视图给（`exportPanel` / `prefsPanel`
 *     两个槽位原样落在工具栏内部——面板是工具栏的子元素是 stacking context 的结构前提，见 CTRL_Z）；
 *  ② **条高即阅读遮挡**：`barRef` 由视图持有，条本身不量高度（阅读位置一律按「条下方第一行」算）；
 *  ③ **读数归视图**：章名/章号/听书态都是 props，条自己不推导任何阅读时序。
 */
export function ReaderTopBar(props: {
  barRef: RefObject<HTMLDivElement | null>
  toolbarZ: number
  darkController: boolean
  title: string
  toc: ChapterEntry[] | null
  currentChapter: number
  returnDepth: number
  /** 当场面（`null` = 无浮层）：只用来打 `aria-expanded`，开合归视图命令。 */
  surface: ReaderSurface | null
  hasImportNotes: boolean
  importNotesCount: number
  exportState: ExportRunState
  listening: boolean
  /** 导出面板（视图给）：只在非摸鱼模式下渲染，且必须是工具栏的子元素。 */
  exportPanel: ReactNode
  /** Aa 面板（视图给）：同样挂在工具栏内部。 */
  prefsPanel: ReactNode
  onExitToShelf: () => void
  onBackOrigin: () => void
  onToggleImportNotes: () => void
  onExport: () => void
  onTogglePrefs: () => void
  onToggleToc: () => void
  onListen: () => void
}): ReactNode {
  const {
    barRef,
    toolbarZ,
    darkController,
    title,
    toc,
    currentChapter,
    returnDepth,
    surface,
    hasImportNotes,
    importNotesCount,
    exportState,
    listening,
    exportPanel,
    prefsPanel,
    onExitToShelf,
    onBackOrigin,
    onToggleImportNotes,
    onExport,
    onTogglePrefs,
    onToggleToc,
    onListen,
  } = props
  const t = useCopy()
  /** 下载钮的运行中标题：范围 > 全本（流未报总章数时只说「整本」）> 空闲态入口名。 */
  const exportTitle = exportState.running
    ? exportState.range === null
      ? exportState.total === ''
        ? t('reader.export.whole')
        : plural(t, Number(exportState.total), 'reader.export.whole.one', 'reader.export.whole.other', {
            total: exportState.total,
          })
      : t('reader.export.rangeToolbar', { from: exportState.range.from, to: exportState.range.to })
    : t('reader.export.open')
  return (
    <div
      ref={barRef}
      className={darkController ? 'novel-dark novel-rdr-bar' : 'novel-rdr-bar'}
      style={{ position: 'sticky', top: 0, zIndex: toolbarZ }}
    >
      <div className="novel-rdr-left">
        <button type="button" className="novel-rdr-ctl" aria-label={t('reader.shelf')} onClick={onExitToShelf}>
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M10 3 5 8l5 5" />
          </svg>
          <span className="novel-rdr-back-label">{t('reader.shelf')}</span>
        </button>
        {/* 正文内链的返回入口：**一次返回一条**；没押返回项时不渲染——不给点了没反应的按钮。 */}
        {returnDepth > 0 && (
          <button
            type="button"
            className="novel-rdr-ctl novel-rdr-back-origin"
            onClick={onBackOrigin}
            title={t('reader.backToOriginTitle')}
          >
            {t('reader.backToOrigin')}
          </button>
        )}
      </div>
      {/* 读数居中：书名副位、章名与 N/M 主位；点击直接开合目录。 */}
      <button
        type="button"
        className="novel-rdr-context novel-rdr-title"
        title={t('reader.openContents')}
        aria-expanded={surface === 'toc'}
        onClick={onToggleToc}
      >
        <span className="novel-rdr-book">{title}</span>
        <span className="novel-rdr-chap-row">
          {toc === null ? (
            <span className="novel-rdr-chap">{t('reader.tocLoading')}</span>
          ) : (
            <>
              <span className="novel-rdr-chap">
                {toc[currentChapter] === undefined
                  ? ''
                  : displayChapterTitle(toc[currentChapter].name, currentChapter, t)}
              </span>
              <span className="novel-rdr-pos">
                {currentChapter + 1} / {toc.length}
              </span>
            </>
          )}
        </span>
      </button>
      <div className="novel-rdr-acts">
        {/* 导入说明入口：**只在真有持久告警的本地书上出现**；面板只读，不重复取数、不写进度。 */}
        {hasImportNotes && (
          <button
            type="button"
            className="novel-rdr-ctl"
            aria-expanded={surface === 'importNotes'}
            aria-label={t('reader.importNotes')}
            onClick={onToggleImportNotes}
            title={plural(t, importNotesCount, 'reader.importNotesTitle.one', 'reader.importNotesTitle.other')}
          >
            {t('reader.importNotes')}
          </button>
        )}
        <button
          type="button"
          className={exportState.running ? 'novel-rdr-ctl is-running' : 'novel-rdr-ctl'}
          onClick={onExport}
          title={exportTitle}
        >
          {exportState.running ? (
            t('reader.export.toolbarRunning', { kb: exportState.kb })
          ) : (
            <>
              <svg aria-hidden="true" viewBox="0 0 16 16">
                <path d="M8 2.5v8m0 0L5 7.5M8 10.5l3-3M3 13h10" />
              </svg>
              {t('reader.download')}
            </>
          )}
        </button>
        {/* 导出面板与 Aa／目录／注释／导入说明永不同场：互斥判据在 `reader-surfaces`，这里只摆当场面 */}
        {exportPanel}
        {/* 互斥与「再点同一颗就收场」判据在 `reader-surfaces`；工具栏在遮罩之上，各面自己的钮负责收场。 */}
        <button
          type="button"
          className="novel-rdr-ctl novel-rdr-ctl-aa"
          aria-expanded={surface === 'prefs'}
          aria-label={t('reader.settings')}
          onClick={onTogglePrefs}
          title={t('reader.settings')}
        >
          {t('reader.moyu.shortcut.aa')}
        </button>
        <button
          type="button"
          className="novel-rdr-ctl"
          aria-expanded={surface === 'toc'}
          aria-label={t('reader.contents')}
          onClick={onToggleToc}
          title={toc === null ? t('reader.contents') : t('reader.contentsWithCount', { n: toc.length })}
        >
          {t('reader.contents')}
        </button>
        <span className="novel-rdr-sep" aria-hidden="true" />
        {/* 听书 pill：起播入口与本书播放中的暂停/继续；选中态才用 brand。 */}
        <button
          type="button"
          className={listening ? 'novel-rdr-ctl novel-tts-on' : 'novel-rdr-ctl'}
          aria-pressed={listening}
          aria-label={t('tts.listen')}
          title={t('tts.listen')}
          onClick={onListen}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M3 9a5 5 0 0 1 10 0" />
            <rect x="2" y="9" width="2.6" height="4.6" rx="1.3" />
            <rect x="11.4" y="9" width="2.6" height="4.6" rx="1.3" />
          </svg>
          {t('tts.listen')}
        </button>
        {prefsPanel}
      </div>
      {/* 章进度：跨章才动；章内百分比刻意不做——那是每帧量，会让整棵阅读器每帧重渲染。 */}
      <i
        className="novel-rdr-trail"
        aria-hidden="true"
        style={
          {
            '--novel-pct': String(
              toc === null || toc.length === 0 ? 0 : Math.min(1, Math.max(0, (currentChapter + 1) / toc.length)),
            ),
          } as CSSProperties
        }
      />
    </div>
  )
}
