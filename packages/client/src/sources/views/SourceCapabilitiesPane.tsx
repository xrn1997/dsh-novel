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
  const [draft, setDraft] = useState<Pick<SourceCapabilities, 'net' | 'webview'>>(() => ({
    net: source.capabilities.net,
    webview: source.capabilities.webview,
  }))
  const [saving, setSaving] = useState(false)
  /** 脏位：只把**与服务器现值不同**的位写回去，未提到的格由服务端合并保留。 */
  const patch = (): SourceCapabilityPatch => {
    const next: SourceCapabilityPatch = {}
    if (draft.net !== source.capabilities.net) next.net = draft.net
    if (draft.webview !== source.capabilities.webview) next.webview = draft.webview
    return next
  }
  const save = (): void => {
    const delta = patch()
    if (Object.keys(delta).length === 0) {
      onSaved(source.capabilities)
      return
    }
    setSaving(true)
    void deps
      .apiSend<SourceCapabilities>(paramOps.sourceCapabilities.at(source.id), bodies.sourceCapabilities(delta))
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
          checked={draft.net === 'private'}
          disabled={saving}
          onChange={(e) => setDraft((p) => ({ ...p, net: e.target.checked ? 'private' : 'public' }))}
        />
        {t('sources.capability.net')}
      </label>
      <label>
        <input
          type="checkbox"
          checked={draft.webview}
          disabled={saving}
          onChange={(e) => setDraft((p) => ({ ...p, webview: e.target.checked }))}
        />
        {t('sources.capability.webview')}
      </label>
      <span className="novel-perm-hint">
        {t('sources.capability.netHint')} {t('sources.capability.webviewHint')}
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
