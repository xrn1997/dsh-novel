import { describe, expect, it } from 'vitest'
import { isNonDialogueQuote, splitParagraphs } from '@dsh-novel/server/services/tts/planner/splitter.js'
import type { ChapterCarryState, RawFragment } from '@dsh-novel/server/services/tts/planner/types.js'

/**
 * 切分器的三条硬不变量：
 * ① 无损——同段所有片段的 `text` 拼起来逐字符等于原段（引号与空白都留着）；
 * ② 跨段引号只在**相邻章**接续；跳章必须冷启动（不许倒抓上一章）；
 * ③ 拟声/强调引号留在旁白，右邻心理描写把引号回标成内心独白。
 */

function fragmentsOf(fragments: readonly RawFragment[], paragraphIndex: number): RawFragment[] {
  return fragments.filter((f) => f.paragraphIndex === paragraphIndex)
}

function expectLossless(paragraphs: readonly string[], fragments: readonly RawFragment[]): void {
  paragraphs.forEach((paragraph, p) => {
    const own = fragmentsOf(fragments, p)
    if (paragraph.trim() === '') {
      expect(own, `纯空白段 p${p} 不产生片段`).toEqual([])
      return
    }
    expect(own.length, `p${p} 至少一个片段`).toBeGreaterThan(0)
    expect(own.map((f) => f.text).join(''), `p${p} 逐字符无损`).toBe(paragraph)
    expect(own[0]?.charStart, `p${p} 从 0 开始`).toBe(0)
    expect(own.at(-1)?.charEnd, `p${p} 到段末`).toBe(paragraph.length)
    for (let i = 1; i < own.length; i += 1) {
      expect(own[i]?.charStart, `p${p} 片段 ${i} 紧接前一片段`).toBe(own[i - 1]?.charEnd)
    }
    // 偏移与文本必须同时对齐：各自对而错位是本仓最隐蔽的一类坏切分
    own.forEach((fragment, index) => {
      expect(fragment.fragmentIndex, `p${p} 片段 ${index} 的序号与序位一致`).toBe(index)
      expect(fragment.text, `p${p} 片段 ${index} 的文本与偏移切片一致`).toBe(
        paragraph.slice(fragment.charStart, fragment.charEnd),
      )
    })
  })
}

describe('splitParagraphs：无损切分', () => {
  it('混合中英文、标点、省略号与空白的段落逐字符拼回原文', () => {
    const paragraphs = [
      '他抬头，低声道：“你来了。”',
      '「……『小心』……」她压低声音。',
      '普通旁白，没有引号。',
      '   ',
      '“未闭合的引号跨段……',
      '“续段结束。”',
      'English "quoted words" in narration.',
    ]
    const { fragments } = splitParagraphs(paragraphs, 3)
    expectLossless(paragraphs, fragments)
  })

  it('片段偏移/序号稳定：同一输入两次调用的 ID 完全一致', () => {
    const paragraphs = ['他抬头：“你来了。”', '“第二句。”']
    const a = splitParagraphs(paragraphs, 1)
    const b = splitParagraphs(paragraphs, 1)
    expect(a).toEqual(b)
    const ids = a.fragments.map((f) => f.id)
    expect(new Set(ids).size, '片段 ID 章内唯一').toBe(ids.length)
  })

  it('同一段的对白片段带开/闭引号标记；旁白段不带', () => {
    const { fragments } = splitParagraphs(['他抬头：“你来了。”'], 1)
    const dialogue = fragments.find((f) => f.kind === 'dialogue')
    expect(dialogue?.hasOpenQuote).toBe(true)
    expect(dialogue?.hasCloseQuote).toBe(true)
    const narration = fragments.find((f) => f.kind === 'narration')
    expect(narration?.hasOpenQuote).toBe(false)
    expect(narration?.hasCloseQuote).toBe(false)
  })
})

describe('splitParagraphs：嵌套引号', () => {
  it('「……『……』……」外层不被内层提前关闭', () => {
    const paragraph = '「……『小心』……」她压低声音。'
    const { fragments } = splitParagraphs([paragraph], 1)
    expectLossless([paragraph], fragments)
    expect(fragments.map((f) => f.kind)).toEqual(['dialogue', 'narration'])
    expect(fragments[0]?.text).toBe('「……『小心』……」')
  })
})

describe('splitParagraphs：跨段 inQuote 与跳章冷启动', () => {
  it('同章相邻段未闭合引号会接续，下一段闭合后复位', () => {
    const paragraphs = ['“第一段……', '“第二段……”']
    const first = splitParagraphs(paragraphs.slice(0, 1), 5)
    expect(first.nextCarry.inQuote).toBe(true)
    expect(first.fragments.at(-1)?.hasCloseQuote).toBe(false)

    const second = splitParagraphs(paragraphs, 5, first.nextCarry)
    expectLossless(paragraphs, second.fragments)
    expect(second.nextCarry.inQuote).toBe(false)
    expect(fragmentsOf(second.fragments, 1)[0]?.kind).toBe('dialogue')
  })

  it('跳章（carry 在第 4 章，当前第 8 章）强制冷启动：inQuote=false，且不继承说话人', () => {
    const carry: ChapterCarryState = {
      inQuote: true,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: ['global:陆仁', 'global:云青瑶'],
      activeChapterIndex: 4,
    }
    const { fragments, nextCarry } = splitParagraphs(['他说完就走了。'], 8, carry)
    expect(fragments.map((f) => f.kind)).toEqual(['narration'])
    expect(nextCarry.inQuote).toBe(false)
    expect(nextCarry.lastSpeakerId).toBeNull()
    expect(nextCarry.pingPongPair).toBeNull()
    expect(nextCarry.activeChapterIndex).toBe(8)
  })

  it('相邻章（第 2 章 carry，当前第 3 章）允许接续引号状态', () => {
    const carry: ChapterCarryState = {
      inQuote: true,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: null,
      activeChapterIndex: 2,
    }
    const { fragments } = splitParagraphs(['还没说完……”'], 3, carry)
    expect(fragments[0]?.kind).toBe('dialogue')
  })
})

describe('splitParagraphs：相邻章 carry 的真实扫描', () => {
  it('输入 carry 说在引号里，但本章末已闭合 → nextCarry.inQuote 以实际扫描为准', () => {
    const carry: ChapterCarryState = {
      inQuote: true,
      lastSpeakerId: null,
      pingPongPair: null,
      activeChapterIndex: 4,
    }
    const { fragments, nextCarry } = splitParagraphs(['你来了。”'], 5, carry)
    expect(fragments[0]?.kind).toBe('dialogue')
    expect(nextCarry.inQuote).toBe(false)
  })
})

describe('isNonDialogueQuote：短引用带句末标点仍是对白', () => {
  it('走！/滚。/谁？/快走！/嗯？ 一律保持对白', () => {
    for (const inner of ['走！', '滚。', '谁？', '快走！', '嗯？']) {
      expect(isNonDialogueQuote(inner, '', ''), inner).toBe(false)
    }
  })
})

describe('splitParagraphs：假朋友与引导词', () => {
  it('称作 / 传说中的 / 据说 / 咔嚓 都不拆出对白', () => {
    const paragraphs = [
      '他被人称作“天才”。',
      '传说中的“禁地”就在前方。',
      '据说那里是“禁地”。',
      '听到“咔嚓”一声，知道有人来了。',
    ]
    const { fragments } = splitParagraphs(paragraphs, 2)
    expectLossless(paragraphs, fragments)
    expect(
      fragments.map((f) => f.kind),
      JSON.stringify(fragments.map((f) => f.text)),
    ).toEqual(paragraphs.map(() => 'narration'))
  })
})

describe('isNonDialogueQuote：拟声/强调/术语', () => {
  it('短引用、拟声与术语只要周围没有说话动词就不是对白', () => {
    expect(isNonDialogueQuote('咔嚓', '他听见', '一声')).toBe(true)
    expect(isNonDialogueQuote('轰隆隆', '他听到', '的雷声')).toBe(true)
    expect(isNonDialogueQuote('咔嚓嚓~', '', '一声脆响')).toBe(true)
    expect(isNonDialogueQuote('砰！', '他听到', '一声')).toBe(true)
    expect(isNonDialogueQuote('轰隆！', '', '')).toBe(true)
    expect(isNonDialogueQuote('禁区', '所谓的', '不过如此')).toBe(true)
    expect(isNonDialogueQuote('天才', '他真是个', '')).toBe(true)
    expect(isNonDialogueQuote('天才', '他被称为', '')).toBe(true)
    expect(isNonDialogueQuote('长老当先', '', '这四个字的分量')).toBe(true)
  })

  it('强对白标记、长句、说话动词邻接时保持对白', () => {
    expect(isNonDialogueQuote('快走！', '', '')).toBe(false)
    expect(isNonDialogueQuote('啊！', '', '')).toBe(false)
    expect(isNonDialogueQuote('哈哈哈！', '', '')).toBe(false)
    expect(isNonDialogueQuote('你……你到底是谁！', '', '')).toBe(false)
    expect(isNonDialogueQuote('请。', '云青瑶执剑而立：', '')).toBe(false)
    expect(isNonDialogueQuote('天才', '他低声道：', '')).toBe(false)
    expect(isNonDialogueQuote('咔嚓', '他沉声道：', '')).toBe(false)
  })
})

describe('splitParagraphs：非对白引号留在旁白', () => {
  it('他听见“咔嚓”一声 / 所谓的“禁区”不过如此 / “轰隆隆”的雷声都不拆 dialogue', () => {
    const paragraphs = [
      '他听见“咔嚓”一声。',
      '所谓的“禁区”不过如此。',
      '他听到“轰隆隆”的雷声。',
      '『咔嚓嚓~』一声脆响，骨头错位的声音在寂静的密室里格外刺耳。',
      '众人这才想起『长者当先』这四个字的分量。',
    ]
    const { fragments } = splitParagraphs(paragraphs, 2)
    expectLossless(paragraphs, fragments)
    expect(
      fragments.map((f) => f.kind),
      '全部并入旁白',
    ).toEqual(paragraphs.map(() => 'narration'))
    expect(fragments.map((f) => f.paragraphIndex)).toEqual([0, 1, 2, 3, 4])
  })

  it('“快走！”这类带强对白标点的短引用仍是 dialogue', () => {
    const { fragments } = splitParagraphs(['“快走！”'], 2)
    expect(fragments.map((f) => f.kind)).toEqual(['dialogue'])
  })
})

describe('splitParagraphs：内心独白（OS）双向邻接', () => {
  it('左侧心理动词紧贴引号 → inner-monologue', () => {
    const { fragments } = splitParagraphs(['苏晴心中暗想：“今天真倒霉。”'], 4)
    expect(fragments.find((f) => f.text.startsWith('“'))?.kind).toBe('inner-monologue')
  })

  it('右侧邻接心理描写 → 把引号回标成 inner-monologue（含念头/心中一惊）', () => {
    const cases = [
      '“今天真倒霉。”苏晴暗自心想。',
      '“这老东西怎么还没来？”陆仁的这个念头刚刚产生。',
      '“难道他们已经发现了？”云青瑶心中一惊。',
    ]
    for (const paragraph of cases) {
      const { fragments } = splitParagraphs([paragraph], 4)
      expect(fragments.find((f) => f.text.startsWith('“'))?.kind, paragraph).toBe('inner-monologue')
    }
  })

  it('普通对白右邻是动作/说话标签时仍是 dialogue', () => {
    for (const paragraph of ['“你来了。”苏晴点头。', '“你来了。”陆仁说道。']) {
      const { fragments } = splitParagraphs([paragraph], 4)
      expect(fragments.find((f) => f.text.startsWith('“'))?.kind, paragraph).toBe('dialogue')
    }
  })

  it('ASCII 双引号跨段续引时段首 " 只跳过续引开符而不提前闭掉引文', () => {
    const first = splitParagraphs(['"First part...'], 6)
    expect(first.nextCarry.inQuote).toBe(true)
    const second = splitParagraphs(['"Second part." After'], 6, first.nextCarry)
    expectLossless(['"Second part." After'], second.fragments)
    expect(second.fragments.map((f) => [f.kind, f.text])).toEqual([
      ['dialogue', '"Second part."'],
      ['narration', ' After'],
    ])
    expect(second.nextCarry.inQuote).toBe(false)
  })
})
