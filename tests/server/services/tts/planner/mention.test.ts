import { describe, expect, it } from 'vitest'
import { extractMentions, isStopWordName, normalizeEntityName } from '@dsh-novel/server/services/tts/planner/mention.js'
import { PROTAGONIST_I_ENTITY_ID } from '@dsh-novel/server/services/tts/planner/types.js'
import type { ChapterCarryState, MentionRecord } from '@dsh-novel/server/services/tts/planner/types.js'

/**
 * 提及抽取的钉子。最贵的一条是「2–4 字人名禁前缀截断」：`林明远`/`林明哲`、`欧阳修`/`欧阳锋`
 * 若被截成两字键，实体图谱会在第一章就把两个人并成一个。其余钉子钉停用词、命名空间、
 * 引号内呼语与第一人称边界。
 */

function bySurface(mentions: readonly MentionRecord[], surface: string): MentionRecord {
  const found = mentions.find((m) => m.surface === surface)
  if (found === undefined)
    throw new Error(`没有抽到提及：${surface}；实际：${mentions.map((m) => m.surface).join('、')}`)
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
    inQuote: true,
    lastSpeakerId: 'global:林三',
    pingPongPair: null,
    activeChapterIndex,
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

describe('extractMentions：长名需证据与弱姓门', () => {
  it('名字后吞字退短：叶尘深吸/叶尘握紧/叶尘脸色 → 全是叶尘', () => {
    const surfaces = extractMentions(['叶尘深吸一口气，叶尘握紧拳头，叶尘脸色微变。'], 1).map((m) => m.surface)
    expect(surfaces).toEqual(['叶尘', '叶尘', '叶尘'])
  })

  it('共享前缀不截真名：林明远与林明哲各自成键', () => {
    const surfaces = extractMentions(['林明远看着林明哲。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('林明远')
    expect(surfaces).toContain('林明哲')
    expect(surfaces).not.toContain('林明')
  })

  it('弱姓两字要有紧贴说话提示：高远说道抽得到，山门/冷静抽不到', () => {
    expect(extractMentions(['高远说道：“走。”'], 1).map((m) => m.surface)).toContain('高远')
    expect(extractMentions(['他望向山门。'], 1).map((m) => m.surface)).toEqual([])
    expect(extractMentions(['陆青冷静地点头。'], 1).map((m) => m.surface)).not.toContain('冷静')
  })

  it('句中弱姓两字紧贴说话提示也放行（不按「非句首」一刀切）', () => {
    expect(extractMentions(['这时云青说道：“走。”'], 1).map((m) => m.surface)).toContain('云青')
    expect(extractMentions(['门前石山冷笑：“哼。”'], 1).map((m) => m.surface)).toContain('石山')
  })

  it('弱姓三字不受影响：云青瑶仍抽', () => {
    expect(extractMentions(['他和云青瑶对视。'], 1).map((m) => m.surface)).toContain('云青瑶')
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
  it('同指主语代词/同位称谓判定性别；跨引号、宾语代词、复数与称谓固有性别不串台', () => {
    const male = extractMentions(['林远笑了笑，他拍了拍衣袖。'], 1)
    expect(bySurface(male, '林远').genderHint).toBe('male')

    const female = extractMentions(['她看着少女苏晴。'], 1)
    const su = bySurface(female, '苏晴')
    expect(su.genderHint).toBe('female')
    expect(su.ageHint).toBe('teen')

    // 称谓固有性别优先于邻近异性别代词
    const sister = extractMentions(['苏师妹看着他微微一笑。'], 1)
    expect(bySurface(sister, '苏师妹').genderHint).toBe('female')
    const mister = extractMentions(['林公子对她说：“请坐。”'], 1)
    expect(bySurface(mister, '林公子').genderHint).toBe('male')

    // 跨引号隔离：对话里的“她”不得污染引号外的林远
    const crossQuote = extractMentions(['林远道：“她来了。”'], 1)
    expect(bySurface(crossQuote, '林远').genderHint).toBe('unknown')

    // 宾语代词不反向染主语；“拍了拍林远的肩膀”里的“他”是另一个人
    const objPronoun = extractMentions(['林远看着她。'], 1)
    expect(bySurface(objPronoun, '林远').genderHint).toBe('unknown')
    const otherSubject = extractMentions(['他拍了拍林远的肩膀。'], 1)
    expect(bySurface(otherSubject, '林远').genderHint).toBe('unknown')
    const objPossessive = extractMentions(['他拍了拍苏晴的肩膀。'], 1)
    expect(bySurface(objPossessive, '苏晴').genderHint).toBe('unknown')

    // 复数代词与第一人称「我」不误判
    const plural = extractMentions(['他们看向苏晴。'], 1)
    expect(bySurface(plural, '苏晴').genderHint).toBe('unknown')
    const firstPerson = extractMentions(['我看着她微微一笑。'], 1)
    expect(bySurface(firstPerson, '我').genderHint).toBe('unknown')
  })

  it('老者 → elder，孩童 → child', () => {
    const old = extractMentions(['老者林远拄杖而立。'], 1)
    expect(bySurface(old, '林远').ageHint).toBe('elder')
    const child = extractMentions(['孩童陆仁躲在门后。'], 1)
    expect(bySurface(child, '陆仁').ageHint).toBe('child')
  })
})

describe('extractMentions：词边界、数字名与锚点非姓氏发现', () => {
  it('唐三 / 张三 / 林一 正常抽出，不被 FUNCTION_TAIL 误杀', () => {
    const surfaces = extractMentions(['唐三沉声道：“别慌。”张三说道：“来了。”林一站在门外。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('唐三')
    expect(surfaces).toContain('张三')
    expect(surfaces).toContain('林一')
  })

  it('拒收候选只进 1 词元，不吞掉紧跟其后的真名', () => {
    const surfaces = extractMentions(['前方叶尘走了过来，他明白苏晴的意思。'], 1).map((m) => m.surface)
    expect(surfaces).toContain('叶尘')
    expect(surfaces).toContain('苏晴')
    expect(surfaces).not.toContain('方叶尘')
    expect(surfaces).not.toContain('明白苏')
  })

  it('西幻音译 / 绰号 / 称谓角色在强说话锚点发现并回扫全章', () => {
    const paragraphs = [
      '克莱恩叹了口气，低声说道：“不妙。”',
      '奥黛丽微微颔首，说道：“我明白了。”',
      '小舞惊呼道：“三哥小心！”',
      '药老沉声道：“别慌。”大师兄皱眉道：“进去看看。”',
      '碧瑶轻轻一笑：“你来了。”千仞雪冷声道：“找死。”',
      '周教授扶了扶眼镜，缓缓说道：“不错。”',
      '克莱恩与奥黛丽对视一眼。',
    ]
    const mentions = extractMentions(paragraphs, 1)
    const surfaces = mentions.map((m) => m.surface)
    for (const expected of ['克莱恩', '奥黛丽', '小舞', '药老', '大师兄', '碧瑶', '千仞雪', '周教授']) {
      expect(surfaces, expected).toContain(expected)
    }
    expect(mentions.filter((m) => m.surface === '克莱恩')).toHaveLength(2)
    expect(mentions.filter((m) => m.surface === '奥黛丽')).toHaveLength(2)
  })

  it('祈使感叹词“别冲动！”不抽出幽灵也不标 vocative', () => {
    const mentions = extractMentions(['“别冲动！”陈默一把拉住他。'], 1)
    const surfaces = mentions.map((m) => m.surface)
    expect(surfaces).toContain('陈默')
    expect(surfaces).not.toContain('别冲动')
    expect(mentions.some((m) => m.roleHint === 'vocative')).toBe(false)
  })

  it('真书回归：副词修饰语+地/着+说话动词与泛称后缀不造幽灵；种子不粘连后缀', () => {
    const mentions = extractMentions(
      [
        '他闻言说道：“走。”',
        '王五阴险地笑道：“好。”',
        '林墨冷哼道：“休想。”',
        '她郑重地问道：“当真？”',
        '在经过少年身旁时，少女停下了脚步。',
        '银儿很快分析道：“有问题。”',
        '银儿说道：“走吧。”',
      ],
      1,
    )
    const surfaces = mentions.map((m) => m.surface)
    expect(surfaces).toContain('王五')
    expect(surfaces).toContain('林墨')
    expect(surfaces).toContain('银儿')
    for (const ghost of ['闻言', '阴险', '冷哼', '郑重', '经过少年', '银儿很快', '银儿分析']) {
      expect(surfaces, ghost).not.toContain(ghost)
    }
  })
})

/**
 * 两遍扫描共用的分词 / 引号扫描缓存（以及 `normalizeEntityName` 的 memo）是纯缓存：同一输入必须
 * 给出逐项相同的输出，且不因调用次序串味。这条钉的是「缓存不改变语义」——它比单次抽取值更容易
 * 被将来的改动破坏（例如有人把按段的键换成按位置的键）。
 */
describe('extractMentions：重复调用与缓存', () => {
  const PARAS = [
    '林远看着苏晴，低声道：“走吧。”',
    '苏晴点了点头，转身离去。',
    '黑衣人从阴影里走了出来，灰袍老者跟在后面。',
  ]

  it('同一章同一输入重复调用，结果逐项相同', () => {
    const first = extractMentions(PARAS, 0)
    const second = extractMentions(PARAS, 0)
    const third = extractMentions(PARAS, 0)
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })

  it('同一段文本出现在不同引号起始态时，各自按自己的状态判定', () => {
    const carry: ChapterCarryState = { inQuote: true, lastSpeakerId: null, pingPongPair: null, activeChapterIndex: 0 }
    const cold = extractMentions(['苏晴来了。'], 1)
    const warm = extractMentions(['苏晴来了。'], 1, carry)
    expect(cold.map((m) => m.inQuote)).toEqual([false])
    expect(warm.map((m) => m.inQuote)).toEqual([true])
  })

  it('同一次调用里同一段文本落在不同引号起始态：缓存按状态分开认，不串味', () => {
    // 第 1 段开引号 → 第 2 段以「引号内」开始（同一段文本），收尾引号把它关上 → 第 3 段又是
    // 同一段文本但以「引号外」开始。若缓存键漏了起始态，第 3 段会复用第 2 段的扫描结果。
    const paragraphs = ['“苏晴开口。', '苏晴来了。”', '苏晴来了。”']
    const mentions = extractMentions(paragraphs, 0)
    expect(mentions.map((m) => [m.paragraphIndex, m.inQuote])).toEqual([
      [0, true],
      [1, true],
      [2, false],
    ])
  })
})
