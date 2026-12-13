/**
 * 可热改配置字段名的跨半清单：Node 半用它派生配置表读数，浏览器半用它约束设置页字段/分区。
 * 值在 `packages/server/src/config.ts` 的 `CONFIG_FIELDS` 里有完整规格；这里只放名字，避免浏览器半
 * 反向 import 服务层（`results` 由 `tests/client/sources/config-fields.test.ts` 与 Node 表对读）。
 */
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
] as const

export type VolatileConfigFieldName = (typeof VOLATILE_CONFIG_FIELD_NAMES)[number]
