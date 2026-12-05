import { describe, expect, it } from 'vitest'
import { CONFIG_FIELDS, VOLATILE_CONSUMERS } from '../../../src/config.js'
import { GROUPS } from '../../../src/client/sources/config-groups.js'
import { SETTINGS_EN, SETTINGS_ZH } from '../../../src/client/copy/settings.js'
import { must } from '../../support/fixture.js'

/**
 * 配置页「界面隐身」的机器面：一个 volatile 字段要真能被看见，靠的是三份清单同时认它——
 * 配置缝的字段表（`CONFIG_FIELDS`）、中文文案字典（`SETTINGS_ZH`）与页面分区表（`GROUPS`）。
 * 少文案 = 行里露出键名；漏分区 = 字段在页面上根本不存在。三份各自齐全只是必要条件，
 * 走一个文件对读才算把「界面隐身」变成测试红（Node 侧的测试不受浏览器半分层方向约束）。
 */
const VOLATILE_NAMES = Object.entries(CONFIG_FIELDS)
  .filter(([, spec]) => spec.volatile)
  .map(([name]) => name)

describe('volatile 字段的文案与分区交叉校验', () => {
  it('字段表里有 volatile 字段（交叉校验不对着空集报绿）', () => {
    expect(VOLATILE_NAMES.length).toBeGreaterThan(0)
  })

  it('每个 volatile 字段在中文文案里都有 label 与 meaning', () => {
    const zh = SETTINGS_ZH as Record<string, string>
    for (const name of VOLATILE_NAMES) {
      for (const suffix of ['label', 'meaning']) {
        const key = `config.field.${name}.${suffix}`
        expect(zh[key], `缺文案键 ${key}`).toBeTypeOf('string')
        expect(must(zh[key], `文案键 ${key}`).trim(), `文案键 ${key} 是空串`).not.toBe('')
      }
    }
  })

  it('每个 volatile 字段恰落一个分区：无漏项、无重复', () => {
    const grouped = GROUPS.flatMap((group) => group.names)
    expect(new Set(grouped).size, `同一字段出现在多个分区：${grouped.join(', ')}`).toBe(grouped.length)
    expect([...grouped].sort()).toEqual([...VOLATILE_NAMES].sort())
  })

  it('末组是听书组：五个标量缺省 + 章节导演子块；子块默认收起但字段仍归本组', () => {
    const last = must(GROUPS[GROUPS.length - 1], 'GROUPS 末组')
    expect(last.titleKey).toBe('config.group.tts')
    expect([...last.names]).toEqual([
      'ttsDefaultEngine', 'ttsDefaultRate', 'ttsDefaultVolume', 'ttsCacheMaxBytes', 'ttsPrefetchParagraphs',
      'ttsDirectorEnabled', 'ttsDirectorTimeoutMs', 'ttsDirectorMaxFragments',
    ])
    expect((SETTINGS_ZH as Record<string, string>)[last.titleKey]).toBe('听书')

    const sub = must(last.subgroups?.[0], '章节导演子块')
    expect(sub.titleKey).toBe('config.group.ttsDirector')
    expect([...sub.names]).toEqual([
      'ttsDirectorEnabled', 'ttsDirectorTimeoutMs', 'ttsDirectorMaxFragments',
    ])
    expect((SETTINGS_ZH as Record<string, string>)[sub.titleKey]).toBe('章节导演')
    expect((SETTINGS_EN as Record<string, string>)[sub.titleKey]).toBe('Chapter director')
  })
})

describe('章节导演配置：默认关闭、活值桶与隐私提示', () => {
  it('三个字段都在表里且缺省值与值域符合契约', () => {
    expect(CONFIG_FIELDS.ttsDirectorEnabled.default).toBe(false)
    expect(CONFIG_FIELDS.ttsDirectorEnabled.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorTimeoutMs.default).toBe(8000)
    expect(CONFIG_FIELDS.ttsDirectorTimeoutMs.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorMaxFragments.default).toBe(40)
    expect(CONFIG_FIELDS.ttsDirectorMaxFragments.volatile).toBe(true)
  })

  it('三格都归 service-live：每次开章读活值', () => {
    expect(VOLATILE_CONSUMERS.ttsDirectorEnabled).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorTimeoutMs).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorMaxFragments).toBe('service-live')
  })

  it('中英文隐私提示都写明默认关闭与只送当前章低置信度上下文', () => {
    for (const dict of [SETTINGS_ZH, SETTINGS_EN] as ReadonlyArray<Record<string, string>>) {
      const meaning = dict['config.field.ttsDirectorEnabled.meaning'] ?? ''
      expect(meaning).not.toBe('')
      expect(meaning).toMatch(/默认关闭|Off by default/u)
      expect(meaning).toMatch(/低置信度|low-confidence/iu)
      expect(meaning).toMatch(/宿主模型|host model/iu)
    }
    expect(SETTINGS_ZH['config.field.ttsDirectorEnabled.label']).toBe('启用章节导演')
    expect(SETTINGS_EN['config.field.ttsDirectorEnabled.label']).toBe('Enable chapter director')
  })
})
