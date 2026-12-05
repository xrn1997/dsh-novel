import {
  PROTAGONIST_I_ENTITY_ID,
  type ChapterCarryState,
  type EntityAgeHint,
  type EntityGender,
  type MentionNamespace,
  type MentionRecord,
} from './types.js'
import { scanQuotes } from './splitter.js'

/**
 * 角色提及抽取：**不引重型分词**，靠姓氏表 + 称谓后缀 + 停用词黑名单把「谁被提到了」抽出来。
 *
 * 最重要的一条不变量：**2–4 字人名永不截成前缀**。`林明远` 与 `林明哲`、`欧阳修` 与 `欧阳锋`
 * 必须各自成键；只有在整名匹配失败时，才允许退到 2 字名（如 `陆仁说道` 只抽 `陆仁`），
 * 而退到 2 字名时仍要先过停用词与功能字表，绝不把 `此时` / `众人` / `脸色` 当人。
 *
 * 命名空间：有姓的专名走 `global`；`黑衣人` / `掌柜` / `灰袍老者` 这类无名临时角色走 `chapter`，
 * 第 1 章的黑衣人与第 42 章的黑衣人因此天然不合并。
 */

// ── 姓氏表 ──────────────────────────────────────────────────────────────

/** 复姓：先按两字姓匹配，再取 1–2 个名字字（`欧阳修` / `欧阳锋` 都是 3 字整名）。 */
const COMPOUND_SURNAMES = [
  '欧阳', '上官', '司马', '慕容', '诸葛', '公孙', '皇甫', '端木', '夏侯', '独孤',
  '长孙', '南宫', '令狐', '轩辕', '宇文', '东方', '西门', '尉迟', '呼延', '澹台',
  '公冶', '宗政', '濮阳', '淳于', '单于', '太叔', '申屠', '公羊', '闻人', '赫连',
] as const

/**
 * 常见单姓（覆盖前 150 常见中文姓氏，外加网文里高频的冷姓）。
 * 刻意不收 `老` / `少`：它们只该走称谓角色（`老者` / `少女`），收进来会把「老者林远」
 * 抽成两个实体并让归因抢主语。
 */
const SINGLE_SURNAMES = new Set(
  '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓黑路',
)

/** 称谓/职务后缀：跟在姓名后一起算表面串（`朱铁长老` 不截成 `朱铁`）。 */
const TITLE_SUFFIXES = [
  '掌门', '长老', '师兄', '师姐', '师弟', '师妹', '仙子', '公子', '小姐', '少爷',
  '老爷', '夫人', '医生', '警官', '队长', '部长', '主任', '教授', '老板', '掌柜',
  '前辈', '大叔', '老者', '少女', '少年', '大人', '将军', '陛下', '殿下', '阁下',
  '先生', '太太', '姑娘', '师父', '师傅', '师叔', '师伯', '道友', '道友',
].sort((a, b) => b.length - a.length)

/** 无名临时角色的精确词表（走 `chapter` 命名空间）。 */
const ROLE_LABELS = [
  '灰袍老者', '黑衣老者', '白衣老者', '黑衣人', '白衣人', '青衣人', '灰衣人', '紫衣人', '红衣人',
  '黑袍人', '白袍人', '青袍人', '蒙面人', '神秘人', '面具人', '斗篷人',
  '店小二', '掌柜', '老板', '伙计', '小二', '路人', '老妪', '老者', '老翁', '婆子',
  '少女', '少年', '孩童', '小孩', '汉子', '大汉', '妇人', '男子', '女子', '侍卫',
  '护卫', '侍女', '小厮', '车夫', '船夫', '樵夫', '渔夫', '乞丐', '和尚', '道士',
  '尼姑', '管家', '村长', '里正', '衙役', '捕快', '镖师', '账房', '前辈',
].sort((a, b) => b.length - a.length)

/** 颜色/材质 + 人/客/者 的临时角色模式（`灰袍老者` 一类）。 */
const ROLE_PATTERNS: readonly RegExp[] = [
  /^(?:黑|白|青|灰|紫|红|黄|蓝)(?:衣|袍|衫|巾|纱)(?:人|客|者|汉|妇|女|男|翁|妪)$/u,
  /^(?:黑|白|青|灰|紫|红|黄|蓝)(?:衣|袍|衫)(?:老者|老人|汉子|大汉|妇人|女子|少女|少年)$/u,
  /^(?:蒙面|神秘|面具|斗篷|蓑衣)(?:人|客|者)$/u,
]

// ── 停用词与功能字 ──────────────────────────────────────────────────────

/** 高频副词/连词/时间/方位/人体/反应词：抽到这些当人名会把整章说话人都绑歪。 */
const STOP_WORDS = new Set([
  '忽然', '突然', '此时', '这时', '那时', '顿时', '片刻', '随后', '随即', '紧接着', '接着', '然后',
  '于是', '因此', '然而', '但是', '只是', '不过', '已经', '正在', '仍是', '还是', '也是', '都是',
  '便是', '就是', '却是', '这个', '那个', '这些', '那些', '这里', '那里', '那边', '这时',
  '心中', '心里', '心头', '眉头', '目光', '眼神', '眼中', '眼里', '脸色', '声音', '语气', '神色',
  '表情', '面容', '嘴角', '脸上', '身上', '手中', '身后', '面前', '身旁', '四周', '周围', '空中',
  '地上', '远处', '近处', '众人', '大家', '两人', '二人', '三人', '几人', '那人', '此人', '一人',
  '什么', '怎么', '为什么', '为何', '难道', '不知', '只见', '只听', '听见', '听到', '看着', '看到',
  '看见', '感觉', '觉得', '知道', '一愣', '一怔', '一惊', '一震', '苦笑', '点头', '摇头', '起身',
  '沉默', '微微', '缓缓', '淡淡', '冷冷', '沉声', '低声', '轻声', '厉声', '怒喝', '冷笑', '开口',
  '解释', '打断', '反问', '追问', '话音', '瞬间', '刹那', '猛地', '蓦地', '应该', '可能', '似乎',
  '仿佛', '好像', '果然', '居然', '竟然', '自然', '当然', '依然', '仍旧', '仍然', '一种', '一股',
  '一丝', '一抹', '一道', '一片', '一声', '一句', '一眼', '一步', '一把', '一剑', '一掌',
  '平静', '平常', '平淡', '平时',
])

/** 反应/人体/动作后缀：3 字候选若以这些字收尾，多半是把下一个动词吞进了名字。 */
const REJECT_TAIL = new Set(
  '说道问答喊叫答喝吼哼嗤哂笑怒冷沉轻低缓微淡苦笑叹摇点皱转抬走跑站坐看听想知觉望盯瞥瞧瞪咬牙闹骂斥嚷念叨讲谈叙询回拄抚握提拔挥拂甩抱背扶拦挡劈斩刺踢踹蹲跪靠躺趴滚爬跃纵掠奔驰冲退进出入过越穿绕停住立卧醒睡睁闭扫环咬辨'
  + '对把被将让使令给向从往到于在为以因所得地着了的是有无不没未别再又也都只很太更最已曾会能可应该要想愿敢肯须必需'
  + '躲藏逃追赶打杀砍射扔抛接拿取放收开关推拉拽扯撕折断破碎燃踩踏跳跃飞落升降飘流涌滚等找搜寻搜查救帮护守攻防搂牵拖举丢捡拾捏掐拧扭切割扎插抽拍敲击砸撞啃吞吃嚼咽吸呼吹唱念读写刻雕烧烤煮蒸炒洗刷擦抹扫晾晒锁解系绑捆包裹穿脱戴摘挂贴剪缝补拆毁埋挖填堵塞通露隐消散聚合分裂变暗悄默猛骤顿忽蓦径依仍刚便就却竟居果显似仿犹宛若',
)
const ACTION_TAIL = new Set(
  '抬躲藏逃追赶打杀砍射扔抛接拿取放收开关推拉拽扯撕折断破碎燃踩踏跳跃飞落升降飘流涌滚等找搜寻搜查救帮护守攻防搂牵拖举丢捡拾捏掐拧扭切割扎插抽拍敲击砸撞啃吞吃嚼咽吸呼吹唱念读写刻雕烧烤煮蒸炒洗刷擦抹扫晾晒锁解系绑捆包裹穿脱戴摘挂贴剪缝补拆毁埋挖填堵塞通露隐消散',
)
const REJECT_TAIL_EXTRA = new Set('一三十个只些么呢吧啊呀哦嗯吗之其此那这哪谁何若如似像为以因所得地过起下上下中内外后左右同并而且则若众们与和跟同头脸眼手脚身口心眉声气色光影背腰腿臂指掌拳胸腹肩颈耳鼻嘴唇牙舌骨血肉皮')
const FUNCTION_TAIL = new Set('的了着是在和与把被不没很就都又才已便却还也一三十个只些么呢吧啊呀哦嗯吗之其此那这哪谁何若如似像为以因所得地过起下上下中内外前后左右同并而且则若人众们')

/**
 * 虚词姓：`向/从/和/于/…` 在中文本里绝大多数时候是介词或连词。紧邻汉字时不当姓，
 * 否则「他看向苏晴」「他和云青瑶」会抽出 `向苏晴` / `和云青` 这类幽灵实体。
 * 句首或标点后仍允许（`，向问天说道`）。
 */
const FUNCTION_LIKE_SURNAMES = new Set('向从和于与同对为给在往朝跟由自边平步')

/**
 * 名字可能尾字：`前` 既可以是名字的末字（`林向前`），也可以是方位词的开头（`向前走`）。
 * 仅当它起头就是常见方位词时，才回退到短名。
 */
const NAME_TAIL_CONTINUATION = new Map<string, readonly string[]>([
  ['前', ['向前', '前进', '前面', '前方', '上前', '面前', '眼前', '前边', '前后', '前头', '前往', '前路']],
])

const HAN_ONLY = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/u

/** 强说话/心声提示（只用于上下文权重与主语位置，不在这里做归因）。 */
const SPEECH_CUE_RE = /说道|笑道|沉声道|低声道|冷声道|淡淡道|冷冷道|轻声道|怒喝道|厉声道|问道|答道|喊道|叫道|喝道|回道|回应|开口|解释|反问|追问|打断|嘀咕|嘟囔|喃喃|附和|哂笑|冷笑|轻声说|笑骂|惊呼|叹息|心想|暗道|暗忖|思忖|自言自语|(?:说|问|喊|叫|答|喝)(?=[：:。，！？\s]|$)|(?<![知难不味报])道(?=[：:。，！？\s]|$)/u

// ── 归一化与停用词 ──────────────────────────────────────────────────────

/**
 * 归一化实体名：去前后空白、包裹引号/括弧/标点与尾随括注，**不截断任何名字字**。
 * `“苏晴，”` → `苏晴`；`（林明远）` → `林明远`；`欧阳修。` → `欧阳修`。
 */
export function normalizeEntityName(raw: string): string {
  let text = raw.trim()
  // 先剥成对包裹（可多层：`「（苏晴）」`）
  for (let round = 0; round < 4; round += 1) {
    const before = text
    text = text
      .replace(/^[（(【\u005B〔「『《〈“”"'‘’]+/u, '')
      .replace(/[）)】\]〕」』》〉“”"'‘’]+$/u, '')
      .replace(/[（(][^（）()]*[）)]$/u, '')
      .replace(/^[（(][^（）()]*[）)]/u, '')
    if (text === before) break
  }
  // 句读/符号只在首尾剥；中文姓名内部的排版空白也去掉（`黑衣 人` → `黑衣人`），
  // 复姓与名字的字一个不动。
  text = text.replace(/(?<=[\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/gu, '')
  return text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '').trim()
}

/** 姓氏 + 常用词撞车的黑名单：这些两字串在叙述里是普通词，不是人。 */
const COMMON_NON_NAMES = new Set([
  '道路', '路边', '路口', '白色', '白天', '白云', '白雪', '高兴', '高速', '高处', '高原',
  '黄金', '林间', '林中', '林内', '林外', '苏州', '陈年', '李子', '王朝', '王道', '江湖',
  '江水', '杨树', '柳树', '花丛', '石头', '张家', '王家', '李家', '刘家', '陈家', '杨家',
  '赵家', '周家', '吴家', '郑家', '冯家', '苏家', '林家', '马家', '牛家', '高家', '黄家',
  '何家', '郭家', '罗家', '梁家', '宋家', '唐家', '许家', '韩家', '曾家', '彭家', '萧家',
])

/** 停用词 / 非人名黑名单：`此时`、`众人`、`脸色大变` 一律不是人。 */
export function isStopWordName(raw: string): boolean {
  const name = normalizeEntityName(raw)
  if (name === '') return true
  if (STOP_WORDS.has(name)) return true
  if (COMMON_NON_NAMES.has(name)) return true
  // 「张家」「李家」是家族/地点标签，不是某个人的名
  if (name.length === 2 && name.endsWith('家')) return true
  // 反应句片段常被姓氏规则切成「脸色大变」这类词：含这些语素就不当人名
  return /(一愣|一怔|一惊|一震|脸色|眉头|目光|眼神|声音|语气|心中|心里|心头|众人|此时|这时|那时|忽然|突然|顿时|片刻|随后|紧接着|什么|怎么|为什么|不知|难道|只见|听见|听到|看着|看到|看见|两人|二人|几人|那人|此人|大家)/u.test(name)
}

// ── 引号辅助（只判 inQuote / 呼语位置；扫描状态机复用切分器） ────────────────

function spanAt(spans: readonly { start: number; end: number }[], offset: number): { start: number; end: number } | undefined {
  // 用 `>=`：续段携带进来的引号区间从 0 开始，首字符本身就在引号里
  return spans.find((s) => offset >= s.start && offset < s.end)
}

// ── 候选匹配 ────────────────────────────────────────────────────────────

interface Candidate {
  surface: string
  namespace: MentionNamespace
  hasTitle: boolean
  compound: boolean
}

function lastChar(s: string): string {
  return s.slice(-1)
}

/** 2 字名只拦功能字尾；3–4 字名才拦动词/人体尾——`张三` 不能被误杀。 */
function tailAllowed(name: string): boolean {
  const tail = lastChar(name)
  if (tail === '') return false
  if (name.length <= 2) return !FUNCTION_TAIL.has(tail) && !ACTION_TAIL.has(tail)
  if (REJECT_TAIL.has(tail) || REJECT_TAIL_EXTRA.has(tail)) return false
  return true
}

function validName(surface: string): boolean {
  if (surface.length < 2 || surface.length > 5) return false
  if (!HAN_ONLY.test(surface)) return false
  if (isStopWordName(surface)) return false
  return tailAllowed(surface)
}

/** 在 `pos` 处匹配「姓 + 1–2 个名字字 + 可选称谓」。 */
function matchPersonalName(text: string, pos: number): Candidate | undefined {
  // 别从句中普通词的后半截起名：`道路` 的 `路`、`张家` 的 `家` 都不是新提及
  if (pos > 0) {
    const previous = text[pos - 1]
    const current = text[pos]
    if (previous !== undefined && current !== undefined && isStopWordName(previous + current)) return undefined
  }
  const options: Candidate[] = []
  const compound = COMPOUND_SURNAMES.find((s) => text.startsWith(s, pos))
  const single = compound === undefined ? text[pos] : undefined
  const surnameLen = compound === undefined ? 1 : 2
  if (compound === undefined && (single === undefined || !SINGLE_SURNAMES.has(single))) return undefined
  if (compound === undefined && single !== undefined && FUNCTION_LIKE_SURNAMES.has(single) && pos > 0) {
    const previous = text[pos - 1]
    if (previous !== undefined && HAN_ONLY.test(previous)) return undefined
  }

  for (const givenLen of [2, 1] as const) {
    const baseEnd = pos + surnameLen + givenLen
    const base = text.slice(pos, baseEnd)
    if (base.length !== surnameLen + givenLen || !validName(base)) continue
    const continuations = NAME_TAIL_CONTINUATION.get(lastChar(base))
    if (continuations !== undefined && continuations.some((word) => text.startsWith(word, baseEnd - 1))) continue
    options.push({ surface: base, namespace: 'global', hasTitle: false, compound: compound !== undefined })
    const after = text.slice(baseEnd)
    const title = TITLE_SUFFIXES.find((t) => after.startsWith(t))
    if (title !== undefined) {
      const withTitle = base + title
      if (validName(withTitle)) {
        options.push({ surface: withTitle, namespace: 'global', hasTitle: true, compound: compound !== undefined })
      }
    }
  }
  // 长整名优先：`林明远` 不会退成 `林明`；`朱铁长老` 不会退成 `朱铁`
  options.sort((a, b) => b.surface.length - a.surface.length)
  return options[0]
}

type RoleMatch =
  | { kind: 'emit'; candidate: Candidate }
  /** 角色称谓只是修饰语（`孩童陆仁`）：跳过称谓，下一轮从专名开始，别把 `童` 当姓。 */
  | { kind: 'skip'; length: number }

/** 在 `pos` 处匹配无名临时角色；若后面紧跟一个专名（`老者林远`），让位给专名。 */
function matchRoleLabel(text: string, pos: number): RoleMatch | undefined {
  const exact = ROLE_LABELS.find((label) => text.startsWith(label, pos))
  const patterned = exact ?? ROLE_PATTERNS.map((re) => re.exec(text.slice(pos))).find((m) => m !== null)?.[0]
  const surface = patterned
  if (surface === undefined) return undefined
  const following = matchPersonalName(text, pos + surface.length)
  if (following !== undefined) return { kind: 'skip', length: surface.length }
  return { kind: 'emit', candidate: { surface, namespace: 'chapter', hasTitle: false, compound: false } }
}

// ── 性别/年龄/位置线索 ──────────────────────────────────────────────────

function countOf(text: string, token: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(token, from)
    if (at < 0) return count
    count += 1
    from = at + token.length
  }
}

function genderOf(window: string): EntityGender {
  let score = 0
  for (const t of ['他', '汉子', '大汉', '少爷', '公子', '师兄', '先生', '男子', '少年', '父亲', '兄弟', '老头']) {
    score -= countOf(window, t) * (t.length === 1 ? 0.4 : 0.8)
  }
  for (const t of ['她', '少女', '姑娘', '小姐', '师姐', '夫人', '女子', '婆婆', '妇人', '母亲', '姐妹', '老妪', '婆子']) {
    score += countOf(window, t) * (t.length === 1 ? 0.4 : 0.8)
  }
  if (score > 0.2) return 'female'
  if (score < -0.2) return 'male'
  return 'unknown'
}

function ageOf(window: string): EntityAgeHint {
  const cues: readonly [RegExp, EntityAgeHint][] = [
    [/孩童|小孩|孩子|幼童/u, 'child'],
    [/少女|少年|青年|及笄/u, 'teen'],
    [/老者|老人|前辈|老夫|老婆婆|老妪|老翁|白发/u, 'elder'],
    [/中年|成年/u, 'adult'],
  ]
  let best: { at: number; age: EntityAgeHint } | undefined
  for (const [re, age] of cues) {
    const at = window.search(re)
    if (at >= 0 && (best === undefined || at < best.at)) best = { at, age }
  }
  return best?.age ?? 'unknown'
}

function roleAgeOf(label: string): EntityAgeHint {
  if (/孩童|小孩/u.test(label)) return 'child'
  if (/少女|少年/u.test(label)) return 'teen'
  if (/老/u.test(label)) return 'elder'
  return 'adult'
}

function roleGenderOf(label: string): EntityGender {
  if (/妇人|女子|少女|老妪|婆子|侍女|姑娘/u.test(label)) return 'female'
  if (/汉子|大汉|男子|少年|老者|老翁|小厮|车夫|道士|和尚|镖师/u.test(label)) return 'male'
  return 'unknown'
}

/** 段内角色位置：引号外近说话动词→主语；介词后→宾语；引号开头呼语→vocative。 */
function roleHintOf(
  text: string,
  offset: number,
  length: number,
  inQuote: boolean,
  spans: readonly { start: number; end: number }[],
): MentionRecord['roleHint'] {
  if (inQuote) {
    const span = spanAt(spans, offset)
    const innerStart = span === undefined ? -1 : span.start + 1
    const next = text[offset + length] ?? ''
    if (innerStart >= 0 && offset <= innerStart + 1 && '，,！!？?、：:'.includes(next)) return 'vocative'
    return 'none'
  }
  const before = text.slice(Math.max(0, offset - 3), offset)
  if (/[对向跟和与给]/u.test(before.slice(-1))) return 'object'
  const after = text.slice(offset + length, offset + length + 10)
  if (SPEECH_CUE_RE.test(after)) return 'subject'
  return 'none'
}

function weightOf(candidate: Candidate, window: string, inQuote: boolean): number {
  const base = candidate.namespace === 'chapter' ? 0.3 : 0.55
  const speech = SPEECH_CUE_RE.test(window) ? 0.2 : 0
  const title = candidate.hasTitle || candidate.compound ? 0.1 : 0
  const quoted = inQuote ? -0.15 : 0
  return Math.max(0, Math.min(1, base + speech + title + quoted))
}

function mentionOf(
  text: string,
  candidate: Candidate,
  offset: number,
  paragraphIndex: number,
  spans: readonly { start: number; end: number }[],
): MentionRecord {
  const inQuote = spanAt(spans, offset) !== undefined
  const window = text.slice(Math.max(0, offset - 12), Math.min(text.length, offset + candidate.surface.length + 12))
  const age = candidate.namespace === 'chapter' ? roleAgeOf(candidate.surface) : ageOf(window)
  const gender = candidate.namespace === 'chapter' ? roleGenderOf(candidate.surface) : genderOf(window)
  return {
    surface: candidate.surface,
    normalizedKey: candidate.surface,
    namespace: candidate.namespace,
    paragraphIndex,
    charOffset: offset,
    inQuote,
    roleHint: roleHintOf(text, offset, candidate.surface.length, inQuote, spans),
    genderHint: gender,
    ageHint: age,
    contextWeight: weightOf(candidate, window, inQuote),
  }
}

// ── 主入口 ──────────────────────────────────────────────────────────────

/**
 * 扫一章的段落，产出按出现序的提及。顺序是归因面的时间轴：同一段里先出现的提及先被读到。
 * 第一人称「我」只在引号外注册；引号内的「我」是对话词，不能成为本章说话人实体。
 */
export function extractMentions(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry?: ChapterCarryState,
): MentionRecord[] {
  const mentions: MentionRecord[] = []
  // 与切分器同一套跨段状态：续段开头的文字仍在上一个未闭合引号里；只有相邻章接续，
  // 跳章一律冷启动（与 `splitParagraphs` 的判据逐字一致）。
  const consecutive = carry !== undefined && carry.activeChapterIndex === chapterIndex - 1
  let inQuote = consecutive ? carry.inQuote : false
  paragraphs.forEach((text, paragraphIndex) => {
    const scan = scanQuotes(text, inQuote)
    inQuote = scan.endInQuote
    const spans = scan.spans
    let i = 0
    while (i < text.length) {
      const ch = text[i]
      if (ch === undefined) break
      if (ch === '我') {
        if (spanAt(spans, i) === undefined) {
          const window = text.slice(Math.max(0, i - 12), Math.min(text.length, i + 13))
          mentions.push({
            surface: '我',
            normalizedKey: PROTAGONIST_I_ENTITY_ID,
            namespace: 'global',
            paragraphIndex,
            charOffset: i,
            inQuote: false,
            roleHint: 'subject',
            genderHint: genderOf(window),
            ageHint: ageOf(window),
            contextWeight: 0.95,
          })
        }
        i += 1
        continue
      }
      const role = matchRoleLabel(text, i)
      if (role !== undefined) {
        if (role.kind === 'skip') {
          i += role.length
          continue
        }
        mentions.push(mentionOf(text, role.candidate, i, paragraphIndex, spans))
        i += role.candidate.surface.length
        continue
      }
      const personal = matchPersonalName(text, i)
      if (personal !== undefined) {
        mentions.push(mentionOf(text, personal, i, paragraphIndex, spans))
        i += personal.surface.length
        continue
      }
      i += 1
    }
  })
  return mentions
}