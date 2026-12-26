import { Icon } from '../../ui/icons.js'
/** 舞台右缘的通用弹层：更多 / 视图 / 工作区 / 预设 / 访问模式 / 搜索范围 / 加号 / 文件「更多」/ 右键菜单。
 *  从 `MoyuStage.tsx` 原样搬出的 `<MoyuMenu>` 子树，只搬家不改行为：`MoyuMenu` 的
 *  open / trigger / onClose 与每条菜单项的 `setMenu(null)` 时序都保持原样。
 *  状态、trigger refs 与 `ctxMenuItems` 仍住舞台——后者读大量舞台状态，故以 `renderCtx` 传入。 */
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import type { Prefs } from '../../app/store.js'
import type { ReaderScene } from '../../reader/reader-scene.js'
import type { PageActions } from '../../reader/reading-layout.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import type { MoyuLaunchCatalog, MoyuPermissionOption, MoyuPresetOption } from '../choices.js'
import { isPresetOffered, permissionDescription, permissionText, presetText } from '../choices.js'
import type { MoyuHostPort, MoyuWorkspaceOption, MoyuWorkspaceState } from '../host.js'
import { openPluginList } from '../host.js'
import { MOYU_README_NAME, chapterFileName } from '../stream.js'
import type { MoyuCtxMenu, MoyuCtxTarget } from './types.js'
import { PermissionModeIcon, PinwheelIcon, SlidersIcon } from './moyu-icons.js'
import { MoyuMenu } from './moyu-menu.js'
import type { PreviewTarget } from './types.js'

/** 菜单的 props 面：字段名沿用舞台上原来的变量名，调用点按同一个字面量构造。 */
export interface MoyuChromeMenusProps {
  actions: PageActions
  /** 文案取词口（舞台传 `useCopy()` 的结果，菜单不自己取词）。 */
  t: Translate
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  /** 收起舞台本身（「关闭」菜单项）。 */
  onClose: () => void
  /** 只读场景动词：`prefs` 菜单项开偏好浮层。 */
  scene: Pick<ReaderScene, 'toggle'>
  onOpenExport: () => void
  importNotesCount: number
  /** 本次听书范围（更多菜单那一行只读 `showing`）。 */
  listen: ListenScope
  onListen: (options?: ListenStartOptions) => void
  /** 从阅读位置起播（舞台持有起播参数与面板复位）。 */
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  prefs: Prefs
  setPref: (patch: Partial<Prefs>) => void
  setActiveTab: Dispatch<SetStateAction<'chat' | 'trajectory'>>
  hostPort: MoyuHostPort | null
  workspace: MoyuWorkspaceState
  selectWorkspace: (option: MoyuWorkspaceOption) => void
  moreBtnRef: RefObject<HTMLButtonElement | null>
  viewsBtnRef: RefObject<HTMLButtonElement | null>
  workspaceBtnRef: RefObject<HTMLButtonElement | null>
  presetBtnRef: RefObject<HTMLButtonElement | null>
  permissionBtnRef: RefObject<HTMLButtonElement | null>
  searchSettingsBtnRef: RefObject<HTMLButtonElement | null>
  addTabBtnRef: RefObject<HTMLButtonElement | null>
  filesMoreBtnRef: RefObject<HTMLButtonElement | null>
  launchCatalog: MoyuLaunchCatalog
  presetRow: MoyuPresetOption | null
  setPresetChoice: Dispatch<SetStateAction<string | null>>
  permissionRow: MoyuPermissionOption | null
  pickPermission: (option: MoyuPermissionOption) => void
  searchSettingsOpen: boolean
  setSearchSettingsOpen: Dispatch<SetStateAction<boolean>>
  searchScope: 'name' | 'nameBody'
  setSearchScope: Dispatch<SetStateAction<'name' | 'nameBody'>>
  setQuickOpen: Dispatch<SetStateAction<boolean>>
  openPreviewTab: (target: PreviewTarget) => void
  currentChapter: number
  toc: ChapterEntry[] | null
  chaptersOpen: boolean
  setChaptersOpen: Dispatch<SetStateAction<boolean>>
  copyPath: (path: string) => void
  title: string
  ctxMenu: MoyuCtxMenu | null
  setCtxMenu: (menu: MoyuCtxMenu | null) => void
  /** 右键菜单的内容仍由舞台按目标现算（读预览 tab、目录、布景名册等大量状态）。 */
  renderCtx: (target: MoyuCtxTarget) => ReactNode
}

/** 只渲染：所有 state 与回调都由舞台持有；`MoyuMenu` 关闭时自己回 `null`，挂载语义与原实现一致。 */
export function MoyuChromeMenus(props: MoyuChromeMenusProps): ReactNode {
  const {
    t,
    menu,
    setMenu,
    onClose,
    scene,
    onOpenExport,
    actions,
    importNotesCount,
    listen,
    onListen,
    startMoyuListen,
    prefs,
    setPref,
    setActiveTab,
    hostPort,
    workspace,
    selectWorkspace,
    moreBtnRef,
    viewsBtnRef,
    workspaceBtnRef,
    presetBtnRef,
    permissionBtnRef,
    searchSettingsBtnRef,
    addTabBtnRef,
    filesMoreBtnRef,
    launchCatalog,
    presetRow,
    setPresetChoice,
    permissionRow,
    pickPermission,
    searchSettingsOpen,
    setSearchSettingsOpen,
    searchScope,
    setSearchScope,
    setQuickOpen,
    openPreviewTab,
    currentChapter,
    toc,
    chaptersOpen,
    setChaptersOpen,
    copyPath,
    title,
    ctxMenu,
    setCtxMenu,
    renderCtx,
  } = props
  /** 宿主「开发者工具」关闭时 PTC / 极简不可选；服务缺席按开启处理，不误伤。 */
  const developerTools = hostPort?.developerTools?.isEnabled() ?? true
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
        open={menu === 'preset'}
        trigger={presetBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.launch.presetMenuAria')}
        onClose={() => setMenu(null)}
      >
        {(launchCatalog.presets ?? [])
          .filter((preset) => isPresetOffered(preset, developerTools))
          .map((preset) => {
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
