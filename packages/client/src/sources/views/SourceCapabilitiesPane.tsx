import type { ReactNode } from 'react'
import { useState } from 'react'
import { bodies, paramOps } from '@dsh-novel/shared/wire.js'
import type { SourceCapabilities, SourceCapabilityPatch } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { useCopy } from '../../copy/index.js'
import { prodDeps } from '../../app/deps.js'
import type { RowActionDeps } from '../../app/deps.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'

/** 授权面板只改两格：私网与 WebView（Cookie 面与预算位的授予另走第二步/源运行时）。
 *  草稿在本地，保存才写服务端——勾选本身不是授权。 */
export function SourceCapabilitiesPane({
  source,
  anchor,
  onSaved,
  onChanged,
  deps = prodDeps,
}: {
  source: SourcePublic
  anchor: string
  /** 保存成功：回执是改完的整表，上层据此热更并收面板 */
  onSaved: (capabilities: SourceCapabilities) => void
  /** 只重取源列表：失败时面板留着可重试，但行上不再显示本地草稿 */
  onChanged: () => void
  deps?: RowActionDeps
}): ReactNode {
  const t = useCopy()
  const { net, webview } = source.capabilities
  const [draft, setDraft] = useState<SourceCapabilityPatch>({})
  const [refreshed, setRefreshed] = useState(false)
  const [saving, setSaving] = useState(false)
  // 两项均为二选一。点回原值或清单已改成所选值，都要消掉这一笔，防止日后撤销又被旧选择授回。
  const update = (change: SourceCapabilityPatch, external = false): void => {
    const next = { ...draft, ...change }
    if (next.net === net) delete next.net
    if (next.webview === webview) delete next.webview
    setDraft(next)
    setRefreshed(external)
  }
  if (draft.net === net || draft.webview === webview) update({}, true)
  const save = (): void => {
    if (Object.keys(draft).length === 0) {
      onSaved(source.capabilities)
      return
    }
    setSaving(true)
    void deps
      .apiSend<SourceCapabilities>(paramOps.sourceCapabilities.at(source.id), bodies.sourceCapabilities(draft))
      .then(
        (capabilities) => {
          setSaving(false)
          deps.pushOk(t('sources.capability.saved'))
          onSaved(capabilities)
        },
        (e: unknown) => {
          setSaving(false)
          deps.pushError(
            t('sources.capability.failedNamed', { name: source.name, detail: describeError(e, t) }),
            anchor,
          )
          // 失败也重取服务端真相：面板留着可重试，但行上的值不再停留在本地草稿
          onChanged()
        },
      )
  }
  return (
    <span className="novel-perm-pane" onClick={(e) => e.stopPropagation()}>
      <label>
        <input
          type="checkbox"
          checked={(draft.net ?? net) === 'private'}
          disabled={saving}
          onChange={(e) => update({ net: e.target.checked ? 'private' : 'public' })}
        />
        {t('sources.capability.net')}
      </label>
      <label>
        <input
          type="checkbox"
          checked={draft.webview ?? webview}
          disabled={saving}
          onChange={(e) => update({ webview: e.target.checked })}
        />
        {t('sources.capability.webview')}
      </label>
      <span className="novel-perm-hint">
        {t('sources.capability.netHint')} {t('sources.capability.webviewHint')}
        {refreshed && <span role="status">{t('sources.capability.refreshed')}</span>}
      </span>
      <button
        className="novel-btn sm"
        onClick={save}
        disabled={saving}
        data-busy={saving}
        title={saving ? t('sources.capability.saving') : undefined}
      >
        {t('sources.capability.save')}
      </button>
    </span>
  )
}
