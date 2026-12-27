import { Icon } from '../ui/icons.js'
import type { ReactNode } from 'react'
import { useCopy, type Translate } from '../copy/index.js'
import { choicesOf, parseField, type FieldSpec } from './config-fields.js'
import type { FieldState } from './config-draft.js'
import type { NavSectionKey } from './config-groups.js'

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
  if (
    spec.kind === 'text' ||
    spec.kind === 'count' ||
    spec.kind === 'boolean' ||
    spec.kind === 'provider' ||
    spec.kind === 'model' ||
    spec.kind === 'choice'
  )
    return null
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
export interface ConfigRowSelect {
  options: readonly { value: string; label: string }[]
  placeholder: string
  disabled: boolean
  /** 目录读取中 / 读取失败 / 服务缺席 / 选择不在目录里：都挂在控件下方常显，不折叠进 tooltip。 */
  note: ReactNode | null
}

export function NavIcon({ section }: { section: NavSectionKey }): ReactNode {
  let body: ReactNode
  switch (section) {
    case 'config.group.search':
      return <Icon name="search" className="novel-cfg-navicon" />
    case 'config.group.reading':
      return <Icon name="book" className="novel-cfg-navicon" />
    case 'config.group.storage':
      return <Icon name="storage" className="novel-cfg-navicon" />
    case 'config.group.network':
      body = (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.8 8h10.4" />
          <path d="M8 2.5a8.5 8.5 0 0 1 0 11 8.5 8.5 0 0 1 0-11z" />
        </>
      )
      break
    case 'config.group.agent':
      return <Icon name="ai" className="novel-cfg-navicon" />
    case 'config.group.tts':
      return <Icon name="listen" className="novel-cfg-navicon" />
    case 'config.group.ttsDirector':
      return <Icon name="director" className="novel-cfg-navicon" />
    case 'config.engines':
      body = (
        <>
          <path d="M3 4.5h10M3 8h10M3 11.5h10" />
          <circle cx="5.5" cy="4.5" r="1.3" />
          <circle cx="10.5" cy="8" r="1.3" />
          <circle cx="6.5" cy="11.5" r="1.3" />
        </>
      )
      break
    default: {
      const exhaustive: never = section
      return exhaustive
    }
  }
  return (
    <svg className="novel-cfg-navicon" aria-hidden="true" viewBox="0 0 16 16">
      {body}
    </svg>
  )
}

export function ConfigRow({
  spec,
  field,
  disabled,
  onEdit,
  onReset,
  select,
}: {
  spec: FieldSpec
  field: FieldState
  disabled: boolean
  onEdit: (text: string) => void
  onReset: () => void
  select?: ConfigRowSelect
}) {
  const t = useCopy()
  const id = `novel-config-${spec.name}`
  const read = readbackOf(spec, field.text, t)
  const numeric = spec.kind === 'number' || spec.kind === 'ms' || spec.kind === 'bytes' || spec.kind === 'count'
  const current = numeric && field.text.trim() !== '' ? Number(field.text) : NaN
  const unitKey = current === 1 && spec.unitOneKey !== undefined ? spec.unitOneKey : spec.unitKey
  const presets = spec.presets
  const describedBy = [
    `${id}-meaning`,
    unitKey === undefined ? null : `${id}-unit`,
    field.invalid ? `${id}-err` : null,
    field.stalePermission ? `${id}-stale` : null,
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div className="novel-cfg-row" data-novel-cfg-row={spec.name} data-novel-cfg-kind={spec.kind}>
      <div className="novel-cfg-label">
        <div className="novel-cfg-label-line">
          <label className="novel-cfg-label-text" htmlFor={id}>
            {t(spec.labelKey)}
          </label>
          {/* 已覆盖 = 空心点（盘上的用户层）；有未保存草稿 = 实心点。两者都只占一个点，不挤标签。 */}
          {field.overridden ? (
            <span
              className="novel-cfg-od"
              role="img"
              data-novel-cfg-overridden={spec.name}
              title={t('config.overridden')}
              aria-label={t('config.overridden')}
            />
          ) : null}
          {field.dirty ? (
            <span className="novel-cfg-dot" role="img" title={t('config.dirty')} aria-label={t('config.dirty')} />
          ) : null}
          {field.overridden || field.dirty ? (
            <button
              type="button"
              className="novel-cfg-reset"
              aria-label={t('config.inheritField', { field: t(spec.labelKey) })}
              onClick={onReset}
              disabled={disabled}
            >
              {t('config.reset')}
            </button>
          ) : null}
        </div>
        {field.stalePermission && (
          <p className="novel-cfg-err" id={`${id}-stale`}>
            {t('config.reselect')}{' '}
            <button type="button" className="novel-cfg-reselect" onClick={() => onEdit(field.text)} disabled={disabled}>
              {t('config.reselectConfirm')}
            </button>
          </p>
        )}
        <p className="novel-cfg-meaning" id={`${id}-meaning`}>
          {t(spec.meaningKey)}
        </p>
      </div>
      <div className="novel-cfg-control">
        <div
          data-novel-cfg-field
          className={
            spec.kind === 'boolean'
              ? 'novel-cfg-field is-bool'
              : select === undefined && spec.kind !== 'choice'
                ? 'novel-cfg-field'
                : 'novel-cfg-field is-select'
          }
        >
          {spec.kind === 'boolean' ? (
            // 开关位不让人手敲 true/false：用全宽透明 checkbox 配视觉开关与状态字，既保持读屏 /
            // label htmlFor 契约，又让点击整格即可开关。
            <>
              <input
                id={id}
                className="novel-cfg-bool-input"
                type="checkbox"
                role="switch"
                aria-checked={field.text === 'true'}
                checked={field.text === 'true'}
                disabled={disabled}
                aria-invalid={field.invalid ? 'true' : undefined}
                aria-describedby={describedBy}
                onChange={(event) => onEdit(event.target.checked ? 'true' : 'false')}
              />
              <span className="novel-switch" aria-hidden="true" data-checked={field.text === 'true' ? 'true' : 'false'}>
                <i data-novel-switch-thumb />
              </span>
              <span className="novel-cfg-bool-state" aria-hidden="true">
                {field.text === 'true' ? t('config.bool.on') : t('config.bool.off')}
              </span>
            </>
          ) : spec.kind === 'choice' ? (
            // 静态枚举位（AI 工具暴露档）：候选住字段表，出让值仍是一次 set。生效值不在候选里
            // （首读缺席 / 宿主给了未知档）时先把现状摆出来，不静默显示第一项：空串用「未设置」
            // 占位，未知值原样显示（那是盘上的事实，不是候选之一）。
            <>
              <select
                id={id}
                className="novel-cfg-select"
                value={field.text}
                disabled={disabled}
                aria-invalid={field.invalid ? 'true' : undefined}
                aria-describedby={describedBy}
                onChange={(event) => onEdit(event.target.value)}
              >
                {choicesOf(spec).some((choice) => choice.value === field.text) ? null : (
                  <option value={field.text} disabled>
                    {field.text === '' ? t('config.choice.unset') : field.text}
                  </option>
                )}
                {choicesOf(spec).map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {t(choice.labelKey)}
                  </option>
                ))}
              </select>
              <Icon name="down" className="novel-cfg-chevron" />
            </>
          ) : select === undefined ? (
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
              aria-describedby={describedBy}
              onChange={(event) => onEdit(event.target.value)}
            />
          ) : (
            // 模型 / 服务商：值域是宿主的目录，不让用户凭记忆敲 id（拼错只会静默退回规则版）。
            // 目录读不出时禁用但保留已存值；清空/重选由「重置」与重新打开子页承担。
            <>
              <select
                id={id}
                className="novel-cfg-select"
                value={field.text}
                disabled={disabled || select.disabled}
                aria-invalid={field.invalid ? 'true' : undefined}
                aria-describedby={describedBy}
                onChange={(event) => onEdit(event.target.value)}
              >
                <option value="">{select.placeholder}</option>
                {select.options.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
              <Icon name="down" className="novel-cfg-chevron" />
            </>
          )}
          {unitKey === undefined ? null : (
            <span className="novel-cfg-unit" id={`${id}-unit`} data-novel-cfg-unit={spec.name}>
              {t(unitKey)}
            </span>
          )}
          {read === null ? null : (
            <span className="novel-cfg-hint">
              <span aria-hidden="true">≈ </span>
              <span className="novel-cfg-read" data-novel-cfg-read={spec.name}>
                {read}
              </span>
            </span>
          )}
        </div>
        {select === undefined || select.note === null ? null : <p className="novel-cfg-selectnote">{select.note}</p>}
        {presets === undefined ? null : (
          <div
            className="novel-seg novel-cfg-presets"
            role="group"
            aria-label={t('config.preset.group', { label: t(spec.labelKey) })}
          >
            {presets.map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={disabled}
                className={current === preset.value ? 'on' : undefined}
                aria-pressed={current === preset.value}
                onClick={() => {
                  onEdit(String(preset.value))
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
        {field.invalid ? (
          <p role="alert" className="novel-cfg-err" id={`${id}-err`}>
            {t(spec.invalidKey)}
          </p>
        ) : null}
      </div>
    </div>
  )
}
