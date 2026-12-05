import { describe, expect, it } from 'vitest'
import {
  extractMentions,
  isStopWordName,
  normalizeEntityName,
} from '../../../../src/services/tts/planner/mention.js'
import { PROTAGONIST_I_ENTITY_ID } from '../../../../src/services/tts/planner/types.js'
import type { ChapterCarryState, MentionRecord } from '../../../../src/services/tts/planner/types.js'

/**
 * 提及抽取的钉子。最贵的一条是「2–4 字人名禁前缀截断」：`林明远`/`林明哲`、`欧阳修`/`欧阳锋`
 * 若被截成两字键，实体图谱会在第一章就把两个人并成一个。其余钉子钉停用词、命名空间、
 * 引号内呼语与第一人称边界。
 */

function bySurface(mentions: readonly MentionRecord[], surface: string): MentionRecord {
  const found = mentions.find((m) => m.surface === surface)
  if (found === undefined) throw new Error(`没有抽到提及：${surface}；实际：${mentions.map((m) => m.surface).join('、')}`)
  return found
}

describe('normalizeEntityName', () => {
  it('去空白与称呼外括弧/标点，但保留完整 2–4 字姓名', () => {
    expect(normalizeEntityName('  “苏晴，” ')).toBe('苏晴')
    expect(normalizeEntityName('（林明远）')).toBe('林明远')
    expect(normalizeEntityName('欧阳修。')).toBe('欧阳修')
    expect(normalizeEntityName('「诸葛青」')).toBe('诸葛青')
    expect(normalizeEntityName('朱铁长老')).toBe('朱铁长老')
  })
})

describe('isStopWordName', () => {
  it('拦下高频副词/连词/人体与反应词', () => {
    for (const word of ['此时', '忽然', '众人', '脸色大变', '眉头', '声音', '难道', '看见', '听见']) {
      expect(isStopWordName(word), word).toBe(true)
    }
  })

  it('不误伤正常姓名', () => {
    for (const name of ['苏晴', '林远', '陆仁', '欧阳修', '诸葛青', '朱铁长老']) {
      expect(isStopWordName(name), name).toBe(false)
    }
  })
})

describe('extractMentions：跨章引号携带', () => {
  const carry = (activeChapterIndex: number): ChapterCarryState => ({
    inQuote: true, lastSpeakerId: 'global:林三', pingPongPair: null, activeChapterIndex,
  })

  it('相邻章开头仍在上一个未闭合引号里：呼语按引号内记录', () => {
    const mentions = extractMentions(['苏晴，你来了。”'], 5, carry(4))
    const su = bySurface(mentions, '苏晴')
    expect(su.inQuote).toBe(true)
    expect(su.roleHint).toBe('vocative')
  })

  it('跳章一律冷启动：carry 不接续，同一段按引号外处理', () => {
    const mentions = extractMentions(['苏晴，你来了。”'], 5, carry(3))
    expect(bySurface(mentions, '苏晴').inQuote).toBe(false)
  })
})

describe('extractMentions：2–4 字整名匹配', () => {
  it('林明远/林明哲、欧阳修/欧阳锋各自独立，绝无两字前缀键', () => {
    const mentions = extractMentions(['林明远看着林明哲，欧阳修与欧阳锋同时抬头。'], 1)
    const keys = mentions.map((m) => m.normalizedKey)
    for (const full of ['林明远', '林明哲', '欧阳修', '欧阳锋']) {
      expect(keys, `缺整名 ${full}`).toContain(full)
    }
    expect(keys, '三字名不许截成两字键').not.toContain('林明')
    expect(keys, '复姓不许只留姓氏').not.toContain('欧阳')
    expect(bySurface(mentions, '林明远').normalizedKey).not.toBe(bySurface(mentions, '林明哲').normalizedKey)
    expect(bySurface(mentions, '欧阳修').normalizedKey).not.toBe(bySurface(mentions, '欧阳锋').normalizedKey)
  })

  it('称谓后缀跟着姓名走：朱铁长老不截成朱铁', () => {
    const mentions = extractMentions(['朱铁长老拂袖而去。'], 1)
    expect(mentions.map((m) => m.surface)).toContain('朱铁长老')
    expect(mentions.map((m) => m.surface)).not.toContain('朱铁')
    expect(bySurface(mentions, '朱铁长老').normalizedKey).toBe('朱铁长老')
  })

  it('动词/身体字不进名字：陆仁说道只抽陆仁，林远皱眉只抽林远', () => {
    const mentions = extractMentions(['陆仁说道。林远皱起眉头。'], 1)
    const surfaces = mentions.map((m) => m.surface)
    expect(surfaces).toContain('陆仁')
    expect(surfaces).toContain('林远')
    expect(surfaces).not.toContain('陆仁说')
    expect(surfaces).not.toContain('林远皱')
  })
})

describe('extractMentions：停用词与人名黑名单', () => {
  it('此时/众人/脸色大变不得被抽取为人名', () => {
    const mentions = extractMentions(['此时众人脸色大变，忽然听见什么声音。'], 1)
    expect(mentions.map((m) => m.surface)).toEqual([])
  })

  it('姓氏与常用词撞车时不误抽：道路/高兴/石头/张家', () => {
    const mentions = extractMentions(['道路两旁，高兴的人群里，石头滚过，张家的大门开着。'], 1)
    expect(mentions.map((m) => m.surface)).toEqual([])
  })
})

describe('extractMentions：命名空间', () => {
  it('黑衣人/掌柜走章内临时角色；苏晴/诸葛青走全局', () => {
    const mentions = extractMentions(['黑衣人立在门边，掌柜低头拨着算盘。苏晴与诸葛青对视一眼。'], 3)
    expect(bySurface(mentions, '黑衣人').namespace).toBe('chapter')
    expect(bySurface(mentions, '掌柜').namespace).toBe('chapter')
    expect(bySurface(mentions, '苏晴').namespace).toBe('global')
    expect(bySurface(mentions, '诸葛青').namespace).toBe('global')
  })

  it('灰袍老者/老妪/路人也是章内临时角色', () => {
    const mentions = extractMentions(['灰袍老者与老妪对视，路人远远避开。'], 7)
    for (const label of ['灰袍老者', '老妪', '路人']) {
      expect(bySurface(mentions, label).namespace, label).toBe('chapter')
    }
  })
})

describe('extractMentions：呼语与第一人称', () => {
  it('引号内开头的“苏晴，”标 inQuote 且 roleHint=vocative', () => {
    const mentions = extractMentions(['“苏晴，小心！”陆仁低声提醒。'], 1)
    const vocative = bySurface(mentions, '苏晴')
    expect(vocative.inQuote).toBe(true)
    expect(vocative.roleHint).toBe('vocative')
    expect(bySurface(mentions, '陆仁').inQuote).toBe(false)
  })

  it('叙述里的“我”是高置信主角；引号里的“我”只是对话词，不注册为主角实体', () => {
    const narration = extractMentions(['我抬头看向陆仁。'], 1)
    const protagonist = bySurface(narration, '我')
    expect(protagonist.normalizedKey).toBe(PROTAGONIST_I_ENTITY_ID)
    expect(protagonist.inQuote).toBe(false)

    const quoted = extractMentions(['“我答应你。”陆仁说。'], 1)
    expect(quoted.some((m) => m.normalizedKey === PROTAGONIST_I_ENTITY_ID)).toBe(false)
  })
})

describe('extractMentions：名字可能尾字', () => {
  it('苏晴心中一惊 → 抽苏晴，不把「心」吞进名字', () => {
    const surfaces = extractMentions(['苏晴心中一惊。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('苏晴')
    expect(surfaces).not.toContain('苏晴心')
  })

  it('林明玉淡淡道 → 整名林明玉，不退成林明', () => {
    const surfaces = extractMentions(['林明玉淡淡道。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('林明玉')
    expect(surfaces).not.toContain('林明')
  })

  it('林向前淡淡道 → 整名林向前，不退成林向', () => {
    const surfaces = extractMentions(['林向前淡淡道。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('林向前')
    expect(surfaces).not.toContain('林向')
  })
})

describe('extractMentions：虚词姓不造幽灵实体', () => {
  it('向/从/和 紧邻汉字时不当姓：向苏晴/从苏晴/和云青 不注册', () => {
    const mentions = extractMentions(['他看向苏晴，他从苏晴身边走过，他和云青瑶对视，他向我点头。'], 1)
    const surfaces = mentions.map((m) => m.surface)
    expect(surfaces).toContain('苏晴')
    expect(surfaces).toContain('云青瑶')
    for (const ghost of ['向苏晴', '从苏晴', '和云青', '向我', '边走过']) {
      expect(surfaces, ghost).not.toContain(ghost)
    }
  })

  it('平静/平常 是普通词，不是人名', () => {
    const mentions = extractMentions(['他神色平静，语气平常。'], 1)
    expect(mentions.map((m) => m.surface)).toEqual([])
  })
})

describe('extractMentions：跨段未闭合引号', () => {
  it('续段开头的文字仍在上一个未闭合引号里：引号内的「我」不注册为主角', () => {
    const mentions = extractMentions(['“他说过……', '苏晴会回来的。”'], 1)
    expect(mentions.find((m) => m.surface === '苏晴')?.inQuote).toBe(true)
    expect(mentions.some((m) => m.normalizedKey === PROTAGONIST_I_ENTITY_ID)).toBe(false)
  })

  it('引号在续段里闭合后，叙述里的「我」仍是主角', () => {
    const mentions = extractMentions(['“他说过……', '就这样。”我叹了口气。'], 1)
    expect(mentions.some((m) => m.normalizedKey === PROTAGONIST_I_ENTITY_ID)).toBe(true)
  })
})

describe('extractMentions：性别与年龄线索', () => {
  it('他 → male；她/少女 → female + teen', () => {
    const male = extractMentions(['他拍了拍林远的肩膀。'], 1)
    expect(bySurface(male, '林远').genderHint).toBe('male')

    const female = extractMentions(['她看着少女苏晴。'], 1)
    const su = bySurface(female, '苏晴')
    expect(su.genderHint).toBe('female')
    expect(su.ageHint).toBe('teen')
  })

  it('老者 → elder，孩童 → child', () => {
    const old = extractMentions(['老者林远拄杖而立。'], 1)
    expect(bySurface(old, '林远').ageHint).toBe('elder')
    const child = extractMentions(['孩童陆仁躲在门后。'], 1)
    expect(bySurface(child, '陆仁').ageHint).toBe('child')
  })
})