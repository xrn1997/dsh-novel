import { createStore, type StoreApi } from 'zustand/vanilla'
import { AGENT_KEYS } from '@dsh-novel/shared/config-names.js'
import type { CopyKey, Translate } from '../copy/index.js'
import { FIELDS, FIELD_NAMES, parseField, type FieldName } from './config-fields.js'
import { isRecord, type SettingsSurface, type SettingsPathOp } from './config-settings.js'

/** 字段状态：当前文本、是否与宿主存的值不同（草稿脏）、是否被用户层覆盖、是否类型非法。 */
export interface FieldState {
  text: string
  overridden: boolean
  stalePermission?: boolean
  invalid: boolean
  /** 有未保存的草稿（与「已覆盖」不同：那是盘上的状态，这是这一屏的草稿）。 */
  dirty: boolean
}

/** 宿主值 → 框内文本。数字原样；字符串原样；布尔按开关位的文本协议；缺席（未设置）给空串。 */
function textOf(value: unknown): string {
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

const permissionFields = new Set<FieldName>(['agentTools', ...AGENT_KEYS])

interface DraftField {
  text: string
  revision: number
  unset: boolean
}

type Draft = Partial<Record<FieldName, DraftField>>

/** 脏字段计数：只认已保存值之外的草稿（与「已覆盖」正交）。 */
export function dirtyCountOf(fields: Record<FieldName, FieldState>): number {
  let count = 0
  for (const name of FIELD_NAMES) if (fields[name].dirty) count += 1
  return count
}

/** 跨字段口径：章节导演开着就必须有服务商与模型。保存前挡这一档，运行时按同一条判「不可用」；
 *  只挡「结果状态」，不要求这两个字段这次非改不可——盘上已经是坏组合时也要先修好才能保存。 */
function blockedOf(fields: Record<FieldName, FieldState>): CopyKey | null {
  if (fields.ttsDirectorEnabled.text !== 'true') return null
  return fields.ttsDirectorProvider.text.trim() === '' || fields.ttsDirectorModel.text.trim() === ''
    ? 'config.saveBlocked.directorModel'
    : null
}

/** 草稿页面的可订阅状态：未就绪时只有加载 / 不可用两态；就绪后是字段投影与保存闸门。 */
export type ConfigDraftState =
  | { status: 'loading' }
  | { status: 'unavailable'; reason?: string | undefined }
  | ConfigDraftReady

export interface ConfigDraftReady {
  status: 'ready'
  revision: number
  writable: boolean
  fields: Record<FieldName, FieldState>
  dirty: boolean
  invalid: boolean
  saving: boolean
  failure: string | null
  /** 跨字段阻塞（启用章节导演但没选模型）：保存条常显原因，保存按钮同时禁用。 */
  blocked: CopyKey | null
  /** 普通字段的草稿版本过期：用户须显式确认「覆盖保存」；权限冲突走 blocked 而不走这里。 */
  needsOverwrite: boolean
}

/** 视图与宿主之间的窄 Store 接口：视图订阅状态并调用动作，不关心状态住哪。
 *  成员按函数值声明：`useSyncExternalStore` 与事件处理器会拆开传递，不背隐式 `this`。 */
export interface ConfigDraftStore {
  readonly getSnapshot: () => ConfigDraftState
  readonly subscribe: (listener: () => void) => () => void
  readonly edit: (name: FieldName, text: string, shownRevision: number) => void
  readonly reset: (name: FieldName, shownRevision: number) => void
  readonly discard: () => void
  readonly save: () => void
  readonly overwrite: (revision: number) => void
}

export interface ConfigDraftControllerOptions {
  surface: SettingsSurface
  /** 取当前语言的译文：拒写文案与离页上报在事件发生时生成（换语言后新事件用新文案）。 */
  translate: () => Translate
  /** 离开页面时仍未保存的草稿数以错误条上报（生产接瞬态条，测试接记录器）。 */
  reportDropped?: (count: number) => void
}

interface ReadyContext {
  ops: SettingsPathOp[]
  revision: number
  value: Record<string, unknown>
  user: Record<string, unknown>
  base: Record<string, unknown>
  writable: boolean
  invalid: boolean
  needsOverwrite: boolean
}

/**
 * 设置草稿控制器（零 React）：订阅宿主共享表单与镜像，持有草稿、版本核验、权限冲突阻断、
 * 跨字段校验、不安全基线回退与保存生命周期（ADR-0192）。
 *
 * 生产由 `SettingsSurface`（宿主 `configForms` 的窄适配）驱动，测试可接内存假件或直接驱动本类；
 * 视图只订阅 `getSnapshot()` 并调用动作。每个改动记下编辑时的版本：更新只回填干净字段，
 * 普通字段的过期草稿须显式覆盖，权限必须逐项重选；没有可信继承值时不用 `unset` 盲目放开权限。
 */
export class ConfigDraftController implements ConfigDraftStore {
  private readonly surface: SettingsSurface
  private readonly translate: () => Translate
  private readonly reportDropped: (count: number) => void
  private draft: Draft = {}
  private saving = false
  private failure: string | null = null
  private inFlight = false
  private mounted = false
  private readonly unsubscribers: Array<() => void> = []
  private readonly store: StoreApi<ConfigDraftState>

  constructor(options: ConfigDraftControllerOptions) {
    this.surface = options.surface
    this.translate = options.translate
    this.reportDropped = options.reportDropped ?? (() => {})
    this.store = createStore<ConfigDraftState>(() => this.evaluate().state)
  }

  getSnapshot = (): ConfigDraftState => this.store.getState()

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)

  /** 挂载：接上宿主快照订阅；初读仍在加载时催一次镜像说明。 */
  start = (): void => {
    if (this.mounted) return
    this.mounted = true
    const { form, mirror } = this.surface
    this.unsubscribers.push(form.subscribe(this.refresh), mirror.subscribe(this.refresh))
    if (form.getSnapshot().status === 'loading') void mirror.ensure()
    this.refresh()
  }

  /** 卸载：退订并把仍未保存的草稿数报出去；保存在途的留到回执落地再判。 */
  dispose = (): void => {
    if (!this.mounted) return
    this.mounted = false
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    const pending = Object.keys(this.draft).length
    if (pending > 0 && !this.inFlight) this.reportDropped(pending)
  }

  /** 权限操作只能确认用户实际看到的版本，旧页面事件不能替新一轮授权作决定。 */
  private editable(name: FieldName, shownRevision: number): ReadyContext | null {
    const { ready } = this.evaluate()
    if (ready && permissionFields.has(name) && shownRevision !== ready.revision) {
      this.refresh()
      return null
    }
    return ready
  }

  edit = (name: FieldName, text: string, shownRevision: number): void => {
    const ready = this.editable(name, shownRevision)
    if (ready === null) return
    const current = this.draft[name]
    const revision = permissionFields.has(name) ? shownRevision : (current?.revision ?? shownRevision)
    this.update(
      name,
      text === textOf(ready.value[name])
        ? undefined
        : {
            text,
            unset: false,
            revision,
          },
      ready,
    )
  }

  reset = (name: FieldName, shownRevision: number): void => {
    const ready = this.editable(name, shownRevision)
    if (ready === null) return
    if (!Object.hasOwn(ready.user, name)) {
      this.update(name, undefined, ready)
      return
    }
    // 没有可信的继承值时，不能用 unset 盲目放开权限。
    if (permissionFields.has(name) && typeof ready.base[name] !== 'string') {
      this.edit(name, name === 'agentTools' ? 'off' : 'deny', shownRevision)
      return
    }
    const current = this.draft[name]
    this.update(
      name,
      {
        text: textOf(ready.base[name]),
        unset: true,
        revision: permissionFields.has(name) ? shownRevision : (current?.revision ?? shownRevision),
      },
      ready,
    )
  }

  discard = (): void => {
    if (this.inFlight) return
    this.draft = {}
    this.failure = null
    this.refresh()
  }

  save = (): void => {
    this.submit()
  }

  overwrite = (revision: number): void => {
    this.submit(revision)
  }

  private readonly refresh = (): void => {
    // 加载、失败和就绪是互斥的快照，换状态时不能合并旧版字段。
    this.store.setState(this.evaluate().state, true)
  }

  private update(name: FieldName, change: DraftField | undefined, context: ReadyContext): void {
    if (!context.writable || this.inFlight) return
    this.failure = null
    const next = { ...this.draft }
    if (change === undefined) Reflect.deleteProperty(next, name)
    else next[name] = change
    this.draft = next
    this.refresh()
  }

  private submit(confirmedRevision?: number): void {
    if (this.inFlight) return
    const { ready } = this.evaluate()
    if (ready === null) return
    if (!ready.writable || ready.invalid || ready.ops.length === 0) return
    if (confirmedRevision === undefined ? ready.needsOverwrite : confirmedRevision !== ready.revision) return
    const form = this.surface.form
    // 仅使用屏幕上核对过的版本。排队期间再有更新，由宿主拒绝并刷新。
    const latest = form.getSnapshot()
    if (!latest.writable || latest.status !== 'ready' || latest.revision !== ready.revision) return
    const { ops, revision } = ready
    this.inFlight = true
    this.saving = true
    this.failure = null
    this.refresh()
    void (async () => {
      let accepted = false
      try {
        accepted = await form.mutate(ops, revision)
        if (accepted) this.draft = {}
        else if (form.getSnapshot().revision === revision) this.failure = this.translate()('config.rejected')
      } catch (error) {
        this.failure = error instanceof Error ? error.message : String(error)
      } finally {
        if (!this.mounted && !accepted) this.reportDropped(ops.length)
        this.inFlight = false
        this.saving = false
        this.refresh()
      }
    })()
  }

  private evaluate(): { state: ConfigDraftState; ready: ReadyContext | null } {
    const { form, mirror } = this.surface
    const snapshot = form.getSnapshot()
    const readError = mirror.getSnapshot().error
    const { status, value, revision, writable } = snapshot
    if (status === 'loading' && !readError) return { state: { status: 'loading' }, ready: null }
    if (status !== 'ready' || revision === undefined || !isRecord(value)) {
      return {
        state: { status: 'unavailable', reason: readError ?? undefined },
        ready: null,
      }
    }
    const user = isRecord(snapshot.user) ? snapshot.user : {}
    const base = isRecord(snapshot.base) ? snapshot.base : {}
    const fields = {} as Record<FieldName, FieldState>
    let conflict = false
    let agentConflict = false
    const ops: SettingsPathOp[] = []
    for (const name of FIELD_NAMES) {
      const change = this.draft[name]
      const text = change?.unset ? textOf(base[name]) : (change?.text ?? textOf(value[name]))
      const parsed = parseField(FIELDS[name], text)
      fields[name] = {
        text,
        overridden: Object.hasOwn(user, name),
        invalid: !parsed.ok,
        dirty: change !== undefined,
      }
      if (change === undefined) continue
      if (change.revision !== revision || (change.unset && text !== change.text)) {
        if (permissionFields.has(name)) {
          agentConflict = true
          fields[name].stalePermission = true
        } else conflict = true
      }
      if (change.unset) ops.push({ op: 'unset', path: [name] })
      else if (parsed.ok) ops.push(parsed.op)
    }
    const blocked = agentConflict ? 'config.saveBlocked.agentConflict' : blockedOf(fields)
    const dirty = Object.keys(this.draft).length > 0
    const invalid = blocked !== null || FIELD_NAMES.some((key) => fields[key].dirty && fields[key].invalid)
    const needsOverwrite = conflict && !agentConflict
    const state: ConfigDraftReady = {
      status: 'ready',
      revision,
      writable,
      fields,
      dirty,
      invalid,
      saving: this.saving,
      failure: this.failure,
      blocked,
      needsOverwrite,
    }
    return {
      state,
      ready: { ops, revision, value, user, base, writable, invalid, needsOverwrite },
    }
  }
}
