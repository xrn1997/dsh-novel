import {
  PROTAGONIST_I_ENTITY_ID,
  type ChapterCarryState,
  type EntityAgeHint,
  type EntityGender,
  type MentionNamespace,
  type MentionRecord,
} from './types.js'
import { scanQuotes } from './splitter.js'
import type { QuoteScan } from './splitter.js'

/**
 * 角色提及抽取：**零外部依赖，以 Node 原生 `Intl.Segmenter` 词边界为基础**，
 * 结合「姓氏表 + 称谓后缀 + 停用词」与「锚点优先非姓氏发现 + 章内种子回扫」。
 *
 * 最重要的一条不变量：**整名优先，退短需要证据，步进按实际词块走**。
 * - `林明远` 与 `林明哲`、`欧阳修` 与 `欧阳锋` 各自成键；
 * - 绝不从多字常用词内部起头（`前方出现` 不会切出 `方出现`），被拒候选只前进 1 个词元，
 *   绝不吞掉后面的真名（`前方叶尘走了过来` 仍能抽到 `叶尘`）；
 * - 弱姓（`冷/计/明/方/云…`）的 2 字词必须紧贴说话提示或称谓才算人名，3 字候选同样拦截
 *   虚词中字与动词尾字（`云青瑶` 不受影响，`东出事`/`马等他`/`却在计` 直接拦截）；
 * - 西幻音译、绰号、职衔（`克莱恩`/`奥黛丽`/`小舞`/`药老`/`大师兄`/`系统`）在强说话/动作
 *   主语槽位发现后记入本章种子，并回扫全章。
 *
 * 命名空间：有姓专名与锚点种子走 `global`；`黑衣人` / `掌柜` / `灰袍老者` 等无名临时角色走 `chapter`。
 */

// ── ICU 分词器 ──────────────────────────────────────────────────────────

const ZH_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const HAN_ONLY = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/u

interface SegToken {
  text: string
  start: number
  end: number
  isHan: boolean
}

function tokenize(text: string): SegToken[] {
  const tokens: SegToken[] = []
  for (const seg of ZH_SEGMENTER.segment(text)) {
    tokens.push({
      text: seg.segment,
      start: seg.index,
      end: seg.index + seg.segment.length,
      isHan: HAN_ONLY.test(seg.segment),
    })
  }
  return tokens
}

// ── 姓氏与称谓词表 ──────────────────────────────────────────────────────

/** 复姓：先按两字姓匹配，再取 1–2 个名字字（`欧阳修` / `欧阳锋` 都是 3 字整名）。 */
const COMPOUND_SURNAMES = [
  '欧阳', '上官', '司马', '慕容', '诸葛', '公孙', '皇甫', '端木', '夏侯', '独孤',
  '长孙', '南宫', '令狐', '轩辕', '宇文', '东方', '西门', '尉迟', '呼延', '澹台',
  '公冶', '宗政', '濮阳', '淳于', '单于', '太叔', '申屠', '公羊', '闻人', '赫连',
] as const

const COMPOUND_SURNAME_SET = new Set<string>(COMPOUND_SURNAMES)

/**
 * 常见单姓（覆盖前 150 常见中文姓氏，外加网文里高频的冷姓）。
 * 刻意不收 `老` / `少`：它们只该走称谓角色（`老者` / `少女`）或昵称种子（`老张`），
 * 收进来会把「老者林远」抽成两个实体并让归因抢主语。
 */
const SINGLE_SURNAMES = new Set(
  '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓黑路',
)

/** 称谓/职务后缀：跟在姓名后一起算表面串（`朱铁长老` 不截成 `朱铁`）。不收泛称 `少年/少女/老者`。 */
const TITLE_SUFFIXES = [...new Set([
  '掌门', '长老', '副堂主', '堂主', '峰主', '宗主', '殿主', '魔主', '圣主', '道主', '副堡主', '堡主',
  '师兄', '师姐', '师弟', '师妹', '仙子', '公子', '小姐', '少爷', '杂役',
  '老爷', '夫人', '医生', '警官', '队长', '部长', '主任', '教授', '老师', '老板', '掌柜',
  '前辈', '大叔', '大人', '将军', '陛下', '殿下', '阁下',
  '先生', '太太', '姑娘', '师父', '师傅', '师叔', '师伯', '道友',
])].sort((a, b) => b.length - a.length)

/** 无名临时角色的精确词表（走 `chapter` 命名空间）。 */
const ROLE_LABELS = [
  '灰袍老者', '黑衣老者', '白衣老者', '中年男子', '青年男子', '黑衣男子', '独眼壮汉', '独眼大汉', '野人壮汉',
  '黑衣人', '白衣人', '青衣人', '灰衣人', '紫衣人', '红衣人',
  '黑袍人', '白袍人', '青袍人', '蒙面人', '神秘人', '面具人', '斗篷人',
  '店小二', '测验员', '测验人', '掌柜', '老板', '伙计', '小二', '路人', '老妪', '老者', '老翁', '婆子',
  '少女', '少年', '孩童', '小孩', '汉子', '大汉', '壮汉', '妇人', '男子', '女子', '侍卫',
  '护卫', '侍女', '小厮', '车夫', '船夫', '樵夫', '渔夫', '乞丐', '和尚', '道士',
  '尼姑', '管家', '村长', '里正', '衙役', '捕快', '镖师', '账房', '杂役', '前辈',
].sort((a, b) => b.length - a.length)

/** 角色词按**首字**分桶（表已按长度降序，桶内顺序即原序）：逐词元扫 64 条 `startsWith` 是热路径上
 *  最贵的常量（实测占 `matchRoleLabelTokens` 的主体）。首字不同的词不可能命中，分桶不改变结果。 */
const ROLE_LABELS_BY_FIRST: ReadonlyMap<string, readonly string[]> = (() => {
  const buckets = new Map<string, string[]>()
  for (const label of ROLE_LABELS) {
    const first = label[0]
    if (first === undefined) continue
    const bucket = buckets.get(first)
    if (bucket === undefined) buckets.set(first, [label])
    else bucket.push(label)
  }
  return buckets
})()

/** 颜色/材质 + 人/客/者 的临时角色模式（`灰袍老者` 一类，配合词边界检查）。 */
const ROLE_PATTERNS: readonly RegExp[] = [
  /^(?:黑|白|青|灰|紫|红|黄|蓝)(?:衣|袍|衫|巾|纱)(?:人|客|者|汉|妇|女|男|翁|妪)/u,
  /^(?:黑|白|青|灰|紫|红|黄|蓝)(?:衣|袍|衫)(?:老者|老人|汉子|大汉|妇人|女子|少女|少年)/u,
  /^(?:蒙面|神秘|面具|斗篷|蓑衣)(?:人|客|者)/u,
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
  '平静', '平常', '平淡', '平时', '冷静', '计划', '明白', '强迫', '冲动', '惊动', '出现', '压低',
  '莫要', '莫非', '莫名', '闻言', '阴险', '阴森', '冷哼', '满脸', '满满', '连连', '郑重', '严肃',
  '越发', '凌厉', '双手', '双眼', '双目', '双头', '白发', '白眼', '仰头', '仰天', '常态', '诸多',
  '万族', '成圣', '元灵', '金光', '金符', '钟声', '麻绳', '舒服', '强大', '后面', '诸位', '诸君',
  '各位', '成败', '柔声', '恭声', '漠然', '认真', '自嘲', '苦涩', '沉吟', '颔首', '尖叫', '抢先',
  '微笑', '嗤笑', '狂笑', '传音', '分析', '见状', '见此', '听罢', '经过', '成绩', '成长', '白皙',
  '安静', '高级', '曾经', '成功', '成为', '广场', '石碑', '房间', '蓝色', '简单', '满意', '后怕',
  '庞大', '章节', '包括', '水缸', '水盆', '文字', '全场', '利刺', '干到', '干活',
])

/** 2 字常见词作姓后名字部分（`别 | 冲动` / `方 | 出现`）的拦阻表；紧跟说话提示时放行（如 `林向前淡淡道`）。 */
const NON_GIVEN_2CHAR = new Set([
  '向前', '冲动', '惊动', '出现', '压低', '抬头', '摇头', '点头', '转身', '起身', '低声', '沉声', '冷声',
  '淡淡', '微微', '轻轻', '缓缓', '连忙', '赶紧', '顿时', '忽然', '突然', '已经', '正在', '心中', '脸色',
  '眉头', '目光', '声音', '神情', '皱眉', '苦笑', '冷笑', '沉默', '平静', '冷静', '明白', '计划', '强迫',
  '自己', '他们', '我们', '你们', '什么', '怎么', '知道', '看见', '听见', '看着', '望着', '看向', '望向',
  '走来', '走出', '走进', '走过', '过来', '过去', '起来', '下来', '出来', '进去', '回去', '回来', '没有',
  '不是', '不会', '不能', '不敢', '不想', '不要', '不得', '不知', '还是', '就是', '便是', '却是', '也是',
  '都是', '只是', '但是', '然而', '于是', '因此', '所以', '如果', '虽然', '而且', '并且', '或者', '不过',
  '其实', '果然', '居然', '竟然', '似乎', '仿佛', '好像', '应该', '可能', '必须', '一定', '立刻', '马上',
  '终于', '依然', '仍然', '仍旧', '前后', '前方', '后方', '旁边', '这里', '那里', '哪里', '时候', '地方',
  '事情', '东西', '声音', '脚步', '一阵', '一道', '一声', '一个', '一些', '全部', '所有', '有些', '有人',
  '无人', '大家', '众人', '对方', '彼此', '双方', '高兴', '石阶', '山道', '山门', '青石', '黑影', '人影',
  '包袱', '蒙蒙', '道路', '石头', '提示', '传出', '传来', '响起', '眼镜', '手机', '电脑', '钥匙', '数据',
  '闻言', '阴险', '阴森', '冷哼', '满脸', '满满', '连连', '郑重', '严肃', '越发', '凌厉', '双手', '双眼',
  '双目', '双头', '白发', '白眼', '仰头', '仰天', '干到', '干活', '常态', '诸多', '万族', '万灵', '蓝星',
  '成圣', '元灵', '金光', '金符', '钟声', '麻绳', '舒服', '强大', '后面', '诸位', '诸君', '各位', '成败',
  '滑腻', '咸菜', '宗门', '山坡', '古旧', '虚灵', '关键', '时刻', '全力', '柔声', '恭声', '漠然', '认真',
  '自嘲', '苦涩', '沉吟', '颔首', '尖叫', '抢先', '微笑', '嗤笑', '狂笑', '传音', '分析', '见状', '见此',
  '听罢', '经过', '莫名', '成绩', '成长', '白皙', '安静', '高级', '曾经', '成功', '成为', '广场', '石碑',
  '房间', '蓝色', '简单', '满意', '后怕', '庞大', '章节', '包括', '水缸', '水盆', '文字', '全场', '利刺',
  '必经', '车熟', '倾城',
])

/** 锚点种子不可取用的普通词 / 称代 / 处所 / 器物名。 */
const NON_SEED_WORDS = new Set([
  '小心', '小声', '小姐', '小子', '小伙', '小人', '小鬼', '小孩', '小偷', '老人', '老者', '老头', '老汉',
  '老太', '老妇', '老翁', '老妪', '老实', '老大', '老二', '老三', '老四', '老师', '老板', '老爷', '老总',
  '老天', '大家', '众人', '有人', '无人', '别人', '他人', '自己', '对方', '彼此', '双方', '你们', '我们',
  '他们', '她们', '它们', '此时', '这时', '那时', '这里', '那里', '哪里', '现在', '刚才', '立刻', '马上',
  '突然', '忽然', '顿时', '随后', '接着', '然后', '于是', '因此', '然而', '但是', '只是', '不过', '其实',
  '果然', '居然', '竟然', '似乎', '仿佛', '好像', '前方', '后方', '远处', '近处', '四周', '周围', '门外',
  '殿内', '室内', '屋内', '房内', '山门', '石阶', '山道', '大殿', '大厅', '高台', '声音', '语气', '话音',
  '神色', '脸色', '目光', '眼神', '眉头', '心中', '心里', '心头', '身影', '黑影', '人影', '警笛声', '马蹄声',
  '脚步声', '风声', '教堂', '马车', '街道', '城外', '城东', '人群', '空气', '全场', '石碑', '高台之上',
  '黑夜', '灰雾', '青云宗', '聚灵阵', '白骨崖', '东荒域', '筑基期', '金丹期',
])

/** 句首非主语虚词/副词/否定词起头：阻止把「在门外」「别冲动」抓进种子。 */
const NON_SEED_HEAD_CHARS = new Set(
  '在从向对把被将让给为以因由和与跟及但却只就才都也还又再已正忽突顿随紧别快慢请没不无非某各每这那哪谁何几',
)

/** 反应/人体/动作后缀：3 字候选若以这些字收尾，多半是把下一个动词吞进了名字。 */
const REJECT_TAIL = new Set(
  '说道问答喊叫答喝吼哼嗤哂笑怒冷沉轻低缓微淡苦笑叹摇点皱转抬走跑站坐看听想知觉望盯瞥瞧瞪咬牙闹骂斥嚷念叨讲谈叙询回拄抚握提拔挥拂甩抱背扶拦挡劈斩刺踢踹蹲跪靠躺趴滚爬跃纵掠奔驰冲退进出入过越穿绕停住立卧醒睡睁闭扫环咬辨'
  + '对把被将让使令给向从往到于在为以因所得地着了的是有无不没未别再又也都只很太更最已曾会能可应该要想愿敢肯须必需'
  + '躲藏逃追赶打杀砍射扔抛接拿取放收开关推拉拽扯撕折断破碎燃踩踏跳跃飞落升降飘流涌滚等找搜寻搜查救帮护守攻防搂牵拖举丢捡拾捏掐拧扭切割扎插抽拍敲击砸撞啃吞吃嚼咽吸呼吹唱念读写刻雕烧烤煮蒸炒洗刷擦抹扫晾晒锁解系绑捆包裹穿脱戴摘挂贴剪缝补拆毁埋挖填堵塞通露隐消散聚合分裂变暗悄默猛骤顿忽蓦径依仍刚便就却竟居果显似仿犹宛若',
)
const ACTION_TAIL = new Set(
  '抬躲藏逃追赶打杀砍射扔抛接拿取放收开关推拉拽扯撕折断破碎燃踩踏跳跃飞落升降飘流涌滚等找搜寻搜查救帮护守攻防搂牵拖举丢捡拾捏掐拧扭切割扎插抽拍敲击砸撞啃吞吃嚼咽吸呼吹唱念读写刻雕烧烤煮蒸炒洗刷擦抹扫晾晒锁解系绑捆包裹穿脱戴摘挂贴剪缝补拆毁埋挖填堵塞通露隐消散',
)
const REJECT_TAIL_EXTRA = new Set('一三十个只些么呢吧啊呀哦嗯吗之其此那这哪谁何若如似像为以因所得地过起下上下中内外后左右同并而且则若众们与和跟同头脸眼手脚身口心眉声气色光影背腰腿臂指掌拳胸腹肩颈耳鼻嘴唇牙舌骨血肉皮事惊域宗派殿阁谷崖镇村县州省巷街塔')
const FUNCTION_TAIL = new Set('的了着是在和与把被不没很就都又才已便却还也个只些么呢吧啊呀哦嗯吗之其此那这哪谁何若如似像为以因所得地过起下上下中内外前后左右同并而且则若人众们')

/** 人称代词字不可进入人名名字部分。 */
const PRONOUN_CHARS = new Set('他她它你我您咱')

/** 单姓 3 字名的第 2 字不能是强语法虚字/代词（保留 `无`/`之`/`子` 等文学用字）。 */
const HARD_PARTICLE_MID = new Set('的了着是在把被不没很就都又才已便却还也他她它你我您咱')

/**
 * 虚词姓：`向/从/和/于/…` 在中文本里绝大多数时候是介词或连词。紧邻汉字时不当姓，
 * 否则「他看向苏晴」「他和云青瑶」会抽出 `向苏晴` / `和云青` 这类幽灵实体。
 * 句首或标点后仍允许（`，向问天说道`）。
 */
const FUNCTION_LIKE_SURNAMES = new Set('向从和于与同对为给在往朝跟由自边平步')

/**
 * 低可信姓：这些字在正文里绝大多数时候是普通词的一部分（`冷静`、`计划`、`明白`、`云山`）。
 * 两字候选命中弱姓时，必须有说话提示、动作冒号或称谓后缀才算人名；三字以上另拦虚词中字与动词尾字。
 */
const WEAK_SURNAMES = new Set(
  '计冷明方别却终强蒙平和于向从同对为给在往朝跟由自边步高马石山云白黑东路包关相查后红游权曾毋沙也养须丰巢莫扶'
  + '干都能越时常成诸万连凌郑严经米仰空金钟蓝双满闻阴车国利全单富滑盛水支宗咸钱段',
)

/** 弱姓候选或单章无说话证据时的「人类施事/交互」语境检查。 */
const HUMAN_CONTEXT_AFTER_RE = /^(?:[，,、]?(?:[他她你]|说|问|答|笑|喝|喊|叫|叹|冷|低|沉|轻|微|缓|淡|苦|皱|点|摇|转|起|停|站|坐|走|跑|看|望|盯|瞥|听|想|觉|知|明|心|眉|目|眼|脸|神|声|嘴|手|身|头|脚|收|放|拿|取|举|拍|拉|推|扶|握|抱|按|挥|拔|冲|退|躲|跃|飞|来|去|出|进|回|递|接|牵|立|对|向|和|与|跟|的|了|着|便|就|却|也|还|已|没|不|正|一|并|是|在))/u
const HUMAN_CONTEXT_BEFORE_RE = /(?:看向|望向|望着|看着|对着|面对着|面对|拍了拍|拉住|名为|叫作|老者|少女|少年|孩童|这位|那位|一旁的|身后的|[对向和与跟])$/u
const PRONOUN_PREFIX_TOKENS = new Set(['他', '她', '它', '我', '你', '他们', '她们', '我们', '你们'])

/**
 * 名字可能尾字：`前` 既可以是名字的末字（`林向前`），也可以是方位词的开头（`向前走`）。
 * 仅当它起头就是常见方位词时，才回退到短名。
 */
const NAME_TAIL_CONTINUATION = new Map<string, readonly string[]>([
  ['前', ['向前', '前进', '前面', '前方', '上前', '面前', '眼前', '前边', '前后', '前头', '前往', '前路']],
])

/** 强说话/心声提示（只用于上下文权重与主语位置，不在这里做归因）。 */
const SPEECH_CUE_RE = /说道|笑道|沉声道|低声道|冷声道|淡淡道|冷冷道|轻声道|怒喝道|厉声道|问道|答道|喊道|叫道|喝道|回道|回应道|开口道|解释道|提示道|皱眉道|惊呼道|叹息道|冷笑道|哂笑道|笑骂道|嘀咕道|嘟囔道|喃喃道|反问道|追问道|打断道|附和道|柔声道|恭声道|急声道|缓声道|唤道|微笑道|冷哼道|苦笑道|分析道|传音道|回答道|回应|开口|解释|反问|追问|打断|嘀咕|嘟囔|喃喃|附和|哂笑|冷笑|轻声说|笑骂|惊呼|叹息|心想|暗道|暗忖|思忖|自言自语|(?:说|问|喊|叫|答|喝)(?=[：:。，！？\s]|$)|(?<![知难不味报])道(?=[：:。，！？\s]|$)/u

/** 紧贴的名字证据：说话提示必须紧跟在名字之后，不允许隔着副词助词 `地 / 着`（`阴险地笑道` 绝不放行）。 */
const TIGHT_SPEECH_RE = /^(?:说道|问道|答道|喊道|叫道|喝道|笑道|沉声道|低声道|冷声道|淡淡道|冷冷道|轻声道|怒喝道|厉声道|回应道|开口道|解释道|提示道|皱眉道|惊呼道|叹息道|冷笑道|哂笑道|笑骂道|嘀咕道|嘟囔道|喃喃道|反问道|追问道|打断道|附和道|柔声道|恭声道|急声道|缓声道|唤道|微笑道|冷哼道|苦笑道|分析道|传音道|回答道|开口|解释|反问|追问|打断|嘀咕|嘟囔|喃喃|冷笑|哂笑|惊呼|叹息|说完|说着|说|问|喊|叫|答|喝|道)(?=[：:。，！？\s]|$)/u

/** 非说话动词但紧跟动作描述+冒号开引号（`伊劲哉摇了摇头：“…”` / `碧瑶轻轻一笑：“…”`）。 */
const ACTION_COLON_RE = /^[^，,；;。！？!?：:\n]{1,8}[：:]\s*[“「『"]/u

/** 硬反应句：避免把 pure reaction 误当成说话动作冒号。 */
const HARD_REACTION_START_RE = /^(?:一愣|一怔|一惊|一震|脸色|皱起眉头|皱眉|僵住|沉默|苦笑|叹了口气|吓了一跳|心中)/u

/** 锚点发现用的自然人类反应/动作动词（必须紧贴在人名之后，同句须伴随说话词或冒号开引号）。 */
const ANCHOR_REACTION_START_RE = /^(?:叹了口气|皱起眉头|皱眉|微微颔首|微微一笑|轻轻一笑|摇了摇头|点了点头|冷笑|苦笑|一愣|一怔|一惊|沉声|低声|冷声|惊呼|转身|起身|开口|推门|扶了扶|抬头|垂眸|眯起|挑眉|提示)/u

/** 祈使/感叹词头：绝不能在引号开头被标成呼语（`“别冲动！”`）。 */
const IMPERATIVE_VOCATIVE_RE = /^(?:别|快|慢|小心|住手|等等|停|救命|什么|怎么|为何|为什么|难道|不要|不行|不好|不错|没事|算了|好了|够了|下一个|哎|唉|嘿嘿|啧啧|耶|诸位|各位|小子)/u

const NICKNAME_SEED_RE = /^(?:小|老|阿)[\u4e00-\u9fff]{1,2}$/u
const COLLECTIVE_WO_RE = /^(?:我们|我国|我方|我军|我朝|我家|我宗|我派|我族|我辈|我等|我俩)/u
const RANK_SEED_RE = /^(?:(?:大|二|三|四|五|六|七|八|九|十|小|老)(?:师兄|师姐|师弟|师妹|师叔|师伯|师父|师傅|师尊|师娘|长老|堂主|宗主|教主|门主|盟主|阁主|城主|宫主|殿主|谷主|峰主|院长|校长|班长|队长|局长|部长|会长|帮主|皇子|公主|王爷|世子|太子|将军|统领)|系统|陛下|太后|皇后|贵妃)$/u
const SUFFIX_TITLE_SEED_RE = /^[\u4e00-\u9fff]{1,2}(?:老|哥|姐|叔|伯|爷|总|导|师|尊|皇|主)$/u
const IDIOM_ABAB_RE = /^一[\u4e00-\u9fff]一[\u4e00-\u9fff]$/u

// ── 归一化与停用词 ──────────────────────────────────────────────────────

/** 归一化结果的进程内 memo：同一章里同一个词元会被两遍扫描反复归一（`isStopWordName` 也走它）。
 *  纯函数、键是原文，故命中即同值；上限后整批清空（不做 LRU——这里没有「哪条更值钱」的信息）。 */
const NORMALIZE_CACHE_MAX = 4096
const normalizeCache = new Map<string, string>()

/**
 * 归一化实体名：去前后空白、包裹引号/括弧/标点与尾随括注，**不截断任何名字字**。
 * `“苏晴，”` → `苏晴`；`（林明远）` → `林明远`；`欧阳修。` → `欧阳修`。
 */
export function normalizeEntityName(raw: string): string {
  const cached = normalizeCache.get(raw)
  if (cached !== undefined) return cached
  let text = raw.trim()
  for (let round = 0; round < 4; round += 1) {
    const before = text
    text = text
      .replace(/^[（(【\u005B〔「『《〈“”"'‘’]+/u, '')
      .replace(/[）)】\]〕」』》〉“”"'‘’]+$/u, '')
      .replace(/[（(][^（）()]*[）)]$/u, '')
      .replace(/^[（(][^（）()]*[）)]/u, '')
    if (text === before) break
  }
  text = text.replace(/(?<=[\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/gu, '')
  const out = text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '').trim()
  if (normalizeCache.size >= NORMALIZE_CACHE_MAX) normalizeCache.clear()
  normalizeCache.set(raw, out)
  return out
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
  if (name.length === 2 && name.endsWith('家')) return true
  return /(一愣|一怔|一惊|一震|脸色|眉头|目光|眼神|声音|语气|心中|心里|心头|众人|此时|这时|那时|忽然|突然|顿时|片刻|随后|紧接着|什么|怎么|为什么|不知|难道|只见|听见|听到|看着|看到|看见|两人|二人|几人|那人|此人|大家)/u.test(name)
}

/** 去尾部的称谓后缀（`王林师兄` → `王林`）；不是称谓、或去完不足 2 字，就原样返回。 */
export function stripTitleSuffix(name: string): string {
  const title = TITLE_SUFFIXES.find((suffix) => name.endsWith(suffix) && name.length > suffix.length + 1)
  return title === undefined ? name : name.slice(0, -title.length)
}

// ── 引号辅助 ────────────────────────────────────────────────────────────

function spanAt(spans: readonly { start: number; end: number }[], offset: number): { start: number; end: number } | undefined {
  return spans.find((s) => offset >= s.start && offset < s.end)
}

// ── 候选匹配（基于词元边界）────────────────────────────────────────────

interface Candidate {
  surface: string
  namespace: MentionNamespace
  hasTitle: boolean
  compound: boolean
  weakSurname: boolean
  tokenCount: number
}

function lastChar(s: string): string {
  return s.slice(-1)
}

/** 2 字名拦功能字/动作/代词尾；3–4 字名拦截动词/人体/虚字尾——`唐三`/`张三` 放行。 */
function tailAllowed(name: string): boolean {
  const tail = lastChar(name)
  if (tail === '') return false
  if (PRONOUN_CHARS.has(tail)) return false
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

function hasBannedPronounOrMid(base: string, surnameLen: number, compound: boolean): boolean {
  const given = base.slice(surnameLen)
  for (const ch of given) {
    if (PRONOUN_CHARS.has(ch)) return true
  }
  if (!compound && base.length >= 3) {
    const mid = base[1]
    if (mid !== undefined && HARD_PARTICLE_MID.has(mid)) return true
  }
  return false
}

function hasHumanContext(text: string, startOffset: number, surfaceLen: number): boolean {
  const after = text.slice(startOffset + surfaceLen, startOffset + surfaceLen + 8)
  if (HUMAN_CONTEXT_AFTER_RE.test(after)) return true
  const before = text.slice(Math.max(0, startOffset - 6), startOffset)
  return HUMAN_CONTEXT_BEFORE_RE.test(before)
}

function hasTightSpeechCue(text: string, offset: number, length: number): boolean {
  return TIGHT_SPEECH_RE.test(text.slice(offset + length))
}

function hasActionColonAfter(text: string, endOffset: number): boolean {
  const rest = text.slice(endOffset)
  if (HARD_REACTION_START_RE.test(rest)) return false
  return ACTION_COLON_RE.test(rest)
}

function hasContinuationConflict(base: string, text: string, endOffset: number): boolean {
  const continuations = NAME_TAIL_CONTINUATION.get(lastChar(base))
  if (continuations === undefined) return false
  return continuations.some((word) => text.startsWith(word, endOffset - 1))
}

/** 匹配词元对齐的称谓后缀（兼容单 token `长老` 与切开的 `师 | 兄`）。 */
function matchTitleAfter(
  text: string,
  tokens: readonly SegToken[],
  nextTokenIndex: number,
): { title: string; endTokenIndex: number } | undefined {
  const startTok = tokens[nextTokenIndex]
  if (startTok === undefined || !startTok.isHan) return undefined
  for (const title of TITLE_SUFFIXES) {
    if (!text.startsWith(title, startTok.start)) continue
    const targetEnd = startTok.start + title.length
    let endIdx = nextTokenIndex
    while (endIdx < tokens.length) {
      const tok = tokens[endIdx]
      if (tok === undefined || !tok.isHan || tok.end > targetEnd) break
      if (tok.end === targetEnd) {
        return { title, endTokenIndex: endIdx + 1 }
      }
      endIdx += 1
    }
  }
  return undefined
}

function matchTokenSpanEnd(
  tokens: readonly SegToken[],
  startTokenIndex: number,
  targetEnd: number,
): number | undefined {
  let idx = startTokenIndex
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok === undefined || !tok.isHan || tok.end > targetEnd) return undefined
    if (tok.end === targetEnd) return idx + 1
    idx += 1
  }
  return undefined
}

function pushWithOptionalTitle(
  options: Candidate[],
  text: string,
  tokens: readonly SegToken[],
  base: string,
  baseTokenCount: number,
  endTokenIndex: number,
  flags: { compound: boolean; weakSurname: boolean },
): void {
  if (!validName(base)) return
  options.push({
    surface: base,
    namespace: 'global',
    hasTitle: false,
    compound: flags.compound,
    weakSurname: flags.weakSurname,
    tokenCount: baseTokenCount,
  })
  const title = matchTitleAfter(text, tokens, endTokenIndex)
  if (title !== undefined) {
    const withTitle = base + title.title
    if (validName(withTitle)) {
      options.push({
        surface: withTitle,
        namespace: 'global',
        hasTitle: true,
        compound: flags.compound,
        weakSurname: flags.weakSurname,
        tokenCount: baseTokenCount + (title.endTokenIndex - endTokenIndex),
      })
    }
  }
}

/** 按词边界匹配「姓 + 1–2 个名字字 + 可选称谓」，返回按长度降序的候选列表。 */
function matchPersonalNameTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
): readonly Candidate[] {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return []

  const pos = tok.start
  if (pos > 0) {
    const previous = text[pos - 1]
    const current = text[pos]
    if (previous !== undefined && current !== undefined && isStopWordName(previous + current)) return []
  }

  const options: Candidate[] = []

  // 复姓（单 2 字词元如 `欧阳`，或两枚单字词元拼出复姓如 `澹 | 台`）
  let compound: string | undefined
  let surnameTokens = 0
  if (tok.text.length === 2 && COMPOUND_SURNAME_SET.has(tok.text)) {
    compound = tok.text
    surnameTokens = 1
  } else if (tok.text.length === 1) {
    const next = tokens[tokenIndex + 1]
    if (next !== undefined && next.isHan && next.text.length === 1) {
      const joined = tok.text + next.text
      if (COMPOUND_SURNAME_SET.has(joined)) {
        compound = joined
        surnameTokens = 2
      }
    }
  }

  if (compound !== undefined) {
    const afterIdx = tokenIndex + surnameTokens
    const t1 = tokens[afterIdx]
    const t2 = tokens[afterIdx + 1]
    if (t1 !== undefined && t1.isHan) {
      if (t1.text.length === 1) {
        if (t2 !== undefined && t2.isHan && t2.text.length === 1) {
          const base3 = compound + t1.text + t2.text
          if (!hasBannedPronounOrMid(base3, 2, true) && !hasContinuationConflict(base3, text, t2.end)) {
            pushWithOptionalTitle(options, text, tokens, base3, surnameTokens + 2, afterIdx + 2, {
              compound: true, weakSurname: false,
            })
          }
        }
        const base2 = compound + t1.text
        if (!hasBannedPronounOrMid(base2, 2, true) && !hasContinuationConflict(base2, text, t1.end)) {
          pushWithOptionalTitle(options, text, tokens, base2, surnameTokens + 1, afterIdx + 1, {
            compound: true, weakSurname: false,
          })
        }
      } else if (
        t1.text.length === 2
        && !STOP_WORDS.has(t1.text)
        && !COMMON_NON_NAMES.has(t1.text)
        && !NON_GIVEN_2CHAR.has(t1.text)
      ) {
        const base = compound + t1.text
        if (!hasBannedPronounOrMid(base, 2, true) && !hasContinuationConflict(base, text, t1.end)) {
          pushWithOptionalTitle(options, text, tokens, base, surnameTokens + 1, afterIdx + 1, {
            compound: true, weakSurname: false,
          })
        }
      }
    }
    options.sort((a, b) => b.surface.length - a.surface.length)
    return options
  }

  // 整个 2 字常用词被 ICU 切成单 token（如 `高远`、`计划`、`冷静`、`前方`）
  // 绝不从内部切分或向后吞 1 字；仅在紧跟说话提示、动作冒号或称谓时放行（且非副词/修饰语黑名单）。
  if (tok.text.length === 2) {
    const firstChar = tok.text[0]
    if (firstChar === undefined || !SINGLE_SURNAMES.has(firstChar)) return []
    if (FUNCTION_LIKE_SURNAMES.has(firstChar) && pos > 0) {
      const previous = text[pos - 1]
      if (previous !== undefined && HAN_ONLY.test(previous)) return []
    }
    const prevTok = tokenIndex > 0 ? tokens[tokenIndex - 1] : undefined
    if (prevTok !== undefined && PRONOUN_PREFIX_TOKENS.has(prevTok.text)) return []
    const nextChar = text[tok.end]
    if (nextChar === '地' || nextChar === '的' || nextChar === '着') return []
    if (isStopWordName(tok.text) || NON_GIVEN_2CHAR.has(tok.text)) return []
    if (hasBannedPronounOrMid(tok.text, 1, false)) return []
    const weakSurname = WEAK_SURNAMES.has(firstChar)
    const tightSpeech = hasTightSpeechCue(text, tok.start, tok.text.length)
    const actionColon = hasActionColonAfter(text, tok.end)
    const title = matchTitleAfter(text, tokens, tokenIndex + 1)
    // 句中位置的弱姓 2 字名：紧贴说话提示或动作冒号就是证据，不该被「非句首」一刀切掉
    if (weakSurname && !isClauseStart(text, tok.start) && !tightSpeech && !actionColon && title === undefined) return []
    if (title !== undefined && validName(tok.text + title.title)) {
      options.push({
        surface: tok.text + title.title,
        namespace: 'global',
        hasTitle: true,
        compound: false,
        weakSurname,
        tokenCount: title.endTokenIndex - tokenIndex,
      })
    }
    if ((tightSpeech || actionColon || title !== undefined) && validName(tok.text)) {
      options.push({
        surface: tok.text,
        namespace: 'global',
        hasTitle: false,
        compound: false,
        weakSurname,
        tokenCount: 1,
      })
    }
    options.sort((a, b) => b.surface.length - a.surface.length)
    return options
  }

  // 单字姓词元
  if (tok.text.length !== 1 || !SINGLE_SURNAMES.has(tok.text)) return []
  if (FUNCTION_LIKE_SURNAMES.has(tok.text) && pos > 0) {
    const previous = text[pos - 1]
    if (previous !== undefined && HAN_ONLY.test(previous)) return []
  }
  const weakSurname = WEAK_SURNAMES.has(tok.text)

  // 姓 + 称谓（`林先生` / `周教授`）
  const directTitle = matchTitleAfter(text, tokens, tokenIndex + 1)
  if (directTitle !== undefined) {
    const withTitle = tok.text + directTitle.title
    if (validName(withTitle)) {
      options.push({
        surface: withTitle,
        namespace: 'global',
        hasTitle: true,
        compound: false,
        weakSurname,
        tokenCount: directTitle.endTokenIndex - tokenIndex,
      })
    }
  }

  // 姓 + 名字词元
  const t1 = tokens[tokenIndex + 1]
  if (t1 !== undefined && t1.isHan) {
    if (t1.text.length === 1) {
      const t2 = tokens[tokenIndex + 2]
      if (t2 !== undefined && t2.isHan && t2.text.length === 1) {
        const base3 = tok.text + t1.text + t2.text
        const t3 = tokens[tokenIndex + 3]
        const tailSplitWord = t3 !== undefined && t3.isHan && t3.text.length === 1 ? t2.text + t3.text : undefined
        const splitModifier = tailSplitWord !== undefined
          && (STOP_WORDS.has(tailSplitWord) || NON_GIVEN_2CHAR.has(tailSplitWord) || COMMON_NON_NAMES.has(tailSplitWord))
        const midAllowed = !weakSurname
          || (!REJECT_TAIL.has(t1.text) && !REJECT_TAIL_EXTRA.has(t1.text)
            && !HARD_PARTICLE_MID.has(t1.text) && !PRONOUN_CHARS.has(t1.text))
        const title3 = matchTitleAfter(text, tokens, tokenIndex + 3)
        const weakContextOk = !weakSurname
          || title3 !== undefined
          || hasTightSpeechCue(text, tok.start, base3.length)
          || hasActionColonAfter(text, t2.end)
          || hasHumanContext(text, tok.start, base3.length)
        if (!splitModifier && midAllowed && weakContextOk && !hasBannedPronounOrMid(base3, 1, false) && !hasContinuationConflict(base3, text, t2.end)) {
          pushWithOptionalTitle(options, text, tokens, base3, 3, tokenIndex + 3, {
            compound: false, weakSurname,
          })
        }
      }
      const base2 = tok.text + t1.text
      if (!hasBannedPronounOrMid(base2, 1, false) && !hasContinuationConflict(base2, text, t1.end)) {
        const allowWeak2 = !weakSurname || hasTightSpeechCue(text, tok.start, base2.length)
        if (allowWeak2) {
          pushWithOptionalTitle(options, text, tokens, base2, 2, tokenIndex + 2, {
            compound: false, weakSurname,
          })
        } else {
          // 弱姓 2 字本身不能直接当人名，但如果后面紧跟称谓（`云师兄` 已在上面的「姓 + 称谓」处理；`云青师兄` 无此形），仍保留带称谓候选
          const titleAfter2 = matchTitleAfter(text, tokens, tokenIndex + 2)
          if (titleAfter2 !== undefined) {
            const withTitle = base2 + titleAfter2.title
            if (validName(withTitle)) {
              options.push({
                surface: withTitle,
                namespace: 'global',
                hasTitle: true,
                compound: false,
                weakSurname,
                tokenCount: titleAfter2.endTokenIndex - tokenIndex,
              })
            }
          }
        }
      }
    } else if (t1.text.length === 2) {
      // 单姓 + 2 字词元（如 `林 | 明哲` / `林 | 向前` / `别 | 冲动`）
      const base3 = tok.text + t1.text
      const tightSpeech = hasTightSpeechCue(text, tok.start, base3.length)
      const titleAfter = matchTitleAfter(text, tokens, tokenIndex + 2)
      const dictBlocked = STOP_WORDS.has(t1.text) || COMMON_NON_NAMES.has(t1.text) || NON_GIVEN_2CHAR.has(t1.text)
      const weakBlocked = weakSurname && !tightSpeech && titleAfter === undefined
      const contBlocked = !tightSpeech && hasContinuationConflict(base3, text, t1.end)
      if (!weakBlocked && (!dictBlocked || tightSpeech) && !contBlocked && !hasBannedPronounOrMid(base3, 1, false)) {
        pushWithOptionalTitle(options, text, tokens, base3, 2, tokenIndex + 2, {
          compound: false, weakSurname,
        })
      }
    }
  }

  options.sort((a, b) => b.surface.length - a.surface.length)
  return options
}

type RoleMatch =
  | { kind: 'emit'; candidate: Candidate }
  | { kind: 'skip'; tokenCount: number }

/** 在词元位置匹配无名临时角色；若后紧跟专名或种子（`老者林远`），让位给专名。 */
function matchRoleLabelTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: ReadonlySet<string>,
): RoleMatch | undefined {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return undefined
  const slice = text.slice(tok.start)
  const first = slice[0]
  const exact = first === undefined
    ? undefined
    : ROLE_LABELS_BY_FIRST.get(first)?.find((label) => slice.startsWith(label))
  const patterned = exact ?? ROLE_PATTERNS.map((re) => re.exec(slice)).find((m) => m !== null)?.[0]
  if (patterned === undefined) return undefined
  const endTokenIdx = matchTokenSpanEnd(tokens, tokenIndex, tok.start + patterned.length)
  if (endTokenIdx === undefined) return undefined
  const tokenCount = endTokenIdx - tokenIndex

  if (matchSeedTokens(text, tokens, endTokenIdx, seeds) !== undefined) {
    return { kind: 'skip', tokenCount }
  }
  const following = matchPersonalNameTokens(text, tokens, endTokenIdx)
  if (following.length > 0) return { kind: 'skip', tokenCount }
  return {
    kind: 'emit',
    candidate: {
      surface: patterned,
      namespace: 'chapter',
      hasTitle: false,
      compound: false,
      weakSurname: false,
      tokenCount,
    },
  }
}

function matchSeedTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: ReadonlySet<string>,
): Candidate | undefined {
  if (seeds.size === 0) return undefined
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return undefined
  let best: Candidate | undefined
  for (const seed of seeds) {
    if (!text.startsWith(seed, tok.start)) continue
    const endIdx = matchTokenSpanEnd(tokens, tokenIndex, tok.start + seed.length)
    if (endIdx === undefined) continue
    if (best === undefined || seed.length > best.surface.length) {
      best = {
        surface: seed,
        namespace: 'global',
        hasTitle: false,
        compound: false,
        weakSurname: false,
        tokenCount: endIdx - tokenIndex,
      }
    }
  }
  return best
}

// ── 锚点优先非姓氏发现 ──────────────────────────────────────────────────

function isClauseStart(text: string, offset: number): boolean {
  if (offset === 0) return true
  const prev = text[offset - 1]
  return prev === undefined || /[\s，,。！？!?；;：:“”"'「」『』]/u.test(prev)
}

function isSentenceStart(text: string, offset: number): boolean {
  if (offset === 0) return true
  const prev = text[offset - 1]
  return prev === undefined || /[\s。！？!?；;：:“”"'「」『』]/u.test(prev)
}

function hasSentenceAnchorAfter(text: string, startOffset: number, surface: string): boolean {
  const endOffset = startOffset + surface.length
  if (hasTightSpeechCue(text, startOffset, surface.length)) return true
  if (hasActionColonAfter(text, endOffset)) return true
  const clauseMatch = /^[^。！？!?；;\n“”"'「」『』]*/u.exec(text.slice(endOffset))
  const clause = clauseMatch?.[0] ?? ''
  if (clause.length === 0 || clause.length > 16) return false
  if (!ANCHOR_REACTION_START_RE.test(clause)) return false
  return SPEECH_CUE_RE.test(clause) || /[：:]\s*$/u.test(clause)
}

function isValidSeedCandidate(surface: string, tokenCount: number, sentenceStart: boolean): boolean {
  if (surface.length < 2 || surface.length > 4) return false
  if (!HAN_ONLY.test(surface)) return false
  if (NON_SEED_WORDS.has(surface)) return false
  if (isStopWordName(surface)) return false
  if (IDIOM_ABAB_RE.test(surface)) return false
  const head = surface[0]
  if (head !== undefined && NON_SEED_HEAD_CHARS.has(head)) return false
  for (const ch of surface) {
    if (PRONOUN_CHARS.has(ch)) return false
  }
  const tail = lastChar(surface)
  if (FUNCTION_TAIL.has(tail) || ACTION_TAIL.has(tail)) return false

  const isRank = RANK_SEED_RE.test(surface) || SUFFIX_TITLE_SEED_RE.test(surface)
  const hasTitleEnd = TITLE_SUFFIXES.some((t) => surface.endsWith(t) && surface.length > t.length)
  if (surface.length === 4 && !isRank && !hasTitleEnd && !COMPOUND_SURNAMES.some((c) => surface.startsWith(c))) {
    return false
  }
  if (isRank) return true

  const isNickname = NICKNAME_SEED_RE.test(surface)
  if (isNickname) {
    if (tokenCount >= 2) return true
    const second = surface[1]
    return surface.length === 2 && second !== undefined && SINGLE_SURNAMES.has(second)
  }

  // 西幻音译 / 无姓双字人名：只认句首/引号后主语，且至少跨越 2 个词元，避免把 `，一字一句道` 误当人名
  if (!sentenceStart || tokenCount < 2) return false
  if (surface.length >= 3 && (REJECT_TAIL.has(tail) || REJECT_TAIL_EXTRA.has(tail))) return false
  return true
}

function tryDiscoverSeed(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: Set<string>,
): void {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan || !isClauseStart(text, tok.start)) return
  if (matchSeedTokens(text, tokens, tokenIndex, seeds) !== undefined) return
  const sentenceStart = isSentenceStart(text, tok.start)

  const candidateAt = (span: number): string | undefined => {
    const endIdx = tokenIndex + span
    if (endIdx > tokens.length) return undefined
    const sliceTokens = tokens.slice(tokenIndex, endIdx)
    if (!sliceTokens.every((item) => item.isHan)) return undefined
    const surface = sliceTokens.map((item) => item.text).join('')
    if (!isValidSeedCandidate(surface, span, sentenceStart)) return undefined
    const lastTok = sliceTokens[sliceTokens.length - 1]
    if (
      lastTok !== undefined
      && !RANK_SEED_RE.test(surface)
      && !TITLE_SUFFIXES.some((t) => surface.endsWith(t))
      && (STOP_WORDS.has(lastTok.text) || NON_GIVEN_2CHAR.has(lastTok.text))
    ) {
      return undefined
    }
    return surface
  }

  // 先找紧贴强说话提示的（2 字昵称/称谓优先于误吞动词的 3 词元切分，如 `小舞惊呼道` → `小舞`）
  for (const span of [2, 3, 1] as const) {
    const surface = candidateAt(span)
    if (surface !== undefined && hasTightSpeechCue(text, tok.start, surface.length)) {
      seeds.add(surface)
      return
    }
  }

  // 再回退到动作冒号与「反应词+同句说话」锚点（按最长优先：`奥黛丽微微颔首，说道`）
  for (const span of [3, 2, 1] as const) {
    const surface = candidateAt(span)
    if (surface !== undefined && hasSentenceAnchorAfter(text, tok.start, surface)) {
      seeds.add(surface)
      return
    }
  }
}

// ── 性别/年龄/位置线索 ──────────────────────────────────────────────────

const FEMALE_TITLES_AND_ROLES = [
  '小姐姐', '师姐', '师妹', '师娘', '师姑', '仙子', '小姐', '姑娘', '夫人', '太太',
  '少女', '女子', '妇人', '老妪', '婆子', '婆婆', '侍女', '丫鬟', '丫头', '宫女', '婢女',
  '女侠', '道姑', '尼姑', '尼师', '圣女', '魔女', '神女', '妖女', '公主', '皇后', '太后',
  '贵妃', '王妃', '世子妃', '郡主', '姐姐', '妹妹', '大姐', '二姐', '三姐', '小妹',
  '母亲', '妈妈', '阿妈', '娘亲', '奶奶', '外婆', '姥姥', '阿姨', '婶婶', '大娘', '大妈',
  '姑姑', '姑母', '姨母', '舅妈', '表姐', '表妹', '堂姐', '堂妹', '学姐', '学妹',
  '女儿', '闺女', '侄女', '媳妇', '妻子', '老婆', '娘子', '小姨', '老太', '老妇',
] as const

const MALE_TITLES_AND_ROLES = [
  '大师兄', '二师兄', '三师兄', '师兄', '师弟', '师叔', '师伯', '公子', '少爷', '老爷',
  '先生', '大叔', '男子', '少年', '汉子', '大汉', '壮汉', '老者', '老翁', '老头', '老汉',
  '小伙', '小厮', '车夫', '船夫', '樵夫', '渔夫', '和尚', '道士', '道长', '方丈',
  '哥哥', '弟弟', '大哥', '二哥', '三哥', '父亲', '爸爸', '阿爸', '爹爹', '爷爷', '外公', '姥爷',
  '叔叔', '伯伯', '伯父', '叔父', '舅舅', '大爷', '老伯', '表哥', '表弟', '堂哥', '堂弟',
  '学长', '学弟', '儿子', '侄子', '丈夫', '老公', '夫君', '相公', '皇子', '太子', '王爷',
  '世子', '国公', '侯爷', '镖师',
] as const

/** 同一张称谓表派生名词与前置同位语两枚正则；形状只写一次。 */
function titleRe(titles: readonly string[], tail = ''): RegExp {
  return new RegExp(`(?:${titles.join('|')})${tail}`, 'u')
}

const PRE_APPOSITIVE_TAIL = '(?:的|正是|名为|叫作|叫做)?$'

const FEMALE_NOUN_RE = titleRe(FEMALE_TITLES_AND_ROLES)
const MALE_NOUN_RE = titleRe(MALE_TITLES_AND_ROLES)

const FEMALE_PRE_APPOSITIVE_RE = titleRe(FEMALE_TITLES_AND_ROLES, PRE_APPOSITIVE_TAIL)
const MALE_PRE_APPOSITIVE_RE = titleRe(MALE_TITLES_AND_ROLES, PRE_APPOSITIVE_TAIL)

const POST_APPOSITIVE_LEAD_RE = /^(?:这(?:个|名|位)?|那(?:个|名|位)?|是个|是一位|是一名|身为|本是|乃(?:是)?|原是|，\s*(?:是个|是一位|是一名|一个|一位|一名|乃|这(?:个|名|位)))[^，,。！？!?；;\n]{0,6}/u
const SENTENCE_PUNCT_RE = /[。！？!?；;\n]/u
const NON_SINGULAR_OR_COMPOUND_TA_RE = /(?:他们|她们|其他|他人|他日|他乡|他处|他年|他国|他方|他物|他山|利他|无他|排他|吉他)/gu
const OBJECT_BEFORE_RE = /(?:对|向|跟|和|与|给|把|被|将|让|朝|冲|在|从|往|到|于|为|因|由|替|帮|陪|随|伴|同|看|看着|望|望着|盯|盯着|拍|拍了拍|拉|拉住|拉着|抓|抓住|抱|抱住|扶|扶起|扶着|牵|问|告诉|叫|喊|救|杀|打|推|送|等|找|见|瞥|瞧|瞪|转向|看向|望向|对着|面对|面对着|顺着|朝着|冲着|看着的)$/u
const COREF_CLAUSE_START_RE = /(?:^|[，,、]\s*(?:随即|随后|接着|然后|于是|只见|这时|此时|忽然|突然|便|就|却|也|又|还|只|只是|不过)?)\s*$/u
const PROTAGONIST_MALE_SELF_RE = /^(?:这(?:个|名|位)?|堂堂(?:一个|一名)?|一个|一名)?(?:大男人|男子汉|老爷们|老头子|小子)/u
const PROTAGONIST_FEMALE_SELF_RE = /^(?:这(?:个|名|位)?|堂堂(?:一个|一名)?|一个|一名)?(?:丫头|小丫头|姑娘|女子|女人|老太婆|老婆子)/u

/** 从称谓/后缀/角色标签本身判断固有性别，不被旁白里其他人物代词带偏。 */
function surfaceGenderOf(surface: string): EntityGender {
  const clean = surface.trim()
  if (clean === '') return 'unknown'
  const isFemaleSuffix = FEMALE_TITLES_AND_ROLES.some((title) => clean.endsWith(title))
  const isMaleSuffix = MALE_TITLES_AND_ROLES.some((title) => clean.endsWith(title))
  if (isFemaleSuffix && !isMaleSuffix) return 'female'
  if (isMaleSuffix && !isFemaleSuffix) return 'male'
  if (clean.length >= 2) {
    const tail = clean.slice(1)
    if (/[姐妹婆婶姨姑妪妃妈娘]$/u.test(tail)) return 'female'
    if (/[哥弟叔伯爷翁爸爹]$/u.test(tail)) return 'male'
  }
  return 'unknown'
}

function stripNonSingularPronouns(text: string): string {
  return text.replace(NON_SINGULAR_OR_COMPOUND_TA_RE, (match) => ' '.repeat(match.length))
}

function sentenceAndQuoteBounds(
  text: string,
  startOffset: number,
  endOffset: number,
  inQuote: boolean,
  spans: readonly { start: number; end: number }[],
): { segStart: number; segEnd: number } {
  let segStart = 0
  let segEnd = text.length
  if (inQuote) {
    const enclosing = spanAt(spans, startOffset)
    if (enclosing !== undefined) {
      segStart = enclosing.start + 1
      segEnd = enclosing.end
    }
  } else {
    for (const span of spans) {
      if (span.end <= startOffset) segStart = Math.max(segStart, span.end)
      if (span.start >= endOffset) segEnd = Math.min(segEnd, span.start)
    }
  }
  for (let i = startOffset - 1; i >= segStart; i -= 1) {
    const ch = text[i]
    if (ch !== undefined && SENTENCE_PUNCT_RE.test(ch)) {
      segStart = i + 1
      break
    }
  }
  for (let i = endOffset; i < segEnd; i += 1) {
    const ch = text[i]
    if (ch !== undefined && SENTENCE_PUNCT_RE.test(ch)) {
      segEnd = i
      break
    }
  }
  return { segStart, segEnd }
}

function inferMentionGender(
  text: string,
  mention: MentionRecord,
  spans: readonly { start: number; end: number }[],
  nextMentionOffset: number,
): EntityGender {
  const endOffset = mention.charOffset + mention.surface.length
  const { segStart, segEnd } = sentenceAndQuoteBounds(text, mention.charOffset, endOffset, mention.inQuote, spans)
  const corefEnd = Math.min(segEnd, nextMentionOffset)

  if (mention.normalizedKey === PROTAGONIST_I_ENTITY_ID) {
    const afterSelf = text.slice(endOffset, corefEnd)
    if (PROTAGONIST_FEMALE_SELF_RE.test(afterSelf)) return 'female'
    if (PROTAGONIST_MALE_SELF_RE.test(afterSelf)) return 'male'
    return 'unknown'
  }

  const bySurface = surfaceGenderOf(mention.surface)
  if (bySurface !== 'unknown') return bySurface

  const before = text.slice(segStart, mention.charOffset)
  if (FEMALE_PRE_APPOSITIVE_RE.test(before)) return 'female'
  if (MALE_PRE_APPOSITIVE_RE.test(before)) return 'male'

  const afterCoref = text.slice(endOffset, corefEnd)
  const postAppositive = POST_APPOSITIVE_LEAD_RE.exec(afterCoref)?.[0]
  if (postAppositive !== undefined) {
    const postFemale = FEMALE_NOUN_RE.test(postAppositive)
    const postMale = MALE_NOUN_RE.test(postAppositive)
    if (postFemale && !postMale) return 'female'
    if (postMale && !postFemale) return 'male'
  }

  if (mention.roleHint === 'object' || mention.roleHint === 'vocative') return 'unknown'
  if (OBJECT_BEFORE_RE.test(before.trimEnd())) return 'unknown'

  const afterClean = stripNonSingularPronouns(afterCoref)
  let maleVotes = 0
  let femaleVotes = 0
  const pronounRe = /([他她])/gu
  for (;;) {
    const match = pronounRe.exec(afterClean)
    if (match === null) break
    const prefix = afterClean.slice(0, match.index)
    if (OBJECT_BEFORE_RE.test(prefix.trimEnd())) continue
    if (!COREF_CLAUSE_START_RE.test(prefix)) continue
    if (match[1] === '她') femaleVotes += 1
    else if (match[1] === '他') maleVotes += 1
  }
  if (femaleVotes > maleVotes) return 'female'
  if (maleVotes > femaleVotes) return 'male'
  return 'unknown'
}

function finalizeParagraphGenders(
  text: string,
  spans: readonly { start: number; end: number }[],
  paraMentions: MentionRecord[],
): void {
  for (let i = 0; i < paraMentions.length; i += 1) {
    const current = paraMentions[i]
    if (current === undefined) continue
    const nextOffset = paraMentions[i + 1]?.charOffset ?? text.length
    current.genderHint = inferMentionGender(text, current, spans, nextOffset)
  }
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

/** 段内角色位置：引号外近说话动词→主语；介词后→宾语；引号开头呼语→vocative（拦祈使感叹词）。 */
function roleHintOf(
  text: string,
  offset: number,
  surface: string,
  inQuote: boolean,
  spans: readonly { start: number; end: number }[],
): MentionRecord['roleHint'] {
  if (inQuote) {
    if (IMPERATIVE_VOCATIVE_RE.test(surface)) return 'none'
    const span = spanAt(spans, offset)
    const innerStart = span === undefined ? -1 : span.start + 1
    const next = text[offset + surface.length] ?? ''
    if (innerStart >= 0 && offset <= innerStart + 1 && '，,！!？?、：:'.includes(next)) return 'vocative'
    return 'none'
  }
  const before = text.slice(Math.max(0, offset - 3), offset)
  if (/[对向跟和与给]/u.test(before.slice(-1))) return 'object'
  const after = text.slice(offset + surface.length, offset + surface.length + 10)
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
  return {
    surface: candidate.surface,
    normalizedKey: candidate.surface,
    namespace: candidate.namespace,
    paragraphIndex,
    charOffset: offset,
    inQuote,
    roleHint: roleHintOf(text, offset, candidate.surface, inQuote, spans),
    genderHint: 'unknown',
    ageHint: age,
    contextWeight: weightOf(candidate, window, inQuote),
  }
}

// ── 章内统计与候选取舍 ──────────────────────────────────────────────────

interface ScanBase {
  text: string
  tokens: readonly SegToken[]
  tokenIndex: number
  offset: number
  paragraphIndex: number
  spans: readonly { start: number; end: number }[]
}

type ScanEvent =
  | { kind: 'protagonist'; base: ScanBase }
  | { kind: 'role'; base: ScanBase; candidate: Candidate }
  | { kind: 'seed'; base: ScanBase; candidate: Candidate }
  | { kind: 'personal'; base: ScanBase; options: readonly Candidate[] }
  | { kind: 'unmatched'; base: ScanBase }

interface MentionStats {
  standaloneShort: Map<string, number>
  longCount: Map<string, number>
  seeds: Set<string>
  anchoredNames: Set<string>
  hasDialoguesInChapter: boolean
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/**
 * 一章的扫描状态机（词边界对齐 + 引号携带同源 `splitParagraphs`）。
 * 两次遍历共用它：第一遍收统计与锚点种子，第二遍按统计与种子回扫。
 */
function walkChapter(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry: ChapterCarryState | undefined,
  seeds: ReadonlySet<string>,
  visit: (event: ScanEvent) => number,
  /** 分词 / 引号扫描的读口：`extractMentions` 两遍扫描共用一份缓存，别的调用方走缺省现算。 */
  tokensOf: (text: string) => SegToken[] = tokenize,
  scanOf: (text: string, startInQuote: boolean) => QuoteScan = scanQuotes,
): void {
  const consecutive = carry !== undefined && carry.activeChapterIndex === chapterIndex - 1
  let inQuote = consecutive ? carry.inQuote : false
  paragraphs.forEach((text, paragraphIndex) => {
    const scan = scanOf(text, inQuote)
    inQuote = scan.endInQuote
    const spans = scan.spans
    const tokens = tokensOf(text)
    let t = 0
    while (t < tokens.length) {
      const tok = tokens[t]
      if (tok === undefined) break
      const base: ScanBase = {
        text,
        tokens,
        tokenIndex: t,
        offset: tok.start,
        paragraphIndex,
        spans,
      }
      if (!tok.isHan) {
        t += 1
        continue
      }
      if (tok.text === '我' || (tok.text.startsWith('我') && !COLLECTIVE_WO_RE.test(tok.text))) {
        if (spanAt(spans, tok.start) === undefined) {
          t += Math.max(1, visit({ kind: 'protagonist', base }))
        } else {
          t += 1
        }
        continue
      }
      const role = matchRoleLabelTokens(text, tokens, t, seeds)
      if (role !== undefined) {
        if (role.kind === 'skip') {
          t += role.tokenCount
          continue
        }
        t += Math.max(1, visit({ kind: 'role', base, candidate: role.candidate }))
        continue
      }
      const seedCandidate = matchSeedTokens(text, tokens, t, seeds)
      if (seedCandidate !== undefined) {
        t += Math.max(1, visit({ kind: 'seed', base, candidate: seedCandidate }))
        continue
      }
      if (
        (tok.text === '和' || tok.text === '与' || tok.text === '跟')
        && tokens[t + 1] !== undefined
        && (matchSeedTokens(text, tokens, t + 1, seeds) !== undefined
          || matchPersonalNameTokens(text, tokens, t + 1).length > 0)
      ) {
        t += 1
        continue
      }
      const options = matchPersonalNameTokens(text, tokens, t)
      if (options.length > 0) {
        t += Math.max(1, visit({ kind: 'personal', base, options }))
        continue
      }
      t += Math.max(1, visit({ kind: 'unmatched', base }))
    }
  })
}

function protagonistMention(base: ScanBase): MentionRecord {
  const window = base.text.slice(Math.max(0, base.offset - 12), Math.min(base.text.length, base.offset + 13))
  return {
    surface: '我',
    normalizedKey: PROTAGONIST_I_ENTITY_ID,
    namespace: 'global',
    paragraphIndex: base.paragraphIndex,
    charOffset: base.offset,
    inQuote: false,
    roleHint: 'subject',
    genderHint: 'unknown',
    ageHint: ageOf(window),
    contextWeight: 0.95,
  }
}

function collectStatsAndSeeds(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry: ChapterCarryState | undefined,
  tokensOf?: (text: string) => SegToken[],
  scanOf?: (text: string, startInQuote: boolean) => QuoteScan,
): MentionStats {
  const stats: MentionStats = {
    standaloneShort: new Map(),
    longCount: new Map(),
    seeds: new Set(),
    anchoredNames: new Set(),
    hasDialoguesInChapter: false,
  }
  walkChapter(paragraphs, chapterIndex, carry, stats.seeds, (event) => {
    if (event.base.spans.length > 0) stats.hasDialoguesInChapter = true
    if (event.kind === 'personal') {
      const longest = event.options[0]
      if (longest === undefined) return 1
      if (event.options.length === 1) bump(stats.standaloneShort, longest.surface)
      else bump(stats.longCount, longest.surface)
      for (const opt of event.options) {
        const inQuote = spanAt(event.base.spans, event.base.offset) !== undefined
        const isVoc = inQuote && roleHintOf(event.base.text, event.base.offset, opt.surface, true, event.base.spans) === 'vocative'
        if (
          opt.hasTitle
          || isVoc
          || hasTightSpeechCue(event.base.text, event.base.offset, opt.surface.length)
          || hasActionColonAfter(event.base.text, event.base.offset + opt.surface.length)
        ) {
          stats.anchoredNames.add(opt.surface)
          stats.anchoredNames.add(stripTitleSuffix(opt.surface))
        }
      }
      return longest.tokenCount
    }
    if (event.kind === 'role') return event.candidate.tokenCount
    if (event.kind === 'unmatched' && spanAt(event.base.spans, event.base.offset) === undefined) {
      tryDiscoverSeed(event.base.text, event.base.tokens, event.base.tokenIndex, stats.seeds)
    }
    return 1
  }, tokensOf, scanOf)
  // 种子前缀清理：若已有短名/短种子 `P`，则删掉 `P + 非称谓尾巴` 的粘连种子（如 `银儿很快`/`银儿分析` → `银儿`）
  for (const seed of [...stats.seeds]) {
    for (let len = 2; len < seed.length; len += 1) {
      const prefix = seed.slice(0, len)
      const hasShort = stats.seeds.has(prefix) || (stats.standaloneShort.get(prefix) ?? 0) > 0
      if (!hasShort) continue
      const tail = seed.slice(len)
      if (!TITLE_SUFFIXES.includes(tail)) {
        stats.seeds.delete(seed)
        break
      }
    }
  }
  return stats
}

/**
 * 同位置的候选取舍：**长名需要证据，退短是默认**。
 * 证据 = 有歧义位置的长名出现次数 > 独立短名出现次数，或长名后紧跟说话提示。
 * 弱姓 2 字候选必须紧跟说话提示或称谓，绝不凭复现晋级。
 */
function chooseCandidate(
  options: readonly Candidate[],
  stats: MentionStats,
  base: ScanBase,
): Candidate | undefined {
  const longest = options[0]
  const shortest = options[options.length - 1]
  if (longest === undefined || shortest === undefined) return undefined
  const picked = options.length === 1
    ? longest
    : (() => {
        const longCount = stats.longCount.get(longest.surface) ?? 0
        const standalone = stats.standaloneShort.get(shortest.surface) ?? 0
        return longCount > standalone || hasTightSpeechCue(base.text, base.offset, longest.surface.length)
          ? longest
          : shortest
      })()
  if (picked.weakSurname && picked.surface.length === 2 && !picked.hasTitle) {
    if (!hasTightSpeechCue(base.text, base.offset, picked.surface.length)
      && !hasActionColonAfter(base.text, base.offset + picked.surface.length)) {
      return undefined
    }
  }
  return picked
}

// ── 主入口 ──────────────────────────────────────────────────────────────

/**
 * 扫一章的段落，产出按出现序的提及。顺序是归因面的时间轴：同一段里先出现的提及先被读到。
 * 第一人称「我」只在引号外注册；引号内的「我」是对话词，不能成为本章说话人实体。
 *
 * 两遍遍历：第一遍只收**本章**统计与强锚点种子，第二遍据统计与种子回扫。
 * 抽取不读全书历史，同一章同一输入恒等（`ADR-0132` 的确定性）。
 */
export function extractMentions(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry?: ChapterCarryState,
): MentionRecord[] {
  // 两遍扫描（统计一遍、产出提及一遍）共用同一份分词与引号扫描：段文本与起始引号态在第二遍逐段
  // 复现，故缓存全命中；没有它，`Intl.Segmenter` 与引号扫描各要跑两遍（实测占 ~31%）。
  const tokenCache = new Map<string, SegToken[]>()
  const scanCache = new Map<string, { startInQuote: boolean; scan: QuoteScan }>()
  const tokensOf = (text: string): SegToken[] => {
    let tokens = tokenCache.get(text)
    if (tokens === undefined) {
      tokens = tokenize(text)
      tokenCache.set(text, tokens)
    }
    return tokens
  }
  const scanOf = (text: string, startInQuote: boolean): QuoteScan => {
    const hit = scanCache.get(text)
    if (hit !== undefined && hit.startInQuote === startInQuote) return hit.scan
    const scan = scanQuotes(text, startInQuote)
    scanCache.set(text, { startInQuote, scan })
    return scan
  }
  const stats = collectStatsAndSeeds(paragraphs, chapterIndex, carry, tokensOf, scanOf)
  const mentions: MentionRecord[] = []
  let activeParaIndex = -1
  let activeParaText = ''
  let activeParaSpans: readonly { start: number; end: number }[] = []
  let paraBuffer: MentionRecord[] = []

  const flushParagraph = (): void => {
    if (paraBuffer.length === 0) return
    finalizeParagraphGenders(activeParaText, activeParaSpans, paraBuffer)
    mentions.push(...paraBuffer)
    paraBuffer = []
  }

  const pushMention = (base: ScanBase, record: MentionRecord): void => {
    if (base.paragraphIndex !== activeParaIndex) {
      flushParagraph()
      activeParaIndex = base.paragraphIndex
      activeParaText = base.text
      activeParaSpans = base.spans
    }
    paraBuffer.push(record)
  }

  walkChapter(paragraphs, chapterIndex, carry, stats.seeds, (event) => {
    if (event.kind === 'protagonist') {
      pushMention(event.base, protagonistMention(event.base))
      return 1
    }
    if (event.kind === 'role' || event.kind === 'seed') {
      pushMention(event.base, mentionOf(
        event.base.text, event.candidate, event.base.offset, event.base.paragraphIndex, event.base.spans,
      ))
      return event.candidate.tokenCount
    }
    if (event.kind === 'personal') {
      const picked = chooseCandidate(event.options, stats, event.base)
      if (picked !== undefined) {
        const inQuote = spanAt(event.base.spans, event.base.offset) !== undefined
        const isVoc = inQuote && roleHintOf(event.base.text, event.base.offset, picked.surface, true, event.base.spans) === 'vocative'
        const isAnchored = picked.hasTitle
          || isVoc
          || stats.anchoredNames.has(picked.surface)
          || (stats.standaloneShort.get(picked.surface) ?? 0) >= 2
          || hasTightSpeechCue(event.base.text, event.base.offset, picked.surface.length)
          || hasActionColonAfter(event.base.text, event.base.offset + picked.surface.length)
        if (
          stats.hasDialoguesInChapter
          && picked.weakSurname
          && !isAnchored
          && !(picked.surface.length >= 3 && hasHumanContext(event.base.text, event.base.offset, picked.surface.length))
        ) {
          return 1
        }
        pushMention(event.base, mentionOf(
          event.base.text, picked, event.base.offset, event.base.paragraphIndex, event.base.spans,
        ))
        // 若被否决的最长候选只是「基名 + 称谓后缀」（如 `王林师兄` 退成 `王林`），必须跨过称谓词元，
        // 防止后面的 `师兄` 又被当成 `师` 姓人物重新抽出。
        const longest = event.options[0]
        if (longest !== undefined && longest.hasTitle && longest.surface.startsWith(picked.surface)) {
          return longest.tokenCount
        }
        return picked.tokenCount
      }
      return 1
    }
    return 1
  }, tokensOf, scanOf)
  flushParagraph()
  return mentions
}
