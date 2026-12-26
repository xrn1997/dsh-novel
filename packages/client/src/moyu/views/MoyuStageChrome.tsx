import { MOYU_MODAL } from '../../ui/shortcuts.js'
import type { CSSProperties, ReactNode } from 'react'
import { isScannedPdfPage } from '@dsh-novel/shared/chapter-text.js'

import { displayChapterTitle } from '../../app/util.js'
import { ctxMenuItemsOf } from './moyu-preview-view.js'
import { MoyuStageHeader } from './MoyuStageHeader.js'
import { MoyuDock } from './MoyuDock.js'
import { MoyuChapterMenus } from './MoyuChapterMenus.js'
import { MoyuListenMenu } from './MoyuListenMenu.js'
import { ListenFromButton } from '../../reader/views/listen-from-paragraph.js'
import { MoyuChromeMenus } from './MoyuChromeMenus.js'
import { MoyuQuickOpen } from './MoyuQuickOpen.js'
import { MoyuPermissionDialog } from './MoyuComposer.js'
import { MoyuChat } from './MoyuChat.js'
import type { MoyuCtxTarget } from './types.js'
import { MOYU_DOCK_DEFAULT_RATIO } from '../geometry.js'
import type { MoyuStageModel } from './MoyuStage.js'

/** 舞台外壳：根层与顶栏 / 文件坞 / 各菜单 / 浮层。正文流与输入座归 `MoyuChat` / `MoyuComposer`。 */
export function MoyuStageChrome({ stage: props }: { stage: MoyuStageModel }): ReactNode {
  const { t, actions } = props.reader

  const rawChapterName = props.reader.toc?.[props.dock.currentChapter]?.name ?? ''
  const currentChapterLabel = displayChapterTitle(rawChapterName, props.dock.currentChapter, t)

  const ctxMenuItems = (target: MoyuCtxTarget): ReactNode =>
    ctxMenuItemsOf({
      target,
      setCtxMenu: props.overlay.setCtxMenu,
      t: t,
      previewTabs: props.overlay.previewTabs,
      closePreviewTab: props.overlay.closePreviewTab,
      closeOtherPreviewTabs: props.overlay.closeOtherPreviewTabs,
      copyPath: props.reader.copyPath,
      previewTabPathOf: props.dock.previewTabPathOf,
      toc: props.reader.toc,
      jump: props.reader.jump,
      openPreviewTab: props.overlay.openPreviewTab,
      openInReader: props.reader.openInReader,
    })

  return (
    <div
      ref={props.overlay.setStageNode}
      className={[
        'novel-moyu-stage',
        props.overlay.dockOpen ? 'has-dock is-dock-open' : '',
        props.overlay.dockFullscreen ? 'is-dock-fullscreen' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-novel-moyu
      role="dialog"
      aria-modal="true"
      data-shortcut-modal={MOYU_MODAL}
      aria-label={`${props.reader.title} · ${t('prefs.readingMode.moyu')}`}
      style={
        {
          ...(props.overlay.stageRect === null
            ? {}
            : {
                left: props.overlay.stageRect.left,
                top: props.overlay.stageRect.top,
                width: props.overlay.stageRect.width,
                height: props.overlay.stageRect.height,
              }),
          // 舞台尚未量到（首帧）且没有记忆宽度时用比例兜底，等实测后换成钳过的像素值。
          '--novel-moyu-dock-w':
            props.overlay.stageRect === null && props.overlay.savedDockWidth === null
              ? `${MOYU_DOCK_DEFAULT_RATIO * 100}%`
              : `${props.overlay.dockWidth}px`,
        } as CSSProperties
      }
    >
      <div className="novel-moyu-shell">
        <main className="novel-moyu-main">
          <MoyuStageHeader
            t={t}
            title={props.reader.title}
            onExitToShelf={() => props.reader.scene.exitToShelf()}
            menu={props.overlay.menu}
            setMenu={props.overlay.setMenu}
            moreBtnRef={props.overlay.moreBtnRef}
            dockOpen={props.overlay.dockOpen}
            setDockOpen={props.overlay.setDockOpen}
            activeTab={props.overlay.activeTab}
            setActiveTab={props.overlay.setActiveTab}
            viewsBtnRef={props.overlay.viewsBtnRef}
          />

          <div className="novel-moyu-body">
            <MoyuChat stage={props} />
          </div>
        </main>

        {props.overlay.dockOpen && <MoyuDock {...props.dock.dockProps} />}
      </div>

      {/* 「从本段听」直接挂舞台根（.novel-moyu-shell 之外）：避开滚动裁剪与层叠上下文，z 序落在正文之上、菜单与遮罩之下。 */}
      <ListenFromButton
        at={props.listenFrom.at}
        variant="moyu"
        buttonHandlers={props.listenFrom.buttonHandlers}
        onClear={props.listenFrom.clear}
        onListen={(at) => props.audio.startMoyuListenFrom(at.chapterIndex, at.paragraphIndex)}
      />

      {props.reader.overlays}

      <MoyuPermissionDialog composer={props.composer} t={t} />

      <MoyuChapterMenus
        t={t}
        menu={props.overlay.menu}
        setMenu={props.overlay.setMenu}
        chapterBtnRef={props.overlay.chapterBtnRef}
        chapterDetailBtnRef={props.overlay.chapterDetailBtnRef}
        readingStatsBtnRef={props.overlay.readingStatsBtnRef}
        chapterFilter={props.overlay.chapterFilter}
        setChapterFilter={props.overlay.setChapterFilter}
        chapterOptions={props.dock.chapterOptions}
        chapterActiveSafe={props.dock.chapterActiveSafe}
        setChapterActive={props.dock.setChapterActive}
        moveChapterActive={props.dock.moveChapterActive}
        jump={props.reader.jump}
        chapterProgressLabel={props.dock.chapterProgressLabel}
        toc={props.reader.toc}
        chapterListRef={props.overlay.chapterListRef}
        currentChapter={props.dock.currentChapter}
        totalChapters={props.dock.totalChapters}
        dockOpen={props.overlay.dockOpen}
        setDockOpen={props.overlay.setDockOpen}
        setActiveDockTab={props.overlay.setActiveDockTab}
        currentChapterLabel={currentChapterLabel}
        hasChapterText={props.dock.hasChapterText}
        chapterFraction={props.dock.chapterFraction}
        currentContent={props.reader.currentContent}
        chapterChars={props.dock.chapterChars}
        chapterMinutes={props.dock.chapterMinutes}
        currentProjection={props.reader.currentProjection}
        readingSlot={props.reader.readingSlot}
        remainingMinutes={props.reader.remainingMinutes}
        bookProgressDetail={props.reader.bookProgressDetail}
        bookProgress={props.reader.bookProgress}
        bookChars={props.reader.bookChars}
        leftChars={props.reader.leftChars}
        averageChapterChars={props.dock.averageChapterChars}
      />

      <MoyuListenMenu
        actions={actions}
        startIsScan={isScannedPdfPage(
          props.reader.state.chapters[props.audio.readout.idleSettingsBinding.chapterIndex],
        )}
        controller={props.overlay.controller}
        listen={props.audio.listen}
        readout={props.audio.readout}
        bookKey={props.reader.bookKey}
        currentChapter={props.dock.currentChapter}
        listenBtnRef={props.overlay.listenBtnRef}
        listenSettingsBtnRef={props.overlay.listenSettingsBtnRef}
        reportTtsError={props.audio.reportTtsError}
        onStartFromReading={props.audio.onStartFromReading}
        locateLiveParagraph={props.reader.locateLiveParagraph}
      />

      <MoyuChromeMenus
        actions={actions}
        t={t}
        menu={props.overlay.menu}
        setMenu={props.overlay.setMenu}
        onClose={props.reader.onClose}
        scene={props.reader.scene}
        onOpenExport={props.reader.onOpenExport}
        importNotesCount={props.reader.importNotesCount}
        listen={props.audio.listen}
        onListen={props.audio.onListen}
        startMoyuListen={props.audio.startMoyuListen}
        prefs={props.reader.prefs}
        setPref={props.reader.setPref}
        setActiveTab={props.overlay.setActiveTab}
        hostPort={props.reader.hostPort}
        workspace={props.composer.workspace}
        selectWorkspace={props.composer.selectWorkspace}
        moreBtnRef={props.overlay.moreBtnRef}
        viewsBtnRef={props.overlay.viewsBtnRef}
        workspaceBtnRef={props.overlay.workspaceBtnRef}
        presetBtnRef={props.overlay.presetBtnRef}
        permissionBtnRef={props.overlay.permissionBtnRef}
        searchSettingsBtnRef={props.overlay.searchSettingsBtnRef}
        addTabBtnRef={props.overlay.addTabBtnRef}
        filesMoreBtnRef={props.overlay.filesMoreBtnRef}
        launchCatalog={props.composer.launchCatalog}
        presetRow={props.composer.presetRow}
        setPresetChoice={props.composer.setPresetChoice}
        permissionRow={props.composer.permissionRow}
        pickPermission={props.composer.pickPermission}
        searchSettingsOpen={props.overlay.searchSettingsOpen}
        setSearchSettingsOpen={props.overlay.setSearchSettingsOpen}
        searchScope={props.overlay.searchScope}
        setSearchScope={props.overlay.setSearchScope}
        setQuickOpen={props.overlay.setQuickOpen}
        openPreviewTab={props.overlay.openPreviewTab}
        currentChapter={props.dock.currentChapter}
        toc={props.reader.toc}
        chaptersOpen={props.overlay.chaptersOpen}
        setChaptersOpen={props.overlay.setChaptersOpen}
        copyPath={props.reader.copyPath}
        title={props.reader.title}
        ctxMenu={props.overlay.ctxMenu}
        setCtxMenu={props.overlay.setCtxMenu}
        renderCtx={ctxMenuItems}
      />

      {props.overlay.toast !== null && (
        <div className="novel-moyu-toast" role="status">
          {props.overlay.toast}
        </div>
      )}

      <MoyuQuickOpen
        open={props.overlay.quickOpen}
        anchor={props.overlay.quickBox}
        entries={props.dock.quickEntries}
        onClose={props.overlay.closeQuickOpen}
        onPick={props.dock.openQuickEntry}
        ignoreRef={props.overlay.addTabBtnRef}
      />
    </div>
  )
}
