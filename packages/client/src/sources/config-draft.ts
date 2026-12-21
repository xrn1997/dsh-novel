import { AGENT_KEYS } from '@dsh-novel/shared/config-names.js'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CopyKey, Translate } from '../copy/index.js'
import { FIELDS, FIELD_NAMES, parseField, type FieldName } from './config-fields.js'
import { isRecord, type SettingsSurface, type SettingsPathOp } from './config-settings.js'
import { pushError } from '../app/transient.js'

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

/** 每个改动记下编辑时的版本。更新只回填干净字段，权限必须逐项重选。 */
export function useConfigDraft({ form, mirror }: SettingsSurface, t: Translate) {
  const snapshot = useSyncExternalStore(
    useCallback((notify) => form.subscribe(notify), [form]),
    () => form.getSnapshot(),
    () => form.getSnapshot(),
  )
  const readError = useSyncExternalStore(
    useCallback((notify) => mirror.subscribe(notify), [mirror]),
    () => mirror.getSnapshot().error,
    () => mirror.getSnapshot().error,
  )
  const [draft, setDraft] = useState<Draft>({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const inFlight = useRef(false)
  const leave = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    leave.current = () => {
      const n = Object.keys(draft).length
      if (n && !inFlight.current) pushError(t('config.droppedOnLeave', { n }))
    }
  }, [draft, t])
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      leave.current?.()
    }
  }, [])
  useEffect(() => {
    if (form.getSnapshot().status === 'loading') void mirror.ensure()
  }, [form, mirror])

  const { status, value, revision, writable } = snapshot
  if (status === 'loading' && !readError) return { status: 'loading' } as const
  if (status !== 'ready' || revision === undefined || !isRecord(value)) {
    return { status: 'unavailable', reason: readError ?? undefined } as const
  }

  const user = isRecord(snapshot.user) ? snapshot.user : {}
  const base = isRecord(snapshot.base) ? snapshot.base : {}
  const fields = {} as Record<FieldName, FieldState>
  let conflict = false
  let agentConflict = false
  const ops: SettingsPathOp[] = []
  for (const name of FIELD_NAMES) {
    const change = draft[name]
    const text = change?.unset ? textOf(base[name]) : (change?.text ?? textOf(value[name]))
    const parsed = parseField(FIELDS[name], text)
    fields[name] = {
      text,
      overridden: Object.hasOwn(user, name),
      invalid: !parsed.ok,
      dirty: change !== undefined,
    }
    if (!change) continue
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
  const dirty = Object.keys(draft).length > 0
  const invalid = blocked !== null || FIELD_NAMES.some((key) => fields[key].dirty && fields[key].invalid)
  const overwrite = conflict && !agentConflict

  const update = (name: FieldName, change?: DraftField): void => {
    if (!writable || inFlight.current) return
    setFailure(null)
    setDraft((previous) => {
      const next = { ...previous }
      if (change) next[name] = change
      else Reflect.deleteProperty(next, name)
      return next
    })
  }
  const edit = (name: FieldName, text: string): void => {
    update(
      name,
      text === textOf(value[name])
        ? undefined
        : {
            text,
            unset: false,
            revision: permissionFields.has(name) ? revision : (draft[name]?.revision ?? revision),
          },
    )
  }
  const reset = (name: FieldName): void => {
    if (!Object.hasOwn(user, name)) return update(name)
    // 没有可信的继承值时，不能用 unset 盲目放开权限。
    if (permissionFields.has(name) && typeof base[name] !== 'string') {
      return edit(name, name === 'agentTools' ? 'off' : 'deny')
    }
    update(name, {
      text: textOf(base[name]),
      unset: true,
      revision: permissionFields.has(name) ? revision : (draft[name]?.revision ?? revision),
    })
  }
  const discard = (): void => {
    if (inFlight.current) return
    setDraft({})
    setFailure(null)
  }
  const submit = (confirmed: boolean): void => {
    if (inFlight.current || !writable || invalid || ops.length === 0 || (overwrite && !confirmed)) return
    // 仅使用屏幕上核对过的版本。排队期间再有更新，由宿主拒绝并刷新。
    const latest = form.getSnapshot()
    if (!latest.writable || latest.status !== 'ready' || latest.revision !== revision) return
    inFlight.current = true
    setSaving(true)
    setFailure(null)
    void (async () => {
      let accepted = false
      try {
        accepted = await form.mutate(ops, revision)
        if (accepted) setDraft({})
        else if (form.getSnapshot().revision === revision) setFailure(t('config.rejected'))
      } catch (error) {
        setFailure(error instanceof Error ? error.message : String(error))
      } finally {
        if (!mounted.current && !accepted) pushError(t('config.droppedOnLeave', { n: ops.length }))
        inFlight.current = false
        setSaving(false)
      }
    })()
  }

  return {
    status: 'ready',
    writable,
    fields,
    dirty,
    invalid,
    saving,
    failure,
    blocked,
    edit,
    reset,
    discard,
    save: () => submit(false),
    overwrite: overwrite ? () => submit(true) : undefined,
  } as const
}
