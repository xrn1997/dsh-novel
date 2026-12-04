import { describe, expect, it } from 'vitest'
import { AGENT_TOOLS_MODES, CONFIG_FIELDS } from '../../../src/config.js'
import { FIELDS } from '../../../src/client/sources/config-fields.js'
import { GROUPS } from '../../../src/client/sources/config-groups.js'
import { SETTINGS_ZH } from '../../../src/client/copy/settings.js'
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

  it('末组是听书组：题键指向新文案键，五个听书字段按序落在这里', () => {
    const last = must(GROUPS[GROUPS.length - 1], 'GROUPS 末组')
    expect(last.titleKey).toBe('config.group.tts')
    expect([...last.names]).toEqual([
      'ttsDefaultEngine', 'ttsDefaultRate', 'ttsDefaultVolume', 'ttsCacheMaxBytes', 'ttsPrefetchParagraphs',
    ])
    expect((SETTINGS_ZH as Record<string, string>)[last.titleKey]).toBe('听书')
  })
})
