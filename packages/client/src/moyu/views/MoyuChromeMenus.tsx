import { Icon } from '../../ui/icons.js'
/** 舞台右缘的通用弹层：更多 / 视图 / 工作区 / 预设 / 访问模式 / 搜索范围 / 加号 / 文件「更多」/ 右键菜单。
 *  状态与触发器 ref 走外壳/输入域上下文切片，菜单只订阅自己渲染的字段。 */
import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { setPref } from '../../app/store.js'
import { isPermissionSelectable, permissionDescription, permissionText, presetText } from '../choices.js'
import { openPluginList } from '../host.js'
import { MOYU_README_NAME, chapterFileName } from '../stream.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { ctxMenuItemsOf } from './moyu-preview-view.js'
import { previewTabPathOf as previewTabPathOfOf } from './moyu-preview-view.js'
import type { MoyuCtxMenu, MoyuCtxTarget } from './types.js'
import { PermissionModeIcon, PinwheelIcon, SlidersIcon } from './moyu-icons.js'
import { MoyuMenu } from './moyu-menu.js'
import { useComposerSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'
import { moyuDraftAudioOverrides } from './stage-shell-view.js'
import type { ListenStartOptions } from '../../tts/player.js'

/** 只渲染：状态 / 命令来自舞台上下文；`MoyuMenu` 关闭时自己回 `null`，挂载语义与原实现一致。 */
export function MoyuChromeMenus(): ReactNode {
  const runtime = useMoyuRuntime()
  const { props, shell, refs, reader, composer, chat } = runtime
  const t = useCopy()
  const menu = useShellSlice((s) => s.menu)
  const searchSettingsOpen = useShellSlice((s) => s.searchSettingsOpen)
  const searchScope = useShellSlice((s) => s.searchScope)
  const chaptersOpen = useShellSlice((s) => s.chaptersOpen)
  const ctxMenu = useShellSlice((s) => s.ctxMenu)
  const previewTabs = useShellSlice((s) => s.previewTabs)
  const listenDraft = useShellSlice((s) => s.listenDraft)
  const hostPort = useComposerSlice((s) => s.hostPort)
  const workspace = useComposerSlice((s) => s.workspace)
  const launchCatalog = useComposerSlice((s) => s.launchCatalog)
  const presetRow = useComposerSlice((s) => s.presetRow)
  const permissionRow = useComposerSlice((s) => s.permissionRow)

  const onClose = props.onClose
  const scene = reader.scene
  const onOpenExport = props.onOpenExport
  const actions = reader.actions
  const importNotesCount = reader.importNotesCount
  const listen = reader.listen
  const onListen = props.onListen
  const prefs = props.prefs
  const title = reader.title
  const toc = reader.state.toc
  const currentChapter = reader.state.currentChapter
  const setMenu = (next: MoyuMenuKey): void => {
    if (next === null) shell.closeMenu()
    else shell.openMenu(next)
  }
  const setActiveTab = (tab: 'chat' | 'trajectory'): void => shell.selectViewTab(tab)
  const selectWorkspace = composer.selectWorkspace.bind(composer)
  const setPresetChoice = (id: string | null): void => composer.selectPreset(id)
  const pickPermission = composer.pickPermission.bind(composer)
  const setSearchSettingsOpen = (open: boolean): void => {
    if (!open) shell.closeSearchSettings()
  }
  const setSearchScope = (scope: 'name' | 'nameBody'): void => shell.changeSearchScope(scope)
  const setQuickOpen = (open: boolean): void => {
    if (open) shell.openQuickOpen()
    else shell.closeQuickOpen()
  }
  const openPreviewTab = (target: Parameters<typeof shell.openPreviewTab>[0]): void => shell.openPreviewTab(target)
  const setChaptersOpen = (fn: (open: boolean) => boolean): void => {
    const current = shell.state.chaptersOpen
    if (fn(current) !== current) shell.toggleChaptersOpen()
  }
  const copyPath = (path: string): void => composer.copyPath(path)
  const setCtxMenu = (menuValue: MoyuCtxMenu | null): void => {
    if (menuValue === null) shell.closeCtxMenu()
    else shell.openCtxMenu(menuValue)
  }
  const startMoyuListen = (ignoreDraftTarget = false): void => {
    const opts: ListenStartOptions = { ...moyuDraftAudioOverrides(listenDraft) }
    void ignoreDraftTarget
    shell.closeListenPanel()
    onListen(Object.keys(opts).length > 0 ? opts : undefined)
  }
  const previewTabPathOf = (tab: Parameters<typeof previewTabPathOfOf>[0]): string => previewTabPathOfOf(tab, toc)
  const renderCtx = (target: MoyuCtxTarget): ReactNode =>
    ctxMenuItemsOf({
      target,
      setCtxMenu: (value: null) => setCtxMenu(value),
      t,
      previewTabs,
      closePreviewTab: (id: string) => shell.closePreviewTab(id),
      closeOtherPreviewTabs: (id: string) => shell.closeOtherPreviewTabs(id),
      copyPath,
      previewTabPathOf,
      toc,
      jump: (index: number) => {
        chat.jump(index)
      },
      openPreviewTab,
      openInReader: chat.openInReader,
    })

  const moreBtnRef = refs.moreBtn
  const viewsBtnRef = refs.viewsBtn
  const workspaceBtnRef = refs.workspaceBtn
  const presetBtnRef = refs.presetBtn
  const permissionBtnRef = refs.permissionBtn
  const searchSettingsBtnRef = refs.searchSettingsBtn
  const addTabBtnRef = refs.addTabBtn
  const filesMoreBtnRef = refs.filesMoreBtn

  /** 0.4+ 宿主允许多个工作区重名；同名项在菜单里附主目录路径以便区分，唯一标题保持单行紧凑展示。 */
  const duplicateWorkspaceTitles = new Set<string>()
  const seenWorkspaceTitles = new Set<string>()
  for (const option of workspace.options) {
    if (seenWorkspaceTitles.has(option.title)) duplicateWorkspaceTitles.add(option.title)
    else seenWorkspaceTitles.add(option.title)
  }

  return (
    <>
      <MoyuMenu
        open={menu === 'more'}
        trigger={moreBtnRef.current}
        align="end"
        ariaLabel={t('reader.moyu.more')}
        onClose={() => setMenu(null)}
      >
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            onClose()
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.close')}</span>
          </span>
          <span className="novel-moyu-menu-shortcut">{t('reader.moyu.shortcut.esc')}</span>
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          disabled={actions.pending}
          onClick={() => {
            setMenu(null)
            scene.toggle('prefs')
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <SlidersIcon />
            <span>{t('reader.moyu.menu.prefs')}</span>
          </span>
          <span className="novel-moyu-menu-shortcut">{t('reader.moyu.shortcut.aa')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          disabled={!actions.canExport}
          title={actions.pending ? t('reader.tocLoading') : undefined}
          onClick={() => {
            setMenu(null)
            onOpenExport()
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <Icon name="download" />
            <span>{t('reader.moyu.menu.export')}</span>
          </span>
        </button>
        {importNotesCount > 0 && (
          <button
            type="button"
            role="menuitem"
            className="novel-moyu-menu-item"
            onClick={() => {
              setMenu(null)
              scene.toggle('importNotes')
            }}
          >
            <span className="novel-moyu-menu-item-left">
              <Icon name="info" />
              <span>{t('reader.moyu.menu.importNotes', { n: importNotesCount })}</span>
            </span>
            <span className="novel-moyu-menu-badge">{importNotesCount}</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          disabled={!listen.showing && !actions.canListen}
          title={!listen.showing && actions.scan ? t('reader.pdf.noTextListen') : undefined}
          onClick={() => {
            setMenu(null)
            if (listen.showing) onListen()
            else startMoyuListen(true)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <Icon name="listen" />
            <span>{t('reader.moyu.menu.listen')}</span>
          </span>
          {listen.showing && (
            <span className="novel-moyu-menu-badge">
              <Icon name="check" size={13} />
              {t('reader.moyu.menu.ttsOn')}
            </span>
          )}
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <div className="novel-moyu-menu-group">{t('reader.moyu.menu.styleGroup')}</div>
        {(['dsh', 'compact', 'clean'] as const).map((style) => (
          <button
            key={style}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.moyuStyle === style}
            className="novel-moyu-menu-item"
            onClick={() => {
              setMenu(null)
              setPref({ moyuStyle: style })
            }}
          >
            <span className="novel-moyu-menu-item-left">
              <span>
                {style === 'dsh'
                  ? t('reader.moyu.model.style.dsh')
                  : style === 'compact'
                    ? t('reader.moyu.model.style.compact')
                    : t('reader.moyu.model.style.clean')}
              </span>
            </span>
            {prefs.moyuStyle === style && <Icon name="check" />}
          </button>
        ))}
        <div className="novel-moyu-menu-sep" role="separator" />
        <div className="novel-moyu-menu-group">{t('reader.moyu.menu.revealGroup')}</div>
        {(['stream', 'instant'] as const).map((effort) => (
          <button
            key={effort}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.moyuReveal === effort}
            className="novel-moyu-menu-item"
            onClick={() => {
              setMenu(null)
              setPref({ moyuReveal: effort })
            }}
          >
            <span className="novel-moyu-menu-item-left">
              <span>
                {effort === 'stream' ? t('reader.moyu.model.effort.stream') : t('reader.moyu.model.effort.instant')}
              </span>
            </span>
            {prefs.moyuReveal === effort && <Icon name="check" />}
          </button>
        ))}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'views'}
        trigger={viewsBtnRef.current}
        ariaLabel={t('reader.moyu.moreViews')}
        onClose={() => setMenu(null)}
      >
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            setActiveTab('chat')
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.chatTab')}</span>
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            setActiveTab('trajectory')
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.trajectoryTab')}</span>
          </span>
        </button>
        {hostPort?.pluginNavigation !== undefined && (
          <>
            <div className="novel-moyu-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="novel-moyu-menu-item"
              onClick={() => {
                setMenu(null)
                openPluginList(hostPort)
              }}
            >
              <span className="novel-moyu-menu-item-left">
                <PinwheelIcon />
                <span>{t('reader.moyu.moreViews.browsePlugins')}</span>
              </span>
            </button>
          </>
        )}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'workspace'}
        trigger={workspaceBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.workspace.menuAria')}
        onClose={() => setMenu(null)}
      >
        {workspace.options.map((option) => {
          const disambiguatePath = duplicateWorkspaceTitles.has(option.title) ? option.path : undefined
          return (
            <button
              key={option.workspaceId}
              type="button"
              role="menuitem"
              className="novel-moyu-menu-item"
              title={disambiguatePath}
              aria-label={
                disambiguatePath !== undefined
                  ? t('reader.moyu.workspace.selectHintWithPath', { title: option.title, path: disambiguatePath })
                  : t('reader.moyu.workspace.selectHint', { title: option.title })
              }
              onClick={() => selectWorkspace(option)}
            >
              {disambiguatePath !== undefined ? (
                <span className="novel-moyu-menu-item-left novel-moyu-menu-item-stack">
                  <span className="novel-moyu-menu-item-title">{option.title}</span>
                  <span className="novel-moyu-menu-item-desc">{disambiguatePath}</span>
                </span>
              ) : (
                <span className="novel-moyu-menu-item-left">
                  <span>{option.title}</span>
                </span>
              )}
              {workspace.boundId === option.workspaceId && <Icon name="check" />}
            </button>
          )
        })}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'preset' && presetRow !== null}
        trigger={presetBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.launch.presetMenuAria')}
        onClose={() => setMenu(null)}
      >
        {(launchCatalog.presets ?? []).map((preset) => {
          const text = presetText(preset, t)
          const checked = presetRow?.id === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="novel-moyu-menu-item"
              onClick={() => {
                setMenu(null)
                setPresetChoice(preset.id)
              }}
            >
              <span className="novel-moyu-menu-item-left novel-moyu-menu-item-stack">
                <span className="novel-moyu-menu-item-title">{text.name}</span>
                <span className="novel-moyu-menu-item-desc">
                  {text.description ?? t('reader.moyu.launch.presetNoDescription')}
                </span>
              </span>
              {checked && <Icon name="check" />}
            </button>
          )
        })}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'permission'}
        trigger={permissionBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.launch.permissionMenuAria')}
        onClose={() => setMenu(null)}
      >
        {(launchCatalog.permissions?.options ?? []).map((option) => {
          const checked = permissionRow?.value === option.value
          const description = permissionDescription(option, t)
          return (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              disabled={!isPermissionSelectable(option)}
              className="novel-moyu-menu-item"
              title={description}
              onClick={() => pickPermission(option)}
            >
              <span className="novel-moyu-menu-item-left">
                <PermissionModeIcon value={option.value} />
                <span>{permissionText(option, t)}</span>
                {option.value === 'auto' && (
                  <span className="novel-moyu-menu-badge">{t('reader.moyu.launch.permAutoBadge')}</span>
                )}
              </span>
              {checked && <Icon name="check" />}
            </button>
          )
        })}
      </MoyuMenu>

      <MoyuMenu
        open={searchSettingsOpen}
        trigger={searchSettingsBtnRef.current}
        ariaLabel={t('reader.moyu.search.settings')}
        onClose={() => setSearchSettingsOpen(false)}
      >
        <div className="novel-moyu-menu-group">{t('reader.moyu.search.scope')}</div>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={searchScope === 'name'}
          className="novel-moyu-menu-item"
          onClick={() => {
            setSearchScope('name')
            setSearchSettingsOpen(false)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.search.scopeName')}</span>
          </span>
          {searchScope === 'name' && <Icon name="check" />}
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={searchScope === 'nameBody'}
          className="novel-moyu-menu-item"
          onClick={() => {
            setSearchScope('nameBody')
            setSearchSettingsOpen(false)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.search.scopeNameBody')}</span>
          </span>
          {searchScope === 'nameBody' && <Icon name="check" />}
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'dockAdd'}
        trigger={addTabBtnRef.current}
        ariaLabel={t('reader.moyu.openFile')}
        onClose={() => setMenu(null)}
      >
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            setQuickOpen(true)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <Icon name="search" />
            <span>{t('reader.moyu.quickOpen')}</span>
          </span>
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            openPreviewTab({ kind: 'readme' })
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{MOYU_README_NAME}</span>
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            openPreviewTab({ kind: 'chapter', chapterIndex: currentChapter })
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{chapterFileName(currentChapter, toc?.[currentChapter]?.name ?? '')}</span>
          </span>
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'filesMore'}
        trigger={filesMoreBtnRef.current}
        ariaLabel={t('reader.moyu.files.more')}
        onClose={() => setMenu(null)}
      >
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            setChaptersOpen((value) => !value)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}</span>
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => {
            setMenu(null)
            copyPath(title)
          }}
        >
          <span className="novel-moyu-menu-item-left">
            <span>{t('reader.moyu.files.copyRoot')}</span>
          </span>
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={ctxMenu !== null}
        point={ctxMenu === null ? undefined : { x: ctxMenu.x, y: ctxMenu.y }}
        ariaLabel={ctxMenu?.target.kind === 'tab' ? t('reader.moyu.ctx.tabAria') : t('reader.moyu.files.more')}
        onClose={() => setCtxMenu(null)}
      >
        {ctxMenu === null ? null : renderCtx(ctxMenu.target)}
      </MoyuMenu>
    </>
  )
}
