import { ENTRY_ID } from '../sources/config-page-types.js'
import { isRecord, type ConfigForms, type SettingsSurface } from '../sources/config-settings.js'
import { createStore, useStore } from './store.js'

const store = createStore<{ surface: SettingsSurface | null }>({ surface: null })

/** 设置 tab 按需挂载。播放层一直跟随同一份生效值，不读取尚未保存的草稿。 */
export function setSettingsSurface(forms: ConfigForms, refresh?: (value: Record<string, unknown>) => void): () => void {
  const form = forms.get(ENTRY_ID)
  const surface = { form, mirror: forms.describe() }
  const sync = () => {
    const { status, value } = form.getSnapshot()
    if (store.get().surface === surface) refresh?.(status === 'ready' && isRecord(value) ? value : {})
  }
  const unsubscribe = form.subscribe(sync)
  store.set({ surface })
  sync()
  return () => {
    unsubscribe()
    if (store.get().surface === surface) {
      store.set({ surface: null })
      refresh?.({})
    }
  }
}

export function useSettingsSurface(): SettingsSurface | null {
  return useStore(store).surface
}

export function resetSettingsSurfaceForTests(): void {
  store.set({ surface: null })
}
