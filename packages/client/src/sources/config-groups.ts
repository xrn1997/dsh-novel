import type { AgentCapability, VolatileConfigFieldName } from '@dsh-novel/shared/config-names.js'
import type { CopyKey } from '../copy/index.js'

/**
 * 配置页的分区表：权限项按用户操作分组，取值与默认值由共享能力表定义。
 * 它从视图文件里分出来的全部理由是让 Node 侧的 `tests/client/sources/config-fields.test.ts` 能拿它与
 * 字段表、文案字典对读——页面分区漏一项，字段就在界面上隐身。
 *
 * 分区按「你什么时候会来动它」切，不按实现模块切：字段等权排一条纵列时会超出首屏，
 * 而最常调的两个（超时、并发）和最不敢调的两个（字节数）占一样的地方。
 * 听书组排最后：它只在开了听书之后才会来调，平时不进首屏视线。
 */
export type NavSectionKey =
  | 'config.group.search'
  | 'config.group.reading'
  | 'config.group.storage'
  | 'config.group.network'
  | 'config.group.agent'
  | 'config.group.tts'
  | 'config.group.ttsDirector'
  | 'config.engines'

export interface ConfigSubgroup {
  titleKey: NavSectionKey
  names: readonly VolatileConfigFieldName[]
}

export interface ConfigGroup {
  titleKey: NavSectionKey
  names: readonly VolatileConfigFieldName[]
  /** 组内的子页（章节导演）：导航上是这一分区下的缩进子项，字段仍归本组。 */
  subgroups?: readonly ConfigSubgroup[]
  /** 组内的对象数据管理区（听书组的引擎清单）：导航上同样是一个子页，标题键住这里。 */
  manager?: NavSectionKey
}

/** 章节导演子页的文案键（导航、搜索与页面接线共用这一格）：子页不是「分区」，但同样是一页。 */
export const TTS_DIRECTOR_GROUP: NavSectionKey = 'config.group.ttsDirector'

/** 权限页内的分组只影响排版，导航和筛选仍按同一页计数。 */
export const AGENT_SECTIONS: readonly { titleKey: CopyKey; names: readonly AgentCapability[] }[] = [
  { titleKey: 'config.agent.reading', names: ['agentSearch', 'agentToc', 'agentRead', 'agentLocalRead'] },
  { titleKey: 'config.agent.shelf', names: ['agentShelfRead', 'agentShelfWrite', 'agentShelfRemove'] },
  {
    titleKey: 'config.agent.sources',
    names: [
      'agentSourceRead',
      'agentSourceProbe',
      'agentSourceToggle',
      'agentSourceAiToggle',
      'agentSourceRemove',
      'agentImport',
    ],
  },
]

/** 非空元组：导航要有第一个分区可落，空表在类型上就不成立（不必在视图里抛运行时断言）。 */
export const GROUPS: readonly [ConfigGroup, ...ConfigGroup[]] = [
  { titleKey: 'config.group.search', names: ['searchTimeoutMs', 'searchParallel'] },
  { titleKey: 'config.group.reading', names: ['jsTimeoutMs', 'exportDelayMs'] },
  { titleKey: 'config.group.storage', names: ['cacheMaxBytes', 'localImportMaxBytes'] },
  { titleKey: 'config.group.network', names: ['proxyUrl'] },
  { titleKey: 'config.group.agent', names: ['agentTools', ...AGENT_SECTIONS.flatMap((section) => section.names)] },
  {
    titleKey: 'config.group.tts',
    names: [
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
    ],
    // 可选能力、默认关闭、宿主没接 llm 时整段无效：与五个标量缺省不是一类东西，各占一个子页。
    // 字段仍归听书组（分区表按字段认领，搜索与计数按子页认）。
    subgroups: [
      {
        titleKey: TTS_DIRECTOR_GROUP,
        names: [
          'ttsDirectorEnabled',
          'ttsDirectorProvider',
          'ttsDirectorModel',
          'ttsDirectorTimeoutMs',
          'ttsDirectorMaxFragments',
        ],
      },
    ],
    // 引擎清单是网络读面：切到这个子页才挂载，不进这一屏就一笔都不发。
    manager: 'config.engines',
  },
]
