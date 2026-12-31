import { AGENT_CAPABILITIES, AGENT_KEYS, type AgentCapability } from '../../packages/shared/src/config-names.js'
import type { ConfigDraftReady, ConfigDraftStore } from '../../packages/client/src/sources/config-draft.js'

const ok = { text: '5', overridden: false, invalid: false, dirty: false }
/** 设置首屏样本，包括显式覆盖的本地导入上限。 */
export const fields = {
  searchTimeoutMs: { text: '15000', overridden: false, invalid: false, dirty: false },
  searchParallel: ok,
  jsTimeoutMs: { text: '15000', overridden: false, invalid: false, dirty: false },
  exportDelayMs: { text: '300', overridden: false, invalid: false, dirty: false },
  cacheMaxBytes: { text: '209715200', overridden: false, invalid: false, dirty: false },
  localImportMaxBytes: { text: '52428800', overridden: true, invalid: false, dirty: false },
  proxyUrl: { text: 'http://127.0.0.1:7897', overridden: false, invalid: false, dirty: false },
  ...(Object.fromEntries<typeof ok>(
    AGENT_KEYS.map((key) => [key, { ...ok, text: AGENT_CAPABILITIES[key].default }]),
  ) as Record<AgentCapability, typeof ok>),
  agentTools: { text: 'on-demand', overridden: false, invalid: false, dirty: false },
  ttsDefaultEngine: { text: 'builtin:baidu', overridden: false, invalid: false, dirty: false },
  ttsDefaultRate: { text: '1.2', overridden: false, invalid: false, dirty: false },
  ttsDefaultVolume: { text: '0.8', overridden: false, invalid: false, dirty: false },
  ttsCacheMaxBytes: { text: '134217728', overridden: false, invalid: false, dirty: false },
  ttsPrefetchParagraphs: { text: '10', overridden: false, invalid: false, dirty: false },
  ttsDirectorEnabled: { text: 'false', overridden: false, invalid: false, dirty: false },
  ttsDirectorProvider: { text: '', overridden: false, invalid: false, dirty: false },
  ttsDirectorModel: { text: '', overridden: false, invalid: false, dirty: false },
  ttsDirectorTimeoutMs: { text: '8000', overridden: false, invalid: false, dirty: false },
  ttsDirectorMaxFragments: { text: '40', overridden: false, invalid: false, dirty: false },
}
/** 静态渲染（几何门）用的固定快照草稿：首屏就绪、无动作副作用，快照身份稳定可供 SSR 订阅。 */
export function draftOf(overrides: Partial<ConfigDraftReady> = {}): ConfigDraftStore {
  const state: ConfigDraftReady = {
    status: 'ready',
    revision: 0,
    writable: true,
    fields,
    dirty: false,
    invalid: false,
    saving: false,
    failure: null,
    blocked: null,
    needsOverwrite: false,
    ...overrides,
  }
  return {
    getSnapshot: () => state,
    subscribe: () => () => {},
    edit: () => {},
    reset: () => {},
    discard: () => {},
    save: () => {},
    overwrite: () => {},
  }
}
