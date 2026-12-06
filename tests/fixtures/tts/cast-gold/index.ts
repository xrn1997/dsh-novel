import type { TtsSourceProfile } from '../../../../src/shared/wire.js'
import { NARRATOR_ENTITY_ID } from '../../../../src/services/tts/planner/types.js'

/**
 * 演员表抽取金标（自撰多题材网文样章，规避版权）。
 *
 * 标注口径：
 * - `persons` 是**书级**人物。`surfaces` 收所有可接受的表面串——`王林` 与 `王林师兄`
 *   是同一个人的两种合法称呼，都算对，但若未合并会以两行出现在名册里（碎片化读数由此统计）。
 * - `roles` 是本章合法出现的无名临时角色；它们的键带章号（`ch<章号>:<名>`），不跨章合并。
 * - `expectedDialogues` 对每一句核心对白/独白给出期望说话人（`GoldPerson.id`、章内角色名或 `__narrator__`），
 *   用来同时度量归因准确率与「幽灵抢台词」。
 * - 故意保留 `冷静` / `计划先` / `方出现` / `叶尘深` / `前方出现` / `别冲动` 等常见误抽词与跨章复现词。
 */
export interface GoldPerson {
  id: string
  surfaces: readonly string[]
}

export interface GoldDialogueExpectation {
  quoteIncludes: string
  speaker: string
}

export interface GoldChapter {
  id: string
  chapterIndex: number
  paragraphs: readonly string[]
  /** 本章出场的书级人物 id（对应 `GOLD_PERSONS`）。 */
  personIds: readonly string[]
  /** 本章合法的章内临时角色表面串。 */
  roles: readonly string[]
  /** 对白归因金标（可选/逐章断言说话人准确率与幽灵抢台词）。 */
  expectedDialogues: readonly GoldDialogueExpectation[]
}

export const GOLD_PERSONS: readonly GoldPerson[] = [
  { id: '叶尘', surfaces: ['叶尘'] },
  { id: '苏晴', surfaces: ['苏晴'] },
  { id: '王林', surfaces: ['王林', '王林师兄'] },
  { id: '陆青', surfaces: ['陆青'] },
  { id: '沈鸢', surfaces: ['沈鸢'] },
  { id: '秦无咎', surfaces: ['秦无咎'] },
  { id: '唐三', surfaces: ['唐三'] },
  { id: '药老', surfaces: ['药老'] },
  { id: '大师兄', surfaces: ['大师兄'] },
  { id: '克莱恩', surfaces: ['克莱恩'] },
  { id: '奥黛丽', surfaces: ['奥黛丽'] },
  { id: '阿尔杰', surfaces: ['阿尔杰'] },
  { id: '陈默', surfaces: ['陈默'] },
  { id: '林晓', surfaces: ['林晓'] },
  { id: '小周', surfaces: ['小周'] },
  { id: '周教授', surfaces: ['周教授'] },
  { id: '老张', surfaces: ['老张'] },
]

export const GOLD_CHAPTERS: readonly GoldChapter[] = [
  {
    id: 'ch1',
    chapterIndex: 1,
    personIds: ['叶尘', '苏晴', '王林'],
    roles: ['黑衣人'],
    paragraphs: [
      '夜色沉下来，青石巷里只剩风声。',
      '叶尘深吸一口气，强迫自己冷静下来。他计划先在城外落脚，再作打算。',
      '“别冲动。”苏晴低声说道，“他们人多。”',
      '叶尘明白她的意思，微微点头。',
      '王林师兄从巷口走来，神情凝重。王林压低声音道：“城东出事了。”',
      '“什么事？”叶尘问道。',
      '“有人看见黑衣人进了旧宅。”王林答道。',
      '苏晴皱眉，目光扫过四周。巷子尽头忽然出现一点灯火，前方出现一道黑影。',
      '黑衣人停在檐下，没有说话。',
      '叶尘没有计较，转身便走。',
    ],
    expectedDialogues: [
      { quoteIncludes: '别冲动', speaker: '苏晴' },
      { quoteIncludes: '他们人多', speaker: '苏晴' },
      { quoteIncludes: '城东出事了', speaker: '王林' },
      { quoteIncludes: '什么事', speaker: '叶尘' },
      { quoteIncludes: '有人看见黑衣人进了旧宅', speaker: '王林' },
    ],
  },
  {
    id: 'ch2',
    chapterIndex: 2,
    personIds: ['叶尘', '陆青'],
    roles: ['灰袍老者'],
    paragraphs: [
      '天刚蒙蒙亮，叶尘便出了城。',
      '城外的官道上，陆青牵着一匹马等他。',
      '“你迟了。”陆青说道。',
      '叶尘没有答话，只把包袱递了过去。',
      '远处走来一位灰袍老者，脚步极轻。灰袍老者停在十步之外，拱手道：“二位可是要去青云山？”',
      '陆青冷静地点头，反问道：“阁下认得我们？”',
      '灰袍老者笑了笑，没有回答。',
      '叶尘心中警觉，手已经按在剑柄上。他低声道：“小心。”',
      '山道旁忽然响起一阵马蹄声，尘土飞扬。',
    ],
    expectedDialogues: [
      { quoteIncludes: '你迟了', speaker: '陆青' },
      { quoteIncludes: '二位可是要去青云山', speaker: '灰袍老者' },
      { quoteIncludes: '阁下认得我们', speaker: '陆青' },
      { quoteIncludes: '小心', speaker: '叶尘' },
    ],
  },
  {
    id: 'ch3',
    chapterIndex: 3,
    personIds: ['叶尘', '沈鸢', '秦无咎'],
    roles: ['黑衣人'],
    paragraphs: [
      '青云山下，雾气很重。',
      '沈鸢立在石阶前，手里握着一柄青锋剑。',
      '“秦无咎已经到了。”沈鸢说道。',
      '叶尘皱眉，望向山门。秦无咎这个名字，他听过。',
      '山门两侧站着四名黑衣人，个个面无表情。',
      '沈鸢低声道：“别惊动他们。”',
      '秦无咎从殿内走出，一袭黑袍，面色平静。',
      '“叶尘，你终于来了。”秦无咎淡淡道。',
      '叶尘平静地点头，心中却在计较退路。',
    ],
    expectedDialogues: [
      { quoteIncludes: '秦无咎已经到了', speaker: '沈鸢' },
      { quoteIncludes: '别惊动他们', speaker: '沈鸢' },
      { quoteIncludes: '你终于来了', speaker: '秦无咎' },
    ],
  },
  {
    id: 'ch4',
    chapterIndex: 4,
    personIds: ['叶尘', '苏晴', '唐三', '药老', '大师兄'],
    roles: [],
    paragraphs: [
      '青云宗外，筑基期修士排成长队，聚灵阵的微光照亮高台之上。',
      '“白骨崖那边有异动。”唐三沉声说道，目光扫过石碑前。',
      '药老沉声道：“莫要大意，东荒域近来不太平。”',
      '大师兄皱眉道：“我先去山谷中探查。”',
      '苏晴与叶尘站在一旁，并未插话。',
      '“聚灵阵快撑不住了。”唐三低声道。',
    ],
    expectedDialogues: [
      { quoteIncludes: '白骨崖那边有异动', speaker: '唐三' },
      { quoteIncludes: '莫要大意', speaker: '药老' },
      { quoteIncludes: '我先去山谷中探查', speaker: '大师兄' },
      { quoteIncludes: '聚灵阵快撑不住了', speaker: '唐三' },
    ],
  },
  {
    id: 'ch5',
    chapterIndex: 5,
    personIds: ['克莱恩', '奥黛丽', '阿尔杰'],
    roles: [],
    paragraphs: [
      '黑夜笼罩着街道，马车停在教堂门外，灰雾在远处翻涌。',
      '克莱恩叹了口气，低声说道：“计划有变，大家小心。”',
      '“明白，先生。”奥黛丽微微颔首，说道：“教堂内部没有异样。”',
      '“东区码头呢？”',
      '“暂时安全。”',
      '“这老东西在隐瞒什么？”阿尔杰暗自心想。',
      '阿尔杰沉声道：“别忘了黑夜的规矩。”',
    ],
    expectedDialogues: [
      { quoteIncludes: '计划有变', speaker: '克莱恩' },
      { quoteIncludes: '明白，先生', speaker: '奥黛丽' },
      { quoteIncludes: '教堂内部没有异样', speaker: '奥黛丽' },
      { quoteIncludes: '东区码头呢', speaker: '克莱恩' },
      { quoteIncludes: '暂时安全', speaker: '奥黛丽' },
      { quoteIncludes: '这老东西在隐瞒什么', speaker: '阿尔杰' },
      { quoteIncludes: '别忘了黑夜的规矩', speaker: '阿尔杰' },
    ],
  },
  {
    id: 'ch6',
    chapterIndex: 6,
    personIds: ['陈默', '林晓', '小周', '周教授', '老张'],
    roles: [],
    paragraphs: [
      '“别冲动！”陈默一把拉住他。',
      '“情况怎么样？”老张问道。',
      '小周推门进来，急声说道：“楼下出事了！”',
      '周教授扶了扶眼镜，缓缓说道：“先把数据收好。”',
      '他看向林晓，说道：“跟紧我。”',
      '“走吧。”前方突然传来一阵警笛声。',
      '林晓点头道：“我准备好了。”',
    ],
    expectedDialogues: [
      { quoteIncludes: '别冲动', speaker: '陈默' },
      { quoteIncludes: '情况怎么样', speaker: '老张' },
      { quoteIncludes: '楼下出事了', speaker: '小周' },
      { quoteIncludes: '先把数据收好', speaker: '周教授' },
      { quoteIncludes: '跟紧我', speaker: NARRATOR_ENTITY_ID },
      { quoteIncludes: '走吧', speaker: NARRATOR_ENTITY_ID },
      { quoteIncludes: '我准备好了', speaker: '林晓' },
    ],
  },
  {
    id: 'ch7',
    chapterIndex: 7,
    personIds: ['叶尘', '苏晴'],
    roles: [],
    paragraphs: [
      '叶尘回到青石巷里，强迫自己冷静下来。',
      '“别冲动，计划先放在一边。”苏晴说道。',
      '两人站在石阶前，山道旁再次出现雾气。叶尘看着前方出现的黑影，没有说话。',
      '“他们终于来了。”叶尘低声道。',
      '“走吧，别冲动。”苏晴答道。',
    ],
    expectedDialogues: [
      { quoteIncludes: '计划先放在一边', speaker: '苏晴' },
      { quoteIncludes: '他们终于来了', speaker: '叶尘' },
      { quoteIncludes: '走吧，别冲动', speaker: '苏晴' },
    ],
  },
]

/** T1 画像：只开多声，不带指令——金标只量实体，不量引擎能力。 */
export const GOLD_PROFILE: TtsSourceProfile = {
  tier: 'T1',
  voiceCountSameLang: 2,
  instructionKind: 'none',
  hasAudioTags: false,
  hasServerRate: false,
  hasVoiceDesign: false,
  profileFingerprint: 'cast-gold-000000',
}
