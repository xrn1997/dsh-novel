import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useRef, type ReactNode } from 'react'
import { dirtyCountOf, useConfigDraft, type FieldState } from './config-draft.js'
import { FIELDS, parseField, type FieldName, type FieldSpec } from './config-fields.js'
import type { JsonValue, RemoteSettingsLike } from './config-settings.js'
import { useConfigIndex, CONFIG_PAGES } from './config-index.js'
import {
  CopyProvider,
  plural,
  useCopy,
  zhTranslate,
  type CopyKey,
  type Translate,
} from '../copy/index.js'
import { NovelStyles } from '../styles.js'
import { EngineManager } from '../tts/EngineManager.js'

/** 配置页读到生效值（初始 / 保存 / 恢复默认 / 冲突重读）时的回调：生效值由此跨 seam
 *  （生产接设置面快照 adapter 的 `refresh`）。草稿不走这里——只有生效值过 seam。 */
export type OnEffectiveValue = (value: Record<string, JsonValue>) => void


/**
 * 插件页的「运行参数」表单：宿主 `plugins.bundle.config` 槽按包名找占用者，值走宿主设置面
 * （`ctx.remote.settings` 的 `describe` / `mutate`，宿主 `settingsController` 的编目契约）。
 *
 * 为什么不是宿主表单原语：宿主页面校验清单不许页面/面板 import 任何宿主 client 包；本仓的
 * 跨插件协作一律走 cordis 服务（见 `ADR-0067`）。原语只是这层服务之上的表单状态包装，所以本页
 * 自己持有字段表（`config-fields`）、草稿（`config-draft`）与索引现场（`config-index`），写协议仍归宿主。
 *
 * 本页只拥有：字段清单的呈现（哪个字段、叫什么、单位与人话换算）与版式。**值域归 schema**：
 * 本地只判「是不是合法数字」这类类型错；上下界、代理形状由宿主在写入时裁决，拒绝即原样显示
 * 宿主给的失败原因，草稿保留。所以控件不自带 min / max / step——那等于在本页抄第二份值域。
 *
 * 职责边界：宿主壳（标题、可用/只读、保存中/失败）由本页自绘；`dataDir` 等非活值不进表单
 * （改它等价于重启，见 `ADR-0035`）。宿主没有设置面（`remote.settings` 缺席）时不注册这一页，
 * 侧栏 / 面板 / 状态层完全不受影响。
 */

/** 两个标识分属两条宿主契约，别合并：
 *  · `ENTRY_ID` 是 Loader 行 id（`cordis.patch.yml` 的 `id`），也是设置面命名空间的键；
 *  · `BUNDLE_NAME` 是 npm 包名，`plugins.bundle.config` 槽按它把表单挂到 bundle 详情页。 */
export const ENTRY_ID = 'dsh-novel'
const BUNDLE_NAME = '@xrn1997/dsh-novel'

/** 宿主槽位与 remote 的窄镜像（`ADR-0020`）：只声明本页用到的成员。 */
interface RemoteLike {
  settings?: RemoteSettingsLike
}

interface SlotsLike {
  inject(name: string, fn: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

/** 一位小数足够分辨档位，多一位就是假精度；整数不带小数点（200 MB 不写成 200.0 MB）。 */
function scale(n: number): string {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? String(r) : r.toFixed(1)
}

/** 字节 → 人话。认 1024：本仓的字节数就是按 1024 算出来的（`200 * 1024 * 1024`），
 *  按 1000 换算会让「200 MB」这个框回读出 190.7 MB，回读就成了新的困惑源。 */
function humanBytes(n: number): string | null {
  if (!Number.isFinite(n) || n < 0) return null
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${scale(n / 1024)} KB`
  if (n < 1024 * 1024 * 1024) return `${scale(n / (1024 * 1024))} MB`
  return `${scale(n / (1024 * 1024 * 1024))} GB`
}

function humanMs(n: number, t: Translate): string | null {
  if (!Number.isFinite(n) || n < 0) return null
  if (n < 1000) return t('unit.ms', { n })
  const s = n / 1000
  if (s < 60) return t('unit.seconds', { n: scale(s) })
  const m = s / 60
  if (m < 60) return t('unit.minutes', { n: scale(m) })
  return t('unit.hours', { n: scale(m / 60) })
}

/** 空框与非法值都没有可回读的数——宁缺毋滥：把 `abc` 换算成 `NaN MB` 或把空框换算成
 *  `0 B`，都是拿一个编出来的数盖住真正该被看见的状态。 */
function readbackOf(spec: FieldSpec, text: string, t: Translate): string | null {
  if (spec.kind === 'text' || spec.kind === 'count' || spec.kind === 'boolean') return null
  const parsed = parseField(spec, text)
  if (!parsed.ok || parsed.op.op !== 'set' || typeof parsed.op.value !== 'number') return null
  if (spec.kind === 'number') return scale(parsed.op.value)
  return spec.kind === 'bytes' ? humanBytes(parsed.op.value) : humanMs(parsed.op.value, t)
}

/**
 * 一个字段：左「标签 + 说明」，右「控件区」。
 *
 * 说明常显而不是挂在问号上：这一页的每个数都管着会坏掉的东西（调到哪会让书源直接失败、
 * 填 0 意味着什么），藏在悬浮气泡里等于只给已经知道的人看。分区一次只放一屏，常显说明的
 * 行高成本由「不再两列铺 15 行」换回来。
 *
 * 控件区两件：一条框（值 + 框内后缀：单位灰、人话回读蓝）与一行预设分段按钮。预设**不再收进
 * 框内下拉**：档位是这一格最常用的入口，铺成一行才点得到，且当前档高亮后「现在在哪一档」
 * 一眼可读。值仍是原始数（字节 / 倍），分段只负责填值。
 */
function ConfigRow({ spec, field, disabled, onEdit, onReset }: {
  spec: FieldSpec
  field: FieldState
  disabled: boolean
  onEdit: (text: string) => void
  onReset: () => void
}) {
  const t = useCopy()
  const id = `novel-config-${spec.name}`
  const read = readbackOf(spec, field.text, t)
  const numeric = spec.kind !== 'text' && spec.kind !== 'boolean'
  const current = numeric && field.text.trim() !== '' ? Number(field.text) : NaN
  const unitKey = current === 1 && spec.unitOneKey !== undefined ? spec.unitOneKey : spec.unitKey
  const presets = spec.presets
  return (
    <div className="novel-cfg-row" data-novel-cfg-row={spec.name}>
      <div className="novel-cfg-label">
        <div className="novel-cfg-label-line">
          <label className="novel-cfg-label-text" htmlFor={id}>{t(spec.labelKey)}</label>
          {/* 已覆盖 = 空心点（盘上的用户层）；有未保存草稿 = 实心点。两者都只占一个点，不挤标签。 */}
          {field.overridden ? (
            <span className="novel-cfg-od" role="img" data-novel-cfg-overridden={spec.name}
              title={t('config.overridden')} aria-label={t('config.overridden')} />
          ) : null}
          {field.dirty ? (
            <span className="novel-cfg-dot" role="img" title={t('config.dirty')} aria-label={t('config.dirty')} />
          ) : null}
          {field.overridden ? (
            <button type="button" className="novel-cfg-reset" onClick={onReset} disabled={disabled}>
              {t('config.reset')}
            </button>
          ) : null}
        </div>
        <p className="novel-cfg-meaning" id={`${id}-meaning`}>{t(spec.meaningKey)}</p>
      </div>
      <div className="novel-cfg-control">
        <div className={spec.kind === 'boolean' ? 'novel-cfg-field is-bool' : 'novel-cfg-field'}>
          {spec.kind === 'boolean' ? (
            // 开关位不让人手敲 true/false：用全宽透明 checkbox 配视觉开关与状态字，既保持读屏 /
            // label htmlFor 契约，又让点击整格即可开关。
            <>
              <input
                id={id}
                className="novel-cfg-bool-input"
                type="checkbox"
                checked={field.text === 'true'}
                disabled={disabled}
                aria-invalid={field.invalid ? 'true' : undefined}
                aria-describedby={[`${id}-meaning`, field.invalid ? `${id}-err` : null]
                  .filter(Boolean).join(' ')}
                onChange={(event) => onEdit(event.target.checked ? 'true' : 'false')}
              />
              <span
                className="novel-switch"
                aria-hidden="true"
                data-checked={field.text === 'true' ? 'true' : 'false'}
              >
                <i />
              </span>
              <span className="novel-cfg-bool-state" aria-hidden="true">
                {field.text === 'true' ? t('config.bool.on') : t('config.bool.off')}
              </span>
            </>
          ) : (
            // 数值位**不用** type=number：浏览器会把认不出的输入静默清成空串，用户看不到自己
            // 敲错了什么。「认不认得出」归本页的 parseField；值域（min / step）仍由 schema 在
            // 保存时把关——本页不重判。文本框 + inputMode 让草稿原样可见。
            <input
              id={id}
              className="novel-cfg-input"
              type="text"
              // 小数位用 decimal：numeric 键盘在移动端不给小数点，0.8 这类值会没法敲。
              inputMode={numeric ? (spec.kind === 'number' ? 'decimal' : 'numeric') : undefined}
              value={field.text}
              placeholder={spec.placeholderKey === undefined ? undefined : t(spec.placeholderKey)}
              disabled={disabled}
              aria-invalid={field.invalid ? 'true' : undefined}
              // 单位、回读与报错都是这一格的含义：读屏用户看不到框内后缀，也不该只靠 aria-invalid 猜原因。
              aria-describedby={[`${id}-meaning`, unitKey === undefined ? null : `${id}-unit`, field.invalid ? `${id}-err` : null]
                .filter(Boolean).join(' ')}
              onChange={(event) => onEdit(event.target.value)}
            />
          )}
          {unitKey === undefined
            ? null
            : <span className="novel-cfg-unit" id={`${id}-unit`} data-novel-cfg-unit={spec.name}>{t(unitKey)}</span>}
          {read === null ? null : (
            <span className="novel-cfg-hint">
              <span aria-hidden="true">≈ </span>
              <span className="novel-cfg-read" data-novel-cfg-read={spec.name}>{read}</span>
            </span>
          )}
        </div>
        {presets === undefined ? null : (
          <div className="novel-seg novel-cfg-presets" role="group"
            aria-label={t('config.preset.group', { label: t(spec.labelKey) })}>
            {presets.map((preset) => (
              <button
                key={preset.label} type="button" disabled={disabled}
                className={current === preset.value ? 'on' : undefined}
                aria-pressed={current === preset.value}
                onClick={() => { onEdit(String(preset.value)) }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
        {field.invalid ? <p className="novel-cfg-err" id={`${id}-err`}>{t(spec.invalidKey)}</p> : null}
      </div>
    </div>
  )
}

function Unavailable({ reason }: { reason?: string | undefined }) {
  const t = useCopy()
  return (
    <section data-novel-scope className="novel-cfg">
      <NovelStyles />
      {/* 有 reason = 设置面读失败；没有 = 条目不在 describe 的名单里（插件未加载）。 */}
      <p className="novel-cfg-note" role="status">{t(reason === undefined ? 'config.unavailable' : 'config.loadFailed')}</p>
      {reason === undefined ? null : <p className="novel-cfg-note novel-cfg-mono">{reason}</p>}
    </section>
  )
}

/**
 * 表单本体。所有写操作都走宿主设置面：
 *  · 保存 = 一次 `mutate`（脏字段合成一条原子写，带读到的 revision）；
 *  · 恢复默认 = 单字段 `unset`（撤的是用户层覆盖，不是把出厂值抄回去）。
 * 宿主拒绝（值域/冲突/未挂载）时返回 `{ ok: false }`，页面保留草稿并显示它给的理由。
 */
function NovelConfigCardBody(
  { remote, onEffectiveValue }: { remote: RemoteSettingsLike; onEffectiveValue: OnEffectiveValue },
): ReactNode {
  const t = useCopy()
  const { state, edit, reset, save, discard } = useConfigDraft({
    ns: ENTRY_ID,
    remote,
    translate: t,
    onEffectiveValue,
  })

  if (state.status === 'loading') {
    return (
      <section data-novel-scope className="novel-cfg">
        <NovelStyles />
        <p className="novel-cfg-note" role="status">{t('common.loading')}</p>
      </section>
    )
  }
  if (state.status === 'unavailable') return <Unavailable reason={state.reason} />

  return (
    <NovelConfigPageView
      t={t}
      writable={state.writable}
      fields={state.fields}
      dirty={state.dirty}
      invalid={state.invalid}
      saving={state.saving}
      failure={state.failure}
      onEdit={edit}
      onReset={reset}
      onSave={save}
      onDiscard={discard}
      engineManager={<EngineManager writable={state.writable} />}
    />
  )
}

export interface ConfigPageViewProps {
  t: Translate
  writable: boolean
  fields: Record<FieldName, FieldState>
  dirty: boolean
  invalid: boolean
  saving: boolean
  failure: string | null
  onEdit: (name: FieldName, text: string) => void
  onReset: (name: FieldName) => void
  onSave: () => void
  onDiscard: () => void
  /** 听书组的对象数据管理区（引擎清单）。静态渲染（几何门）不传：那一层不取数。 */
  engineManager?: ReactNode
  /** 静态渲染 / 几何门的导航种子：生产不传，落在第一个分区。 */
  initialSection?: CopyKey
}

/** 保存条吸底时，把宿主滚动区底部的那段留白补进吸附位移（返回清理函数）。
 *
 *  插件详情页的滚动区把页面底部留白做成 `padding-bottom`。Chromium 系
 *  引擎的 sticky 以**内容盒**为界：`bottom: 0` 吸住后保存条停在留白之上，条底下还会露出列表尾部——
 *  看起来像没贴底。这里在它第一次吸住时量出那条缝（条底边到滚动区可视底边的距离，最多量到
 *  底部内边距），以负 bottom 写回 `--novel-cfg-pin`，吸附位置就落到真正的可视底边。按规范以
 *  padding box 吸附的浏览器缝是 0，不写——同一条判据在两种引擎下各得其所。量一次就结算：
 *  滚动容器的内边距不随滚动变。
 *
 *  「吸住」的判据是条被上移：保存条是卡片最后一个子元素，流内底边就是卡片内容盒底边；
 *  rect 底边高于它才算吸住。只在吸住时量，卡片末尾的静止态不会被误补。
 *
 *  注：几何门把这个函数单独注入页面量吸附位置，所以它必须自足（只用 DOM API，不引本模块的
 *  其它助手）。 */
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
    const barRect = bar.getBoundingClientRect()
    const cardStyle = getComputedStyle(card)
    const cardContentBottom = card.getBoundingClientRect().bottom
      - (parseFloat(cardStyle.paddingBottom) || 0)
      - (parseFloat(cardStyle.borderBottomWidth) || 0)
    if (barRect.bottom >= cardContentBottom - 1) return // 还躺在卡片末尾，没吸住
    const portStyle = getComputedStyle(port)
    const visibleBottom = port.getBoundingClientRect().bottom - (parseFloat(portStyle.borderBottomWidth) || 0)
    const gap = Math.max(0, visibleBottom - barRect.bottom)
    const inset = Math.min(gap, parseFloat(portStyle.paddingBottom) || 0)
    if (inset > 0) bar.style.setProperty('--novel-cfg-pin', `${-inset}px`)
    settle()
  }
  port.addEventListener('scroll', measure, { passive: true })
  measure()
  return () => { port.removeEventListener('scroll', measure) }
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
export function NovelConfigPageView({
  t, writable, fields, dirty, invalid, saving, failure, onEdit, onReset, onSave, onDiscard,
  engineManager, initialSection,
}: ConfigPageViewProps): ReactNode {
  const disabled = !writable || saving
  const index = useConfigIndex({
    t, fields, onSave,
    ...(initialSection === undefined ? {} : { initialSection }),
  })
  const { cardRef, filterRef, page } = index
  const savebarRef = useRef<HTMLDivElement | null>(null)
  const changed = dirtyCountOf(fields)

  // 保存条吸住时补掉宿主滚动区的底部留白（吸到真正的可视底边；判据与量法见 watchSavebarPin）。
  useEffect(() => {
    const bar = savebarRef.current
    const card = cardRef.current
    if (bar === null || card === null) return
    return watchSavebarPin(bar, card)
  }, [cardRef])

  const row = (name: FieldName): ReactNode => (
    <ConfigRow
      key={name}
      spec={FIELDS[name]}
      field={fields[name]}
      disabled={disabled}
      onEdit={(text) => onEdit(name, text)}
      onReset={() => onReset(name)}
    />
  )
  const pageRows = (names: readonly FieldName[]): ReactNode => (
    <div className="novel-cfg-rows">{names.filter(index.visibleOf).map(row)}</div>
  )

  return (
    <CopyProvider value={t}>
      <section data-novel-scope className="novel-cfg">
        {/* 本页不在 NovelView 树下，拿不到它注入的样式层：与 SettingsSection 单飞同一口径，自带。 */}
        <NovelStyles />
        <header className="novel-cfg-head">
          <div className="novel-cfg-title">
            <h3>{t('config.title')}</h3>
            <p>{t('config.subtitle')}</p>
          </div>
          <div className="novel-cfg-filter">
            <span className="novel-cfg-search" aria-hidden="true">⌕</span>
            <input
              ref={filterRef}
              className="novel-cfg-searchinput"
              value={index.query}
              placeholder={t('config.filter.placeholder')}
              aria-label={t('config.filter.placeholder')}
              onChange={(event) => { index.search(event.target.value) }}
              onKeyDown={index.onFilterKey}
            />
            {index.query === '' ? <kbd className="novel-cfg-kbd">{t('config.filter.shortcut')}</kbd> : (
              <button type="button" className="novel-cfg-clear" aria-label={t('config.filter.clear')}
                onClick={index.clearSearch}>×</button>
            )}
          </div>
          {index.searching ? (
            <span className="novel-cfg-hits">
              {plural(t, index.navItems.reduce((sum, item) => sum + item.hits, 0),
                'config.filter.hits.one', 'config.filter.hits.other')}
            </span>
          ) : null}
          <button type="button" className={`novel-cfg-only${index.onlyChanged ? ' on' : ''}`}
            aria-pressed={index.onlyChanged} onClick={index.toggleOnlyChanged}>
            {t('config.filter.onlyChanged')}
          </button>
        </header>
        {writable ? null : <p className="novel-cfg-note">{t('config.readOnly')}</p>}
        <div className="novel-cfg-card" ref={cardRef}>
          <nav className="novel-cfg-nav" aria-label={t('config.nav.aria')}>
            {index.navItems.map((item) => {
              const active = !index.searching && item.key === index.section
              return (
                <button
                  key={item.key} type="button" data-novel-cfg-nav={item.key}
                  className={`novel-cfg-navitem${item.parent === undefined ? '' : ' is-child'}${active ? ' on' : ''}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => { index.selectSection(item.key) }}
                >
                  <span className="novel-cfg-navname">{item.label}</span>
                  <span className="novel-cfg-navmeta">
                    {item.changed > 0 ? (
                      <span className="novel-cfg-navdot" role="img"
                        aria-label={plural(t, item.changed, 'config.filter.changed.one', 'config.filter.changed.other')} />
                    ) : null}
                    {item.manager === true ? null : (
                      <span className="novel-cfg-navcount">{index.searching ? item.hits : item.count}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </nav>
          <div className="novel-cfg-main">
            {index.searching ? (
              // 搜索：跨页列命中项（按页分组），子页里的命中行也直接摊开（藏起来等于把结果又藏一遍）。
              CONFIG_PAGES.map((candidate) => {
                const shown = candidate.names.filter(index.visibleOf)
                if (shown.length === 0) return null
                return (
                  <section key={candidate.key} className="novel-cfg-group" data-novel-cfg-group={candidate.key}>
                    <h4 className="novel-cfg-grouphead">{t(candidate.key)}</h4>
                    {pageRows(candidate.names)}
                  </section>
                )
              })
            ) : page === undefined ? null : (
              <section className="novel-cfg-group" data-novel-cfg-group={page.key}>
                <h4 className="novel-cfg-grouphead">{t(page.key)}</h4>
                {/* 对象数据管理区（引擎清单）：切到这一页才挂载，不进这一屏就一笔网络读都不发。 */}
                {page.manager === true ? engineManager : pageRows(page.names)}
              </section>
            )}
            {index.anyVisible || page?.manager === true
              ? null
              : <p className="novel-cfg-note novel-cfg-empty">{t('config.filter.noMatch')}</p>}
            <p className="novel-cfg-foot">
              {t('config.footer.before')}<code>dataDir</code>{t('config.footer.between')}<code>cordis.patch.yml</code>{t('config.footer.after')}
            </p>
            {failure === null ? null : <p className="novel-cfg-note" role="alert">{t('config.saveFailed')}<span className="novel-cfg-mono">{failure}</span></p>}
          </div>
          <div className="novel-cfg-savebar" ref={savebarRef}>
            <span className={`novel-cfg-savedirty${changed > 0 ? ' on' : ''}`}>
              {changed > 0
                ? plural(t, changed, 'config.filter.changed.one', 'config.filter.changed.other')
                : t('config.filter.noChanges')}
            </span>
            <span className="novel-cfg-grow" />
            <kbd className="novel-cfg-kbd">{t('config.shortcut.save')}</kbd>
            <button type="button" className="novel-btn primary" disabled={disabled || !dirty || invalid} onClick={onSave}>
              {saving ? t('config.saving') : t('config.save')}
            </button>
            <button type="button" className="novel-btn" disabled={disabled || !dirty} onClick={onDiscard}>
              {t('config.discard')}
            </button>
          </div>
        </div>
      </section>
    </CopyProvider>
  )
}

/** 槽位入口：`t`、远程设置面与生效值回调由注册时的 `inject` 递进来（`remote` 或 `onEffectiveValue` 缺席时页面报不可用）。 */
export function NovelConfigCard(
  { t = zhTranslate, remote, onEffectiveValue }: {
    t?: Translate; remote?: RemoteSettingsLike; onEffectiveValue?: OnEffectiveValue
  },
): ReactNode {
  if (remote === undefined || onEffectiveValue === undefined) {
    return <CopyProvider value={t}><Unavailable /></CopyProvider>
  }
  return <CopyProvider value={t}><NovelConfigCardBody remote={remote} onEffectiveValue={onEffectiveValue} /></CopyProvider>
}

/** `t` 由浏览器半入口给；缺省 zhTranslate 让测试直渲与未接 locale 的宿主保持中文。
 *  `onEffectiveValue` 为必填回调（生产接设置面快照 adapter）；仅 `remote.settings` 缺席或无 `describe`/`mutate` 时按「不注册」处理。 */
export function registerConfigPage(
  ctx: Context, onEffectiveValue: OnEffectiveValue, t: Translate = zhTranslate,
): void {
  const host = ctx as unknown as { remote?: RemoteLike; slots: SlotsLike }
  const remote = host.remote?.settings
  if (remote === undefined || typeof remote.describe !== 'function' || typeof remote.mutate !== 'function') return
  ctx.effect(() => host.slots.inject('plugins.bundle.config', () => host.slots.register({
    name: 'plugins.bundle.config',
    key: BUNDLE_NAME,
    inject: () => ({ t, remote, onEffectiveValue }),
  }, NovelConfigCard)), 'dsh-novel: config page')
}
