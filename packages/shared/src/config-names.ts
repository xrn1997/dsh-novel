/**
 * 可热改配置字段名的跨半清单：Node 半用它派生配置表读数，浏览器半用它约束设置页字段/分区。
 * 值在 `packages/server/src/config.ts` 的 `CONFIG_FIELDS` 里有完整规格；这里只放名字，避免浏览器半
 * 反向 import 服务层（`results` 由 `tests/client/sources/config-fields.test.ts` 与 Node 表对读）。
 */
const access = ['deny', 'ask', 'allow'] as const
const restricted = ['deny', 'ask'] as const
/** 工具与动作决定授权项。在线和本地内容共用工具，按来源分开授权。 */
export const AGENT_CAPABILITIES = {
  agentSearch: { tools: ['dshnovel_search'], actions: [], choices: access, default: 'allow' },
  agentToc: { tools: ['dshnovel_toc'], actions: [], choices: access, default: 'allow' },
  agentRead: { tools: ['dshnovel_read'], actions: [], choices: access, default: 'allow' },
  agentLocalRead: { tools: ['dshnovel_toc', 'dshnovel_read'], actions: [], choices: access, default: 'ask' },
  agentShelfRead: { tools: ['dshnovel_shelf'], actions: ['list'], choices: access, default: 'allow' },
  agentShelfWrite: { tools: ['dshnovel_shelf'], actions: ['add', 'save_progress'], choices: access, default: 'ask' },
  agentShelfRemove: { tools: ['dshnovel_shelf'], actions: ['remove'], choices: restricted, default: 'ask' },
  agentSourceRead: { tools: ['dshnovel_source'], actions: ['list'], choices: access, default: 'allow' },
  agentSourceProbe: { tools: ['dshnovel_source'], actions: ['probe'], choices: access, default: 'ask' },
  agentSourceToggle: { tools: ['dshnovel_source'], actions: ['enable', 'disable'], choices: access, default: 'ask' },
  agentSourceAiToggle: {
    tools: ['dshnovel_source'],
    actions: ['ai-enable', 'ai-disable'],
    choices: restricted,
    default: 'ask',
  },
  agentSourceRemove: { tools: ['dshnovel_source'], actions: ['remove'], choices: restricted, default: 'ask' },
  agentImport: { tools: ['dshnovel_import_source'], actions: [], choices: restricted, default: 'ask' },
} as const
export type AgentCapability = keyof typeof AGENT_CAPABILITIES
export const AGENT_KEYS = Object.keys(AGENT_CAPABILITIES) as AgentCapability[]
export const VOLATILE_CONFIG_FIELD_NAMES = [
  'searchTimeoutMs',
  'searchParallel',
  'jsTimeoutMs',
  'cacheMaxBytes',
  'localImportMaxBytes',
  'exportDelayMs',
  'proxyUrl',
  'ttsDefaultEngine',
  'ttsDefaultRate',
  'ttsDefaultVolume',
  'ttsCacheMaxBytes',
  'ttsPrefetchParagraphs',
  'ttsDirectorEnabled',
  'ttsDirectorProvider',
  'ttsDirectorModel',
  'ttsDirectorTimeoutMs',
  'ttsDirectorMaxFragments',
  'agentTools',
  ...AGENT_KEYS,
] as const

export type VolatileConfigFieldName = (typeof VOLATILE_CONFIG_FIELD_NAMES)[number]
