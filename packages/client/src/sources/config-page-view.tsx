import { useShortcut, useShortcutHint } from '../ui/shortcuts.js'
import { Icon } from '../ui/icons.js'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ConfigDraftController, dirtyCountOf, type ConfigDraftReady, type ConfigDraftStore } from './config-draft.js'
import { FIELDS, type FieldName } from './config-fields.js'
import type { SettingsSurface } from './config-settings.js'
import { pushError } from '../app/transient.js'
import { useConfigIndex, CONFIG_PAGES, type ConfigPage } from './config-index.js'
import { AGENT_SECTIONS, TTS_DIRECTOR_GROUP, type NavSectionKey } from './config-groups.js'
import {
  modelChoices,
  modelKnown,
  modelsOf,
  providerChoices,
  providerKnown,
  useDirectorModelCatalog,
} from './director-models.js'
import { CopyProvider, plural, useCopy, zhTranslate, type CopyKey, type Translate } from '../copy/index.js'
import { NovelStyles } from '../styles.js'
import { EngineManager } from '../tts/EngineManager.js'
import { ConfigRow, NavIcon, type ConfigRowSelect } from './config-page-row.js'

function Unavailable({ reason, withStyles = true }: { reason?: string | undefined; withStyles?: boolean }) {
  const t = useCopy()
  return (
    <section data-novel-scope className="novel-cfg">
      {withStyles ? <NovelStyles /> : null}
      {/* 有 reason = 设置面读失败；没有 = 条目不在 describe 的名单里（插件未加载）。 */}
      <p className="novel-cfg-note" role="status">
        {t(reason === undefined ? 'config.unavailable' : 'config.loadFailed')}
      </p>
      {reason === undefined ? null : <p className="novel-cfg-note novel-cfg-mono">{reason}</p>}
    </section>
  )
}

interface HelpState {
  hover: boolean
  focus: boolean
  pinned: boolean
}
const HELP_CLOSED: HelpState = { hover: false, focus: false, pinned: false }
/** 指针离开后留的宽限：按钮与气泡之间有空隙，连续移入气泡时先经过空隙，立刻收起就永远进不去。 */
const HELP_CLOSE_DELAY_MS = 200

/** 「存储上限」标题旁的数据目录说明：悬停 / 键盘聚焦展开，点击可钉住，Esc 或点外部收起。
 *  气泡本身可移入、可选中；显隐只认 state 派生的 `data-open`（样式层不再用 :hover / :focus
 *  兜底，免得视觉展开而 aria-expanded 仍报收起）。`aria-describedby` 始终指向气泡；id 用
 *  useId，避免同一棵 React 树里多份配置页撞号。 */
function StorageHelp(): ReactNode {
  const t = useCopy()
  const tipId = useId()
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const closeTimer = useRef<number | null>(null)
  const [state, setState] = useState<HelpState>(HELP_CLOSED)
  const open = state.hover || state.focus || state.pinned

  const clearClose = (): void => {
    if (closeTimer.current === null) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    },
    [],
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      clearClose()
      setState(HELP_CLOSED)
    }
    const onPointerDown = (event: PointerEvent): void => {
      const wrap = wrapRef.current
      if (wrap === null) return
      if (event.target instanceof Node && wrap.contains(event.target)) return
      clearClose()
      setState(HELP_CLOSED)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  return (
    <span
      ref={wrapRef}
      className="novel-cfg-helpwrap"
      data-novel-cfg-help
      data-open={open ? 'true' : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return
        clearClose()
        setState((current) => ({ ...current, hover: true }))
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'touch') return
        clearClose()
        closeTimer.current = window.setTimeout(() => {
          closeTimer.current = null
          setState((current) => ({ ...current, hover: false }))
        }, HELP_CLOSE_DELAY_MS)
      }}
      onFocus={() => {
        setState((current) => ({ ...current, focus: true }))
      }}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        setState((current) => ({ ...current, focus: false, pinned: false }))
      }}
    >
      <button
        type="button"
        className="novel-cfg-help"
        aria-label={t('config.storageHelp.label')}
        aria-describedby={tipId}
        aria-expanded={open}
        aria-controls={tipId}
        onClick={() => {
          clearClose()
          setState((current) => ({ hover: current.hover, focus: false, pinned: !current.pinned }))
        }}
      >
        ?
      </button>
      <span id={tipId} role="tooltip" className="novel-cfg-help-tip" tabIndex={-1}>
        {t('config.storageHelp.before')}
        <code>dataDir</code>
        {t('config.storageHelp.between')}
        <code>cordis.patch.yml</code>
        {t('config.storageHelp.after')}
      </span>
    </span>
  )
}

/** 分组标题：数据目录说明只挂在「存储上限」这一组上，不再作为每一页底部常驻的脚注。 */
function GroupHead({ groupKey }: { groupKey: NavSectionKey }): ReactNode {
  const t = useCopy()
  return (
    <h4 className="novel-cfg-grouphead">
      {t(groupKey)}
      {groupKey === 'config.group.storage' ? <StorageHelp /> : null}
    </h4>
  )
}

/** 设置页的宿主接线：把设置面接到零 React 草稿控制器，视图自己订阅控制器状态。 */
function useConfigDraft(surface: SettingsSurface, t: Translate): ConfigDraftController {
  const translateRef = useRef(t)
  translateRef.current = t
  const controller = useMemo(
    () =>
      new ConfigDraftController({
        surface,
        translate: () => translateRef.current,
        reportDropped: (count) => {
          pushError(translateRef.current('config.droppedOnLeave', { n: count }))
        },
      }),
    [surface],
  )
  useEffect(() => {
    controller.start()
    return () => {
      controller.dispose()
    }
  }, [controller])
  return controller
}

export interface ConfigPageViewProps {
  t: Translate
  /** 草稿控制器：视图直接订阅它（生产是宿主 configForms 的适配器，静态渲染是固定快照假件）。 */
  draft: ConfigDraftStore
  /** 听书组的对象数据管理区（引擎清单）。按 writable 构造，静态渲染（几何门）不传：那一层不取数。 */
  engineManager?: ((writable: boolean) => ReactNode) | undefined
  /** 静态渲染 / 几何门的导航种子：生产不传，落在第一个分区。 */
  initialSection?: CopyKey
  /** 样式层是否自带：面板根（`NovelView`）已注入时传 false，避免同一棵树里两份 NOVEL_CSS。 */
  withStyles?: boolean
}

/** 保存条尚未吸住时返回 null，吸住后只补实际缝隙，最多到滚动区的底部内边距。 */
export function savebarInset(bar: HTMLElement, card: HTMLElement, port: HTMLElement): number | null {
  const barBottom = bar.getBoundingClientRect().bottom
  const cardStyle = getComputedStyle(card)
  const cardContentBottom =
    card.getBoundingClientRect().bottom -
    (parseFloat(cardStyle.paddingBottom) || 0) -
    (parseFloat(cardStyle.borderBottomWidth) || 0)
  if (barBottom >= cardContentBottom - 1) return null
  const portStyle = getComputedStyle(port)
  const visibleBottom = port.getBoundingClientRect().bottom - (parseFloat(portStyle.borderBottomWidth) || 0)
  const gap = Math.max(0, visibleBottom - barBottom)
  return Math.min(gap, parseFloat(portStyle.paddingBottom) || 0)
}

/** 保存条吸底时，把宿主滚动区底部的那段留白补进吸附位移（返回清理函数）。
 *
 *  滚动区可能把页面底部留白做成 `padding-bottom`（面板的 `.novel-main` 目前为 0）。Chromium 系
 *  引擎的 sticky 以**内容盒**为界：`bottom: 0` 吸住后保存条停在留白之上，条底下还会露出列表尾部——
 *  看起来像没贴底。这里在它第一次吸住时量出那条缝（条底边到滚动区可视底边的距离，最多量到
 *  底部内边距），以负 bottom 写回 `--novel-cfg-pin`，吸附位置就落到真正的可视底边。按规范以
 *  padding box 吸附的浏览器缝是 0，不写——同一条判据在两种引擎下各得其所。量一次就结算：
 *  滚动容器的内边距不随滚动变。
 *
 *  「吸住」的判据是条被上移：保存条是卡片最后一个子元素，流内底边就是卡片内容盒底边；
 *  rect 底边高于它才算吸住。只在吸住时量，卡片末尾的静止态不会被误补。
 *
 *  注：几何门将这个函数和 savebarInset 一起注入页面，量实际吸附位置。 */
export function watchSavebarPin(bar: HTMLElement, card: HTMLElement): () => void {
  let scroller: HTMLElement | null = null
  for (let p = bar.parentElement; p !== null; p = p.parentElement) {
    const overflowY = getComputedStyle(p).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      scroller = p
      break
    }
  }
  if (scroller === null) return () => {}
  const port = scroller

  let settled = false
  const settle = (): void => {
    settled = true
    port.removeEventListener('scroll', measure)
  }
  const measure = (): void => {
    if (settled) return
    const inset = savebarInset(bar, card, port)
    if (inset === null) return
    if (inset > 0) bar.style.setProperty('--novel-cfg-pin', `${-inset}px`)
    settle()
  }
  port.addEventListener('scroll', measure, { passive: true })
  measure()
  return () => {
    port.removeEventListener('scroll', measure)
  }
}

/** 纯呈现层（导出以便几何门静态渲染）：状态与动作都由调用方给，不碰宿主服务。
 *
 * 版式：**左导航 + 右内容**。导航是分区（带字段数与未保存圆点），分区下的子页（章节导演、朗读引擎
 * 与订阅）缩进挂在它下面；右侧一次只放当前这一页——15 个字段等权铺成一条纵列时，最常调的两个与
 * 最不敢调的两个占一样的地方，而一次一屏换来了每个字段整行的横向空间与常显说明。页头只留筛选框与
 * 「仅看已改」，保存条贴卡片底边，改动计数只在这里出现一次。
 *
 * 搜索是跨页的临时视图：搜索词非空时右侧按页列出全部命中项、导航改报命中数；回车跳到第一条命中
 * （切到它所属的那一页、滚动并聚焦那一行）。
 */
function ConfigPageReady({
  t,
  draft,
  state,
  engineManager,
  initialSection,
  withStyles = true,
}: {
  t: Translate
  draft: ConfigDraftStore
  state: ConfigDraftReady
  engineManager?: ((writable: boolean) => ReactNode) | undefined
  initialSection?: CopyKey | undefined
  withStyles?: boolean
}): ReactNode {
  const { writable, fields, dirty, invalid, saving, failure, blocked } = state
  const overwrite = state.needsOverwrite ? () => draft.overwrite(state.revision) : undefined
  const disabled = !writable || saving
  const agentToolsActive = fields.agentTools.text === 'always' || fields.agentTools.text === 'on-demand'
  const index = useConfigIndex({
    t,
    fields,
    ...(initialSection === undefined ? {} : { initialSection }),
  })
  const { cardRef, filterRef, page } = index
  const root = useRef<HTMLElement>(null)
  useShortcut('focusFilter', root, () => filterRef.current?.focus())
  useShortcut('saveSettings', root, draft.save)
  const filterKey = useShortcutHint('focusFilter')
  const saveKey = useShortcutHint('saveSettings')
  const savebarRef = useRef<HTMLDivElement | null>(null)
  const changed = dirtyCountOf(fields)

  // 保存条吸住时补掉宿主滚动区的底部留白（吸到真正的可视底边；判据与量法见 watchSavebarPin）。
  useEffect(() => {
    const bar = savebarRef.current
    const card = cardRef.current
    if (bar === null || card === null) return
    return watchSavebarPin(bar, card)
  }, [cardRef])

  // 章节导演的模型目录只在它的子页真的可见时取：停在那一页（含「仅看已改」把行藏起来时）或搜索命中这一页
  const directorNames = CONFIG_PAGES.find((candidate) => candidate.key === TTS_DIRECTOR_GROUP)?.names ?? []
  const directorVisible = index.section === TTS_DIRECTOR_GROUP || directorNames.some((name) => index.visibleOf(name))
  const catalog = useDirectorModelCatalog(directorVisible, t)
  const providerText = fields.ttsDirectorProvider.text.trim()
  const modelText = fields.ttsDirectorModel.text.trim()
  const catalogBusy = catalog.status === 'loading' || catalog.status === 'failed'
  const retry = (
    <button type="button" className="novel-cfg-retry" disabled={disabled} onClick={catalog.reload}>
      {t('config.model.retry')}
    </button>
  )
  const providerNote: ReactNode = (() => {
    if (catalog.status === 'loading') return t('config.model.loading')
    if (catalog.status === 'failed')
      return (
        <>
          {catalog.failure} {retry}
        </>
      )
    const data = catalog.catalog
    if (data === null) return null
    if (!data.available) return t('config.model.unavailable')
    if (data.providers.length === 0) return t('config.model.empty')
    if (data.failedProviders > 0) return t('config.model.partial', { n: data.failedProviders })
    if (providerText !== '' && !providerKnown(data, providerText)) return t('config.model.staleProvider')
    return null
  })()
  const modelNote: ReactNode = (() => {
    if (providerText === '') return t('config.model.providerFirst')
    if (catalog.status !== 'ready') return null
    if (modelsOf(catalog.catalog, providerText).length === 0) return t('config.model.providerEmpty')
    if (modelText !== '' && !modelKnown(catalog.catalog, providerText, modelText)) return t('config.model.staleModel')
    return null
  })()
  const selectOf = (name: FieldName): ConfigRowSelect | undefined => {
    if (name === 'ttsDirectorProvider') {
      const unavailable = catalog.status === 'ready' && !catalog.catalog.available
      return {
        options: providerChoices(catalog.catalog, providerText),
        placeholder: t('config.model.providerPlaceholder'),
        disabled: catalogBusy || unavailable,
        note: providerNote,
      }
    }
    if (name === 'ttsDirectorModel') {
      return {
        options: modelChoices(catalog.catalog, providerText, modelText),
        placeholder: providerText === '' ? t('config.model.providerFirst') : t('config.model.modelPlaceholder'),
        disabled: catalog.status !== 'ready' || providerText === '',
        note: modelNote,
      }
    }
    return undefined
  }
  const row = (name: FieldName, rowDisabled = false): ReactNode => {
    const select = selectOf(name)
    return (
      <ConfigRow
        key={name}
        spec={FIELDS[name]}
        field={fields[name]}
        disabled={disabled || rowDisabled}
        onEdit={(text) => {
          draft.edit(name, text, state.revision)
          // 换服务商时，旧模型若不在新服务器的目录里就一并清掉：落盘一对不存在的组合比空着更难查。
          if (
            name === 'ttsDirectorProvider' &&
            (text === '' || !modelsOf(catalog.catalog, text).some((choice) => choice.value === modelText))
          ) {
            draft.edit('ttsDirectorModel', '', state.revision)
          }
        }}
        onReset={() => draft.reset(name, state.revision)}
        {...(select === undefined ? {} : { select })}
      />
    )
  }
  const pageRows = ({ key, names }: ConfigPage): ReactNode => {
    if (key !== 'config.group.agent') {
      return <div className="novel-cfg-rows">{names.filter(index.visibleOf).map((name) => row(name))}</div>
    }
    const permissionSections = AGENT_SECTIONS.map((section) => ({
      section,
      visible: section.names.filter(index.visibleOf),
    })).filter(({ visible }) => visible.length > 0)
    return (
      <div className="novel-cfg-rows">
        {index.visibleOf('agentTools') && row('agentTools')}
        {!agentToolsActive && permissionSections.length > 0 ? (
          <p className="novel-cfg-note" data-novel-cfg-agent-off>
            {t('config.agent.offNote')}
          </p>
        ) : null}
        {permissionSections.map(({ section, visible }) => (
          <fieldset
            className="novel-cfg-permissions"
            key={section.titleKey}
            data-disabled={agentToolsActive ? undefined : 'true'}
          >
            <legend>{t(section.titleKey)}</legend>
            {visible.map((name) => row(name, !agentToolsActive))}
          </fieldset>
        ))}
      </div>
    )
  }

  return (
    <section ref={root} data-novel-scope className="novel-cfg">
      {/* 本页可以单飞（测试 / 独立挂载），也可能住进 NovelView（它已在根上注入）：按 withStyles 让位。 */}
      {withStyles ? <NovelStyles /> : null}
      <header className="novel-cfg-head">
        <div className="novel-cfg-title">
          <h3>{t('config.title')}</h3>
          <p>{t('config.subtitle')}</p>
        </div>
        <div className="novel-cfg-tools">
          <div className="novel-cfg-filter">
            <Icon name="search" className="novel-cfg-search" />
            <input
              ref={filterRef}
              aria-keyshortcuts={filterKey?.aria}
              className="novel-cfg-searchinput"
              value={index.query}
              // 占位符不是可访问名：枚举位（select）同样是 combobox，按名字区分这两个框。
              aria-label={t('config.filter.aria')}
              placeholder={t('config.filter.placeholder')}
              onChange={(event) => {
                index.search(event.target.value)
              }}
              onKeyDown={index.onFilterKey}
            />
            {index.query === '' ? (
              filterKey && <kbd className="novel-cfg-kbd">{filterKey.text}</kbd>
            ) : (
              <button
                type="button"
                className="novel-cfg-clear"
                aria-label={t('config.filter.clear')}
                onClick={index.clearSearch}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
          {index.searching ? (
            <span className="novel-cfg-hits">
              {plural(
                t,
                index.navItems.reduce((sum, item) => sum + item.hits, 0),
                'config.filter.hits.one',
                'config.filter.hits.other',
              )}
            </span>
          ) : null}
          <button
            type="button"
            className={`novel-cfg-only${index.onlyChanged ? ' on' : ''}`}
            aria-pressed={index.onlyChanged}
            onClick={index.toggleOnlyChanged}
          >
            {t('config.filter.onlyChanged')}
          </button>
        </div>
      </header>
      {writable ? null : <p className="novel-cfg-note">{t('config.readOnly')}</p>}
      <div data-novel-cfg-card className="novel-cfg-card" ref={cardRef}>
        <nav className="novel-cfg-nav" aria-label={t('config.nav.aria')}>
          {index.navItems.map((item) => {
            const active = !index.searching && item.key === index.section
            const hasGroupSep =
              item.parent === undefined && index.navItems.some((candidate) => candidate.parent === item.key)
            return (
              <button
                key={item.key}
                type="button"
                data-novel-cfg-nav={item.key}
                className={`novel-cfg-navitem${item.parent === undefined ? '' : ' is-child'}${hasGroupSep ? ' has-group-sep' : ''}${active ? ' on' : ''}`}
                aria-current={active ? 'true' : undefined}
                onClick={() => {
                  index.selectSection(item.key)
                }}
              >
                <NavIcon section={item.key} />
                <span className="novel-cfg-navname">{item.label}</span>
                <span className="novel-cfg-navmeta">
                  {item.changed > 0 ? (
                    <span
                      className="novel-cfg-navdot"
                      role="img"
                      aria-label={plural(t, item.changed, 'config.filter.changed.one', 'config.filter.changed.other')}
                    />
                  ) : null}
                  {item.manager === true ? null : (
                    <span className="novel-cfg-navcount">{index.searching ? item.hits : item.count}</span>
                  )}
                </span>
              </button>
            )
          })}
        </nav>
        <div data-novel-cfg-main className="novel-cfg-main">
          {index.searching ? (
            // 搜索：跨页列命中项（按页分组），子页里的命中行也直接摊开（藏起来等于把结果又藏一遍）。
            CONFIG_PAGES.map((candidate) => {
              const shown = candidate.names.filter(index.visibleOf)
              if (shown.length === 0) return null
              return (
                <section key={candidate.key} className="novel-cfg-group" data-novel-cfg-group={candidate.key}>
                  <GroupHead groupKey={candidate.key} />
                  {pageRows(candidate)}
                </section>
              )
            })
          ) : page === undefined ? null : (
            <section className="novel-cfg-group" data-novel-cfg-group={page.key}>
              <GroupHead groupKey={page.key} />
              {/* 对象数据管理区（引擎清单）：切到这一页才挂载，不进这一屏就一笔网络读都不发。 */}
              {page.manager === true ? engineManager?.(writable) : pageRows(page)}
            </section>
          )}
          {index.anyVisible || page?.manager === true ? null : (
            <p className="novel-cfg-note novel-cfg-empty">{t('config.filter.noMatch')}</p>
          )}
        </div>
        <div data-novel-cfg-savebar className={`novel-cfg-savebar${changed > 0 ? ' is-dirty' : ''}`} ref={savebarRef}>
          <span className="novel-cfg-savedot" aria-hidden="true" />
          <span className={`novel-cfg-savedirty${changed > 0 ? ' on' : ''}`}>
            {changed > 0
              ? plural(t, changed, 'config.filter.changed.one', 'config.filter.changed.other')
              : t('config.filter.noChanges')}
          </span>
          {failure && (
            <span className="novel-cfg-blocked" role="alert">
              {t('config.saveFailed')} <span className="novel-cfg-mono">{failure}</span>
            </span>
          )}
          {overwrite && !blocked && (
            <span className="novel-cfg-blocked" role="alert">
              {t('config.conflict')}
            </span>
          )}
          {blocked === null ? null : (
            <span className="novel-cfg-blocked" role="alert">
              {t(blocked)}
            </span>
          )}
          <span className="novel-cfg-grow" />
          {saveKey && !overwrite && <kbd className="novel-cfg-kbd">{saveKey.text}</kbd>}
          <button
            type="button"
            className="novel-btn primary"
            disabled={disabled || !dirty || invalid}
            onClick={overwrite ?? draft.save}
            aria-keyshortcuts={overwrite ? undefined : saveKey?.aria}
          >
            {saving ? t('config.saving') : t(overwrite ? 'config.overwrite' : 'config.save')}
          </button>
          <button type="button" className="novel-btn" disabled={saving || !dirty} onClick={draft.discard}>
            {t('config.discard')}
          </button>
        </div>
      </div>
    </section>
  )
}

export function NovelConfigCard({
  t = zhTranslate,
  surface,
  withStyles = true,
}: {
  t?: Translate
  surface: SettingsSurface
  withStyles?: boolean
}): ReactNode {
  const draft = useConfigDraft(surface, t)
  return (
    <NovelConfigPageView
      t={t}
      draft={draft}
      engineManager={(writable) => <EngineManager writable={writable} showTitle={false} />}
      withStyles={withStyles}
    />
  )
}

function ConfigPageBody({
  t,
  draft,
  engineManager,
  initialSection,
  withStyles = true,
}: ConfigPageViewProps): ReactNode {
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot)
  if (state.status === 'loading') {
    return (
      <section data-novel-scope className="novel-cfg">
        {withStyles ? <NovelStyles /> : null}
        <p className="novel-cfg-note" role="status">
          {t('common.loading')}
        </p>
      </section>
    )
  }
  if (state.status === 'unavailable') return <Unavailable reason={state.reason} withStyles={withStyles} />
  return (
    <ConfigPageReady
      t={t}
      draft={draft}
      state={state}
      engineManager={engineManager}
      initialSection={initialSection}
      withStyles={withStyles}
    />
  )
}

export function NovelConfigPageView(props: ConfigPageViewProps): ReactNode {
  return (
    <CopyProvider value={props.t}>
      <ConfigPageBody {...props} />
    </CopyProvider>
  )
}
