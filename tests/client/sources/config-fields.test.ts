import { describe, expect, it } from 'vitest'
import { AGENT_TOOLS_MODES, CONFIG_FIELDS, VOLATILE_CONSUMERS } from '@dsh-novel/server/config.js'
import { FIELDS } from '../../../packages/client/src/sources/config-fields.js'
import { GROUPS } from '../../../packages/client/src/sources/config-groups.js'
import { SETTINGS_EN, SETTINGS_ZH } from '../../../packages/client/src/copy/settings.js'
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

  it('AI 工具暴露的下拉候选与取值表同源：三档、顺序一致（页面不可能漏档或多档）', () => {
    const spec = FIELDS.agentTools
    expect(spec.kind).toBe('choice')
    expect((spec.choices ?? []).map((choice) => choice.value)).toEqual([...AGENT_TOOLS_MODES])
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
    ])
    expect((SETTINGS_ZH as Record<string, string>)[last.titleKey]).toBe('听书')

    const sub = must(last.subgroups?.[0], '章节导演子块')
    expect(sub.titleKey).toBe('config.group.ttsDirector')
    expect([...sub.names]).toEqual([
      'ttsDirectorEnabled',
      'ttsDirectorProvider',
      'ttsDirectorModel',
      'ttsDirectorTimeoutMs',
      'ttsDirectorMaxFragments',
    ])
    expect((SETTINGS_ZH as Record<string, string>)[sub.titleKey]).toBe('章节导演')
    expect((SETTINGS_EN as Record<string, string>)[sub.titleKey]).toBe('Chapter director')
  })
})

describe('章节导演配置：默认关闭、活值桶与隐私提示', () => {
  it('五个字段都在表里且缺省值与值域符合契约', () => {
    expect(CONFIG_FIELDS.ttsDirectorEnabled.default).toBe(false)
    expect(CONFIG_FIELDS.ttsDirectorEnabled.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorProvider.default).toBeUndefined()
    expect(CONFIG_FIELDS.ttsDirectorProvider.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorModel.default).toBeUndefined()
    expect(CONFIG_FIELDS.ttsDirectorModel.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorTimeoutMs.default).toBe(8000)
    expect(CONFIG_FIELDS.ttsDirectorTimeoutMs.volatile).toBe(true)
    expect(CONFIG_FIELDS.ttsDirectorMaxFragments.default).toBe(40)
    expect(CONFIG_FIELDS.ttsDirectorMaxFragments.volatile).toBe(true)
  })

  it('五格都归 service-live：每次开章读活值', () => {
    expect(VOLATILE_CONSUMERS.ttsDirectorEnabled).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorProvider).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorModel).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorTimeoutMs).toBe('service-live')
    expect(VOLATILE_CONSUMERS.ttsDirectorMaxFragments).toBe('service-live')
  })

  it('中英文隐私提示都写明默认关闭、送压缩剧本而非整章，且 AI 整理共用片段上限', () => {
    for (const dict of [SETTINGS_ZH, SETTINGS_EN] as ReadonlyArray<Record<string, string>>) {
      const meaning = dict['config.field.ttsDirectorEnabled.meaning'] ?? ''
      expect(meaning).not.toBe('')
      expect(meaning).toMatch(/默认关闭|Off by default/u)
      expect(meaning).toMatch(/压缩剧本|compressed script/iu)
      expect(meaning).toMatch(/全部对白|all dialogue/iu)
      expect(meaning).toMatch(/邻近旁白|adjacent narration/iu)
      expect(meaning).toMatch(/不会外送整章全文|full chapter is never sent/iu)
      expect(meaning).toMatch(/宿主模型|host model/iu)
      expect(dict['config.field.ttsDirectorMaxFragments.meaning'] ?? '').toMatch(/AI 整理|AI organize/iu)
    }
    expect(SETTINGS_ZH['config.field.ttsDirectorEnabled.label']).toBe('启用章节导演')
    expect(SETTINGS_EN['config.field.ttsDirectorEnabled.label']).toBe('Enable chapter director')
  })

  it('启用后不选模型不能保存的文案在两种语言里都点明后果', () => {
    for (const dict of [SETTINGS_ZH, SETTINGS_EN] as ReadonlyArray<Record<string, string>>) {
      expect(dict['config.saveBlocked.directorModel'] ?? '').toMatch(/启用|enabl/iu)
      expect(dict['config.model.providerFirst'] ?? '').not.toBe('')
      expect(dict['config.model.unavailable'] ?? '').not.toBe('')
    }
  })
})
