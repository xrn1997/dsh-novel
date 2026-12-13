import { describe, expect, it } from 'vitest'
import { attributeSpeakers } from '@dsh-novel/server/services/tts/planner/constraints.js'
import { extractMentions } from '@dsh-novel/server/services/tts/planner/mention.js'
import { splitParagraphs } from '@dsh-novel/server/services/tts/planner/splitter.js'
import {
  LOW_CONFIDENCE_THRESHOLD,
  NARRATOR_ENTITY_ID,
  PROTAGONIST_I_ENTITY_ID,
  type AttributedFragment,
  type ChapterCarryState,
  type EntityConstraint,
} from '@dsh-novel/server/services/tts/planner/types.js'
import { must } from '../../../../support/fixture.js'

/**
 * 归因面的红线：
 * ① 强说话动词闸——`苏晴一愣` / `赵虎脸色大变` / `林远皱起眉头` 是反应句，绝不抢说话权；
 * ② 三位置显式归因（前导 / 后置 / 段内插入）+ 有限下段窥视；
 * ③ 引号内呼语不是说话人，而是下一轮无标签对白的优先目标；
 * ④ 无标签乒乓按 A/B 交替并随轮数衰减，低于阈值标 low-confidence；
 * ⑤ 用户覆盖无条件生效；跳章冷启动绝不继承上一章说话人。
 */

function attribute(
  paragraphs: readonly string[],
  chapterIndex: number,
  options: { carry?: ChapterCarryState; constraints?: readonly EntityConstraint[] } = {},
): readonly AttributedFragment[] {
  const split = splitParagraphs(paragraphs, chapterIndex, options.carry)
  const mentions = extractMentions(paragraphs, chapterIndex)
  const result = attributeSpeakers({
    fragments: split.fragments,
    mentions,
    chapterIndex,
    ...(options.carry === undefined ? {} : { carry: options.carry }),
    ...(options.constraints === undefined ? {} : { constraints: options.constraints }),
  })
  return result.fragments
}

function dialogues(fragments: readonly AttributedFragment[]): readonly AttributedFragment[] {
  return fragments.filter((f) => f.fragment.kind !== 'narration')
}

function oneLine(paragraph: string, chapterIndex = 1): AttributedFragment {
  const found = dialogues(attribute([paragraph], chapterIndex))[0]
  if (found === undefined) throw new Error(`没有对白片段：${paragraph}`)
  return found
}

describe('attributeSpeakers：同段前导强说话动词', () => {
  it('云青瑶并未理会朱铁，上前一步，缓缓说道： → 主语是句首的云青瑶，不是宾语朱铁', () => {
    const line = oneLine('云青瑶并未理会朱铁，上前一步，缓缓说道：“这株灵药，我云青瑶要定了。”')
    expect(line.speakerEntityId).toBe('global:云青瑶')
    expect(line.attributionSource).toBe('explicit-verb')
    expect(line.confidence).toBeGreaterThanOrEqual(0.9)
  })

  it('朱铁长老皱起眉头，沉声道： → 反应动作不抢主语；引号内呼语云青瑶不是说话人', () => {
    const line = oneLine('朱铁长老皱起眉头，沉声道：“云青瑶，你不要太过分。”')
    expect(line.speakerEntityId).toBe('global:朱铁长老')
    expect(line.attributionSource).toBe('explicit-verb')
    expect(line.speakerEntityId).not.toBe('global:云青瑶')
  })

  it('伊劲哉摇了摇头： → 冒号说话提示可以省掉动词，按 action-tag 绑定动作主语', () => {
    const line = oneLine('伊劲哉摇了摇头：“不必了。”')
    expect(line.speakerEntityId).toBe('global:伊劲哉')
    expect(line.attributionSource).toBe('action-tag')
  })

  it('苏晴一愣：“……” → 纯反应句即使带冒号也不得按 explicit-verb 绑定', () => {
    const line = oneLine('苏晴一愣：“你来了。”')
    expect(line.speakerEntityId).not.toBe('global:苏晴')
    expect(line.attributionSource).not.toBe('explicit-verb')
  })
})

describe('attributeSpeakers：同段后置标签', () => {
  it('“……”陆仁说道。 → 后置强动词绑定', () => {
    const line = oneLine('“你终于来了。”陆仁说道。')
    expect(line.speakerEntityId).toBe('global:陆仁')
    expect(line.attributionSource).toBe('explicit-verb')
    expect(line.confidence).toBeGreaterThanOrEqual(0.85)
  })

  it('“……”云青瑶收起玉笛，淡淡一笑。 → 中性动作标签归引号后的专名，来源记 action-tag', () => {
    const line = oneLine('“我等你很久了。”云青瑶收起玉笛，淡淡一笑。')
    expect(line.speakerEntityId).toBe('global:云青瑶')
    expect(line.attributionSource).toBe('action-tag')
    expect(line.confidence).toBeCloseTo(0.74, 2)
  })

  it('“走吧。”林远说完转身 → 说完算强说话动词，后置标签置信度 0.90', () => {
    const line = oneLine('“走吧。”林远说完转身。')
    expect(line.speakerEntityId).toBe('global:林远')
    expect(line.confidence).toBeCloseTo(0.9, 2)
  })

  it('后置标签只窥视闭合引号后 18 字：更远的名字不抢说话人', () => {
    const line = oneLine('“走吧。”他抬头看向远方的群山，沉默良久之后，林远才缓缓开口。')
    expect(line.speakerEntityId).not.toBe('global:林远')
    expect(line.attributionSource).toBe('fallback-narrator')
  })

  it('“……”我看着他，一字一句道。 → 第一人称主角按显式标签绑定', () => {
    const line = oneLine('“我说的都是真的。”我看着他，一字一句道。')
    expect(line.speakerEntityId).toBe(PROTAGONIST_I_ENTITY_ID)
    expect(line.speakerDisplayName).toBe('我')
    expect(line.attributionSource).toBe('explicit-verb')
  })

  it('陆仁看着我，低声道：“我答应你。” → 引号外的我归叙述者，说话人是陆仁', () => {
    const line = oneLine('陆仁看着我，低声道：“我答应你。”')
    expect(line.speakerEntityId).toBe('global:陆仁')
  })
})

describe('attributeSpeakers：最近非宾语绑定', () => {
  it('同段：反应人物在前、说话标签在后 → 两句都归真正的说话人', () => {
    const lines = dialogues(attribute(['“你走吧。”苏晴一愣，林远却道：“快走！”'], 1))
    expect(lines.map((l) => l.speakerEntityId)).toEqual(['global:林远', 'global:林远'])
    expect(lines[0]?.attributionSource).toBe('explicit-verb')
    expect(lines[1]?.attributionSource).toBe('carry')
    expect(lines[1]?.confidence).toBeCloseTo(0.88, 2)
  })

  it('跨行：后置标签在下段 → 上一句归标签主语，本段对白仍归同一人', () => {
    const lines = dialogues(attribute(['“你走吧。”', '苏晴一愣，林远却道：“快走！”'], 1))
    expect(lines.map((l) => l.speakerEntityId)).toEqual(['global:林远', 'global:林远'])
  })

  it('看向宾语：宾语不因靠近强动词被绑成说话人', () => {
    const lines = dialogues(attribute(['“你走吧。”他看向苏晴，沉声道：“快走！”'], 1))
    expect(lines.map((l) => l.speakerEntityId)).not.toContain('global:苏晴')
    expect(lines[0]?.attributionSource).toBe('fallback-narrator')
  })
})

describe('attributeSpeakers：前导动作标签收紧', () => {
  it('他看向苏晴： / 苏晴： → 宾语与裸名都不按 explicit-verb 绑定', () => {
    for (const paragraph of ['他看向苏晴：“快走！”', '苏晴：“快走！”']) {
      const line = oneLine(paragraph)
      expect(line.speakerEntityId, paragraph).not.toBe('global:苏晴')
      expect(line.attributionSource, paragraph).toBe('fallback-narrator')
    }
  })
})

describe('attributeSpeakers：强说话动词闸（Anti-Reaction Stealing）', () => {
  it('下段是听众反应时，云青瑶/萧火火/苏晴/赵虎/林远都不抢上一句说话权', () => {
    const cases: readonly [string, string][] = [
      ['“这株血灵芝，我要了。”', '正准备离开的云青瑶，听到人群之中传来的声音，娇躯僵硬，满脸寒霜。'],
      ['“就凭你，也敢拦我？”', '围观的人群发出一阵惊呼，萧火火的名字被反复提起。'],
      ['“你来了。”', '苏晴一愣，脸色发白。'],
      ['“你来了。”', '赵虎脸色大变。'],
      ['“你来了。”', '林远皱起眉头。'],
    ]
    for (const [quote, reaction] of cases) {
      const line = dialogues(attribute([quote, reaction], 1))[0]
      expect(line?.speakerEntityId, reaction).toBe(NARRATOR_ENTITY_ID)
      expect(line?.attributionSource, reaction).toBe('fallback-narrator')
    }
  })

  it('反例句里的角色只进上下文，不会以 explicit-verb 出现', () => {
    const fragments = attribute(
      ['“这株血灵芝，我要了。”', '正准备离开的云青瑶，听到人群之中传来的声音，娇躯僵硬，满脸寒霜。'],
      1,
    )
    const bound = dialogues(fragments).filter((f) => f.attributionSource === 'explicit-verb')
    expect(bound.map((f) => f.speakerDisplayName)).not.toContain('云青瑶')
  })
})

describe('attributeSpeakers：下段显式标签 vs 反例抑制', () => {
  it('下段“朱铁长老微微笑道”可验证上段对白', () => {
    const line = dialogues(attribute(['“你也配拿这柄剑？”', '朱铁长老微微笑道。'], 1))[0]
    expect(line?.speakerEntityId).toBe('global:朱铁长老')
    expect(line?.attributionSource).toBe('explicit-verb')
  })

  it('下段“云青瑶转过身，冷冷道”可验证上段对白', () => {
    const line = dialogues(attribute(['“此事与我无关。”', '云青瑶转过身，冷冷道。'], 1))[0]
    expect(line?.speakerEntityId).toBe('global:云青瑶')
  })

  it('下段以引号开头（“……”苏晴话音未落）时不许拿它验证上段', () => {
    const line = dialogues(attribute(['“你是谁？”', '“……”苏晴话音未落。'], 1))[0]
    expect(line?.speakerEntityId).not.toBe('global:苏晴')
    expect(line?.attributionSource).not.toBe('explicit-verb')
  })
})

describe('attributeSpeakers：呼语排除与反推下一轮', () => {
  it('陆仁对苏晴说“苏晴，别动！”：本句说话人是陆仁，下一句无标签对白优先给苏晴', () => {
    const lines = dialogues(attribute(['陆仁沉声道：“苏晴，别动！”', '“我数三声。”'], 1))
    expect(lines[0]?.speakerEntityId).toBe('global:陆仁')
    expect(lines[1]?.speakerEntityId).toBe('global:苏晴')
    expect(lines[1]?.attributionSource).toBe('vocative')
    expect(lines[1]?.confidence).toBeCloseTo(0.78, 2)
  })

  it('无标签的“苏晴，别动！”不把呼语苏晴当说话人，但会把苏晴推给下一轮', () => {
    const lines = dialogues(attribute(['“苏晴，别动！”', '“我数三声。”'], 1))
    expect(lines[0]?.speakerEntityId).not.toBe('global:苏晴')
    expect(lines[1]?.speakerEntityId).toBe('global:苏晴')
    expect(lines[1]?.attributionSource).toBe('vocative')
  })
})

describe('attributeSpeakers：无标签乒乓交替', () => {
  it('两句有标签 + 两句无标签：按 A/B/A/B 交替', () => {
    const lines = dialogues(
      attribute(['陆仁淡淡道：“你来了。”', '云青瑶冷声道：“我来了。”', '“东西带来了吗？”', '“带来了。”'], 1),
    )
    expect(lines.map((l) => l.speakerEntityId)).toEqual([
      'global:陆仁',
      'global:云青瑶',
      'global:陆仁',
      'global:云青瑶',
    ])
    expect(lines[2]?.attributionSource).toBe('ping-pong')
    expect(lines[3]?.attributionSource).toBe('ping-pong')
    expect(lines[2]?.confidence).toBeCloseTo(0.8, 2)
    expect(lines[3]?.confidence).toBeCloseTo(0.72, 2)
  })

  it('连续 6 轮无标签：交替正确，后两轮低置信度', () => {
    const paragraphs = [
      '陆仁淡淡道：“第一句。”',
      '云青瑶冷声道：“第二句。”',
      '“第三句。”',
      '“第四句。”',
      '“第五句。”',
      '“第六句。”',
      '“第七句。”',
      '“第八句。”',
    ]
    const lines = dialogues(attribute(paragraphs, 1))
    expect(lines.map((l) => l.speakerEntityId)).toEqual([
      'global:陆仁',
      'global:云青瑶',
      'global:陆仁',
      'global:云青瑶',
      'global:陆仁',
      'global:云青瑶',
      'global:陆仁',
      'global:云青瑶',
    ])
    const untagged = lines.slice(2)
    expect(untagged.map((l) => l.isLowConfidence)).toEqual([false, false, true, true, true, true])
    expect(untagged.at(-1)?.confidence).toBeLessThan(LOW_CONFIDENCE_THRESHOLD)
    expect(untagged.at(-2)?.isLowConfidence).toBe(true)
  })
})

describe('attributeSpeakers：段内插入分割', () => {
  it('“A。”陆仁说道。“B。” → 第二句通过 carry 继承陆仁', () => {
    const lines = dialogues(attribute(['“A。”陆仁说道。“B。”'], 1))
    expect(lines.map((l) => l.speakerEntityId)).toEqual(['global:陆仁', 'global:陆仁'])
    expect(lines[1]?.attributionSource).toBe('carry')
    expect(lines[1]?.confidence).toBeCloseTo(0.88, 2)
  })

  it('“A。”陆仁说道。“B。”云青瑶说道。 → 第二句以后置标签为准，不被插入 carry 抢走', () => {
    const lines = dialogues(attribute(['“A。”陆仁说道。“B。”云青瑶说道。'], 1))
    expect(lines.map((l) => l.speakerEntityId)).toEqual(['global:陆仁', 'global:云青瑶'])
  })
})

describe('attributeSpeakers：用户覆盖与旁白', () => {
  it('user speaker-override 无条件覆盖规则归因', () => {
    const paragraphs = ['陆仁说道：“你来了。”']
    const split = splitParagraphs(paragraphs, 1)
    const dialogue = split.fragments.find((f) => f.kind !== 'narration')
    if (dialogue === undefined) throw new Error('缺少对白片段')
    const constraint: EntityConstraint = {
      id: 'override-1',
      kind: 'speaker-override',
      a: '苏晴',
      value: 'global:苏晴',
      source: 'user',
      weight: 100,
      chapterIndex: 1,
      fragmentId: dialogue.id,
      createdAt: 1,
    }
    const line = oneLineWithConstraints(paragraphs, [constraint])
    expect(line.speakerEntityId).toBe('global:苏晴')
    expect(line.attributionSource).toBe('user-override')
    expect(line.confidence).toBe(1)
  })

  it('旁白片段固定归 narrator，confidence=1', () => {
    const fragments = attribute(['他抬头：“你来了。”'], 1)
    const narration = fragments.find((f) => f.fragment.kind === 'narration')
    expect(narration?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(narration?.speakerDisplayName).toBe('narrator')
    expect(narration?.confidence).toBe(1)
  })
})

function oneLineWithConstraints(
  paragraphs: readonly string[],
  constraints: readonly EntityConstraint[],
): AttributedFragment {
  const found = dialogues(attribute(paragraphs, 1, { constraints }))[0]
  if (found === undefined) throw new Error('没有对白片段')
  return found
}

describe('attributeSpeakers：跨章 carry', () => {
  it('跳章冷启动：carry 在第 4 章、当前第 8 章，上一章说话人绝不继承', () => {
    const carry: ChapterCarryState = {
      inQuote: false,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: ['global:陆仁', 'global:云青瑶'],
      activeChapterIndex: 4,
    }
    const line = dialogues(attribute(['“你来了。”'], 8, { carry }))[0]
    expect(line?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(line?.attributionSource).toBe('fallback-narrator')
  })

  it('相邻章 carry：无标签对白允许继承上一章最后说话人', () => {
    const carry: ChapterCarryState = {
      inQuote: false,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: null,
      activeChapterIndex: 2,
    }
    const line = dialogues(attribute(['“你来了。”'], 3, { carry }))[0]
    expect(line?.speakerEntityId).toBe('global:陆仁')
    expect(line?.attributionSource).toBe('carry')
    // 跨章续写的「不确定」必须可见，避免带着 0.68 假装确定、永不进导演复核
    expect(line?.confidence).toBeCloseTo(0.6, 2)
    expect(line?.isLowConfidence).toBe(true)
  })
})

describe('attributeSpeakers：右邻 OS', () => {
  it('“今天真倒霉。”苏晴暗自心想。 → 独白归苏晴', () => {
    const line = oneLine('“今天真倒霉。”苏晴暗自心想。')
    expect(line.fragment.kind).toBe('inner-monologue')
    expect(line.speakerEntityId).toBe('global:苏晴')
    expect(line.attributionSource).toBe('monologue-neighbor')
  })

  it('“这老东西怎么还没来？”陆仁的这个念头刚刚产生。 → 独白归陆仁', () => {
    const line = oneLine('“这老东西怎么还没来？”陆仁的这个念头刚刚产生。')
    expect(line.speakerEntityId).toBe('global:陆仁')
    expect(line.attributionSource).toBe('monologue-neighbor')
  })

  it('“难道他们已经发现了？”云青瑶心中一惊。 → 独白归云青瑶', () => {
    const line = oneLine('“难道他们已经发现了？”云青瑶心中一惊。')
    expect(line.speakerEntityId).toBe('global:云青瑶')
    expect(line.attributionSource).toBe('monologue-neighbor')
  })

  it('director 的 speaker-override 在无用户覆盖时生效；同片用户覆盖永远压过导演', () => {
    const split = splitParagraphs(['“谁在外面？”'], 1)
    const fragId = must(split.fragments[0], '对白片段').id
    const directorOnly = oneLineWithConstraints(
      ['“谁在外面？”'],
      [
        {
          id: 'dir-1',
          kind: 'speaker-override',
          a: 'global:林远',
          value: 'global:林远',
          fragmentId: fragId,
          source: 'director',
          weight: 1,
          createdAt: 1,
        },
      ],
    )
    expect(directorOnly.speakerEntityId).toBe('global:林远')
    expect(directorOnly.attributionSource).toBe('director-override')

    const userWins = oneLineWithConstraints(
      ['“谁在外面？”'],
      [
        {
          id: 'dir-1',
          kind: 'speaker-override',
          a: 'global:林远',
          value: 'global:林远',
          fragmentId: fragId,
          source: 'director',
          weight: 1,
          createdAt: 1,
        },
        {
          id: 'usr-1',
          kind: 'speaker-override',
          a: 'global:苏晴',
          value: 'global:苏晴',
          fragmentId: fragId,
          source: 'user',
          weight: 1,
          createdAt: 2,
        },
      ],
    )
    expect(userWins.speakerEntityId).toBe('global:苏晴')
    expect(userWins.attributionSource).toBe('user-override')
  })
})

describe('attributeSpeakers：宾语与环境描写不抢后置 action-tag', () => {
  it('“走吧。”他看向苏晴，转身离开。 → 宾语苏晴不抢后置说话权', () => {
    const line = oneLine('“走吧。”他看向苏晴，转身离开。')
    expect(line.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(line.attributionSource).toBe('fallback-narrator')
  })

  it('“走吧。”前方突然传来一阵警笛声。 → 环境/声音描写退回旁白', () => {
    const line = oneLine('“走吧。”前方突然传来一阵警笛声。')
    expect(line.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(line.attributionSource).toBe('fallback-narrator')
  })
})

describe('attributeSpeakers：真书回归（跨段呼语 / 面对着宾语 / 围观群演 / 代词共指）', () => {
  it('第 0 段引号里的呼语绝不越段贴给后面围观人群的无标签对白', () => {
    const lines = dialogues(
      attribute(
        [
          '“萧炎，斗之力，三段！”',
          '中年男子的话在广场的人群上带起了一阵嘲讽的骚动。',
          '“三段？嘿嘿，果然不出我所料。”',
          '“哎，这废物真是把家族的脸都给丢光了。”',
        ],
        1,
      ),
    )
    expect(lines).toHaveLength(3)
    expect(lines[1]?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(lines[2]?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
  })

  it('面对着萧炎的颓废，萧薰儿…认真的道：“…” → 跳过宾语萧炎，归萧薰儿', () => {
    const line = oneLine('面对着萧炎的颓废，萧薰儿纤细的眉毛微微皱了皱，认真的道：“萧炎哥哥，我相信你。”')
    expect(line.speakerEntityId).toBe('global:萧薰儿')
    expect(line.attributionSource).toBe('explicit-verb')
  })

  it('“他闻言冷哼道”借上文同性主语王五做局部代词共指，且不抽出闻言/冷哼', () => {
    const lines = dialogues(attribute(['王五皱起眉头。', '他闻言冷哼道：“休想！”'], 1))
    expect(lines[0]?.speakerEntityId).toBe('global:王五')
  })
})
