import { useEffect, useRef, useState } from 'react'
import { HOST_TTS_SERVICE_ID } from '@dsh-novel/shared/wire.js'
import { createStore, useStore } from '../app/store.js'
import { useCopy } from '../copy/index.js'
import { Dialog } from '../ui/dialog.js'
import { speechPackages, statusLabelOf } from './engine-rows.js'
import type { EngineRow, SpeechPackage } from './engine-rows.js'

// 宿主 RPC 保留自己的权限检查；小说 API 不接收包名或安装指令。下面三条调用按宿主 0.4.0-alpha.1 的
// `ListBundlesOptions`（`names`）/ `InstallBundleOptions`（`enabled`/`saveExact`/`registry`/`expected`）抄写，
// 宿主换代时先对 `@deepseek-ai/dsh-plugin-manager` 的类型，再改这里。
type Reply<T> = Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>
interface Bundle {
  name: string
  version?: string
  enabled: boolean
  installed: boolean
  removable: boolean
  official: boolean
  availability: string
  error?: { code: string }
  readOnlyReason?: string
}
type Change = Reply<{ application: string; error?: { code: string; diagnostic?: string } }>
type Inspection =
  | {
      status: 'accepted'
      kind: string
      name?: string
      version?: string
      registry: string | null
      bundle: boolean | null
    }
  | { status: 'refused'; reason: string }
interface Manager {
  listBundles(options: { names: string[] }): Reply<Bundle[]>
  inspect(name: string, options: object, signal: AbortSignal): Reply<Inspection>
  installBundle(
    spec: string,
    options: { enabled: true; saveExact: true; registry: string | null; expected: { name: string; version: string } },
  ): Change
  removeBundle(name: string): Change
  setBundleEnabled(name: string, enabled: boolean): Change
}
interface Navigation {
  openBundle(name: string): void
}
export const speechHost = createStore<{ manager: Manager | undefined; navigation: Navigation | undefined }>({
  manager: undefined,
  navigation: undefined,
})

type Action = 'install' | 'remove' | 'enable' | 'disable'
interface Request {
  manager: Manager
  action: Action
  name: string
  version?: string
  registry?: string | null
  opener: HTMLElement
}

export function useSpeechPlugins(token: number, writable: boolean, refresh: () => void) {
  const t = useCopy()
  const { manager, navigation } = useStore(speechHost)
  const [inventory, setInventory] = useState<{ manager: Manager; items: Bundle[] } | null>(null)
  const [inventoryError, setInventoryError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<Request | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [restart, setRestart] = useState<string[]>([])
  const inspectAbortRef = useRef<AbortController | null>(null)
  const items = inventory?.manager === manager ? inventory?.items : undefined
  useEffect(() => () => inspectAbortRef.current?.abort(), [])
  useEffect(() => {
    let alive = true
    setInventory(null)
    setInventoryError(null)
    if (!manager) return
    void manager
      .listBundles({ names: speechPackages.map((p) => p.name) })
      .then((reply) => {
        if (!alive) return
        if (reply.ok) setInventory({ manager, items: reply.value })
        else setInventoryError(reply.error.message)
      })
      .catch(() => {
        if (alive) setInventoryError(t('tts.engines.failed'))
      })
    return () => {
      alive = false
    }
  }, [manager, token, t])

  async function prepare(pkg: SpeechPackage, action: Action, opener: HTMLElement, bundle?: Bundle) {
    if (!manager || !writable || busy) return
    setError(null)
    const request = { manager, action, opener, name: pkg.name }
    if (action !== 'install') {
      setPending({ ...request, ...(bundle?.version ? { version: bundle.version } : {}) })
      return
    }
    setBusy(pkg.name)
    inspectAbortRef.current?.abort()
    const ctrl = new AbortController()
    inspectAbortRef.current = ctrl
    try {
      const reply = await manager.inspect(pkg.name, {}, ctrl.signal)
      if (ctrl.signal.aborted) return
      if (!reply.ok) return setError(reply.error.message)
      const info = reply.value
      if (info.status === 'refused') return setError(info.reason)
      if (
        info.kind !== 'registry' ||
        info.name !== pkg.name ||
        !info.bundle ||
        !info.version ||
        !/^\d+\.\d+\.\d+[-+.\w]*$/.test(info.version)
      )
        return setError(t('tts.engines.failed'))
      setPending({ ...request, version: info.version, registry: info.registry })
    } catch {
      if (!ctrl.signal.aborted) setError(t('tts.engines.failed'))
    } finally {
      if (inspectAbortRef.current === ctrl) {
        inspectAbortRef.current = null
        setBusy(null)
      }
    }
  }

  async function confirm(request: Request) {
    if (!manager || manager !== request.manager || !writable || busy) return
    const { name, action, version, registry } = request
    setBusy(name)
    try {
      let result: Awaited<Change>
      if (action === 'install') {
        if (!version || registry === undefined) return
        result = await manager.installBundle(name + '@' + version, {
          enabled: true,
          saveExact: true,
          registry,
          expected: { name, version },
        })
      } else if (action === 'remove') result = await manager.removeBundle(name)
      else result = await manager.setBundleEnabled(name, action === 'enable')
      if (!result.ok) return setError(result.error.message)
      const change = result.value
      if (change.application === 'restart-required') setRestart((old) => [...old, name])
      else if (change.application !== 'applied')
        setError(
          change.error?.code === 'incompatible-version'
            ? t('tts.engines.incompatible')
            : (change.error?.diagnostic ?? t('tts.engines.failed')),
        )
    } catch {
      setError(t('tts.engines.failed'))
    } finally {
      setBusy(null)
      setPending(null)
      refresh()
    }
  }

  function display(row: EngineRow) {
    const pkg = row.pkg
    if (!pkg) return { status: statusLabelOf(t, row) }
    const { name } = pkg
    const bundle = items?.find((item) => item.name === name)
    const installed = bundle?.installed || bundle?.availability === 'installation'
    const host = pkg.id === HOST_TTS_SERVICE_ID
    const missing = items !== undefined && !bundle && !row.available && row.host?.state !== 'not-ready' && !host
    const waiting = restart.includes(name)
    let status = statusLabelOf(t, row)
    if (busy === name) status = t('tts.engines.pending')
    else if (waiting) status = t('tts.engines.restart')
    else if (!row.available) {
      if (bundle?.error)
        status = t(bundle.error.code === 'incompatible-version' ? 'tts.engines.incompatible' : 'tts.engines.error')
      else if (installed) status = t(bundle.enabled ? 'tts.engines.status.notReady' : 'tts.engines.disabled')
      else if (missing) status = t('tts.engines.missing')
    }
    const canChange = writable && !host && !waiting && !bundle?.official && !bundle?.readOnlyReason
    const button = (action: Action) => (
      <button
        type="button"
        className={action === 'remove' ? 'novel-btn sm danger' : 'novel-btn sm'}
        disabled={!!busy}
        onClick={(e) => {
          void prepare(pkg, action, e.currentTarget, bundle)
        }}
      >
        {t(`tts.engines.${action}`)}
      </button>
    )
    return {
      status,
      version: bundle?.version,
      actions: (
        <span className="novel-tts-engine-acts">
          {navigation && (
            <button type="button" className="novel-btn sm" onClick={() => navigation.openBundle(name)}>
              {t('tts.engines.manage')}
            </button>
          )}
          {canChange &&
            missing &&
            typeof manager?.inspect === 'function' &&
            typeof manager.installBundle === 'function' &&
            button('install')}
          {canChange &&
            installed &&
            typeof manager?.setBundleEnabled === 'function' &&
            button(bundle.enabled ? 'disable' : 'enable')}
          {canChange && bundle?.removable && typeof manager?.removeBundle === 'function' && button('remove')}
        </span>
      ),
    }
  }
  return {
    display,
    clearError: () => setError(null),
    feedback: (
      <>
        {!navigation && <p className="novel-tts-note">{t('tts.engines.fallback')}</p>}
        {inventoryError && (
          <p role="alert" className="novel-err">
            {inventoryError}
          </p>
        )}
        {error && (
          <p role="alert" className="novel-err">
            {error}
          </p>
        )}
        {pending && pending.manager === manager && writable && (
          <Dialog
            opener={pending.opener}
            title={t('tts.engines.confirm', {
              action: t(`tts.engines.${pending.action}`),
              name: pending.name + (pending.version ? '@' + pending.version : ''),
            })}
            onClose={() => {
              if (!busy) setPending(null)
            }}
            actions={
              <>
                <button type="button" className="novel-btn sm" disabled={!!busy} onClick={() => setPending(null)}>
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className={pending.action === 'remove' ? 'novel-btn sm danger solid' : 'novel-btn sm primary'}
                  disabled={!!busy}
                  onClick={() => {
                    void confirm(pending)
                  }}
                >
                  {busy ? t('tts.engines.pending') : t(`tts.engines.${pending.action}`)}
                </button>
              </>
            }
          >
            <div className="novel-modal-body">
              {pending.action === 'install' && (
                <p>
                  {pending.registry ?? t('tts.engines.registry')} · {t('tts.engines.trust')}
                </p>
              )}
              {t('tts.engines.impact')}
            </div>
          </Dialog>
        )}
      </>
    ),
  }
}
