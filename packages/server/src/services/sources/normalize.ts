/** 书源导入的形状归一与存量收敛入口；方言部件住同目录 `normalize-*.ts`，本文件保留公开入口。 */
import { REHYDRATE_PHASES, RULE_FIELDS, RULE_FIELD_SPECS } from './rule-fields.js'
import type { RehydrateMode, RuleFieldsOf } from './rule-fields.js'
import {
  contentTypeOfRaw,
  deriveRuleField,
  flattenDialect,
  kindOfSourceValue,
  normalizeHeader,
  normalizeSearchUrl,
  rawBookMetaFields,
  rawExploreFields,
  rawRulePattern,
  splitGroups,
  stripLeadingIcons,
} from './normalize-fields.js'
import { flattenNative, isNativeSource } from './normalize-native.js'
import { normalizeHeaderRule, rawHeaderFields, rawHeaderRule } from './normalize-json.js'
import type { NormalizedRules, NovelSource, SourceContentKind } from '../types.js'

export interface NormalizeIssue {
  field: string
  message: string
}
export interface NormalizeResult {
  ok: boolean
  /** 必填缺失（bookSourceName/bookSourceUrl/ruleContent；非文本源的 bookSourceType 也记在这里） */
  missing: NormalizeIssue[]
  /** header 解析失败、searchUrl 形态不支持等 */
  warnings: NormalizeIssue[]
  /** ok 时存在；id/importedAt/status 由 SourceRegistry 生成 */
  source?: {
    name: string
    baseUrl: string
    enabled: boolean
    groups: string[]
    type: SourceContentKind
    raw: unknown
    rules: NormalizedRules
  }
}

export function normalizeSource(raw: unknown): NormalizeResult {
  const missing: NormalizeIssue[] = []
  const warnings: NormalizeIssue[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, missing: [{ field: '(根)', message: '书源必须是 JSON 对象' }], warnings }
  }
  const obj = raw as Record<string, unknown>
  // 对象方言先展平进合并视图（平铺字段优先，对象只填空缺；raw 不动）。Native 判别：顶层 name+url
  // 且无 bookSourceName → 原生格式；两形态字段并存时对象方言优先（与「顶层含 bookSourceUrl → 脚本格式」互补）。
  const r = isNativeSource(obj) ? flattenNative(obj, warnings) : flattenDialect(obj, warnings)
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

  const nameRaw = str(r.bookSourceName)
  if (!nameRaw) missing.push({ field: 'bookSourceName', message: '缺书源名称' })
  const baseUrl = str(r.bookSourceUrl)
  if (!baseUrl) missing.push({ field: 'bookSourceUrl', message: '缺书源地址' })
  // bookSourceType：非文本源与认不出的编码一律拒绝——图片/音频/文件源规则体系完全不同，落到
  // ruleContent 校验会报「缺正文规则」，语义误导；认不出不等于文本（矩阵行 `c-book-source-type`）。
  const type = kindOfSourceValue(r.bookSourceType)
  if (type !== 'text') {
    missing.push({
      field: 'bookSourceType',
      message: `类型 ${JSON.stringify(r.bookSourceType)}（${SOURCE_KIND_LABEL[type]}）——本插件仅支持文本源（0）`,
    })
  }
  const ruleContent = str(r.ruleContent)
  if (!ruleContent)
    missing.push({
      field: 'ruleContent',
      message: '缺正文规则（ruleContent 需为字符串，或对象形态下含非空 content 子字段）',
    })
  // 四类「进不了库」收成一道门：缺名 / 缺址 / 非文本源 / 缺正文规则；合成一个条件也让编译器跟上非空证明。
  if (nameRaw === null || baseUrl === null || type !== 'text' || ruleContent === null || missing.length > 0) {
    return { ok: false, missing, warnings }
  }
  // 名称前缀图标剥离：书源包惯用分组图标打头，本插件分组已独立成列，名字再带一遍是重复。
  const name = stripLeadingIcons(nameRaw)

  const rules = blankRules()
  // 平铺方言的键与模型键同名：逐键过 str（缺省落 null），名单仍由字段表派生（见 rule-fields.ts）
  Object.assign(rules, Object.fromEntries(RULE_FIELDS.map((f) => [f, str(r[f])])))
  rules.searchUrl = normalizeSearchUrl(r.searchUrl, warnings)
  // header 单字段两形态：`@js:`/`<js>` → headerRule；JSON 对象/串 → header。两者互斥，规则形态不产生「非法 JSON」警告。
  rules.headerRule = normalizeHeaderRule(r.header)
  rules.header = rules.headerRule === null ? normalizeHeader(r.header, warnings) : null
  // ruleExploreKinds 不是字符串（分类入口数组），故不进 RULE_FIELDS 循环。两个方言共用这一处落位：
  // 原生走 flattenNative 的 ruleFind.kinds，legado 走 flattenDialect 解 exploreUrl。消费者按
  // `rules.ruleExploreKinds.length` 读分类面，缺键即 TypeError，故两档都恒落一个数组（脏值与缺键都不进模型）。
  rules.ruleExploreKinds = Array.isArray(r.ruleExploreKinds)
    ? (r.ruleExploreKinds as Array<{ title: string; url: string }>)
    : []
  // 表里落位方式为 `explicit` 的行不进平铺循环：exploreUrl 是发现入口声明串（解析归 explore-url.ts），
  // jsLib 是源级脚本库，章节 flag 是逐章折布尔的规则；其余规则字段由 `rule-fields.ts` 字段表列出、走上面的循环。
  rules.exploreUrl = str(r.exploreUrl)
  rules.jsLib = str(r.jsLib)
  rules.ruleChapterIsVip = str(r.ruleChapterIsVip)
  rules.ruleChapterIsVolume = str(r.ruleChapterIsVolume)
  rules.ruleChapterIsPay = str(r.ruleChapterIsPay)
  rules.ruleChapterUpdateTime = str(r.ruleChapterUpdateTime)

  const groupsRaw = r.bookSourceGroup
  const groups =
    typeof groupsRaw === 'string'
      ? splitGroups(groupsRaw)
      : Array.isArray(groupsRaw)
        ? groupsRaw.filter((g): g is string => typeof g === 'string')
        : []

  return {
    ok: true,
    missing,
    warnings,
    source: {
      name,
      baseUrl,
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
      groups,
      type,
      raw,
      rules,
    },
  }
}

/**
 * 规则集的全键底盘：**每个模型键都显式列出**，少一格是编译错——漏填由编译器把关，不靠空对象 + 断言。
 * 值一律取「没有这条规则」形态（null / 空表），随后按字段表与显式分支覆盖；底盘本身从不作为结果交出。
 */
function blankRules(): NormalizedRules {
  return {
    searchUrl: null,
    exploreUrl: null,
    ruleExploreUrl: null,
    ruleExploreKinds: [],
    ruleExploreList: null,
    ruleExploreName: null,
    ruleExploreAuthor: null,
    ruleExploreBookUrl: null,
    ruleExploreCoverUrl: null,
    ruleExploreIntro: null,
    ruleExploreKind: null,
    ruleExploreLastChapter: null,
    ruleExploreWordCount: null,
    probeKeyword: null,
    ruleBookList: null,
    ruleBookName: null,
    ruleAuthor: null,
    ruleBookUrl: null,
    ruleCoverUrl: null,
    ruleIntro: null,
    ruleLastChapter: null,
    ruleTocUrl: null,
    ruleKind: null,
    ruleWordCount: null,
    bookUrlPattern: null,
    ruleChapterList: null,
    ruleChapterName: null,
    ruleChapterUrl: null,
    ruleChapterIsVip: null,
    ruleChapterIsVolume: null,
    ruleChapterIsPay: null,
    ruleChapterUpdateTime: null,
    ruleDetailName: null,
    ruleDetailAuthor: null,
    ruleDetailCoverUrl: null,
    ruleDetailIntro: null,
    ruleDetailLastChapter: null,
    ruleDetailKind: null,
    ruleDetailWordCount: null,
    ruleDetailInit: null,
    ruleContent: null,
    ruleContentSubContent: null,
    nextTocUrl: null,
    nextPageUrl: null,
    header: null,
    loginUrl: null,
    headerRule: null,
    jsLib: null,
  }
}

/** 内容形态中文名（只服务导入拒绝文案——列表不渲染 type）。Record 由编译器强制穷尽，故它同时是**值域见证**：
 *  `rehydrateStoredSource` 用 `Object.hasOwn` 判旧数据 type 还在不在域内（只看自有键，`in` 会把原型键当合法）。 */
const SOURCE_KIND_LABEL: Record<SourceContentKind, string> = {
  text: '文本',
  image: '图片',
  audio: '音频',
  file: '文件',
  unknown: '未知',
}

/** 分组串拆分：分隔形态有 `,` / `\` / `，`（全角）三种，一律兼容 + trim + 去空段 + 段内去重。
 *  只按 `\` 拆会让逗号粘连把多组并成一个假组名（钉子：tests/server/services/sources/normalize.test.ts；矩阵 `c-identity`）。
 *  模块私有：导入侧与存量收敛共用；对外不是能力面（矩阵 impl 锚只要求符号在场）。 */
/** 表里 `always` 档的读口：键集由 `RuleFieldsOf<'always'>` 收口——表加一行而这里没跟，`tsc`
 *  当场红。逐字段的 why 仍写在每个读口上。 */
const ALWAYS_READERS: Record<RuleFieldsOf<'always'>, (raw: unknown) => string | null | undefined> = {
  // ruleDetailInit 按 raw 重推：normalize 只在入库时映射 ruleBookInfo.init，存量缺此键 → 详情换根静默不生效、
  // tocUrl 模板 Miss → EmptyToc（矩阵行 `c-rule-book-info-init`）。raw 是真相、rules 是派生，定点补这一个字段，
  // 不整链重 normalize（那可能拒绝存量源）；**读路必须是导入侧那一份**（deriveRuleField）。
  ruleDetailInit: (raw) => deriveRuleField(raw, 'ruleDetailInit'),
  // headerRule 按 raw 重推：入库时若把 `@js:` header 当坏 JSON 丢弃，不重推则动态头永远不生效。
  headerRule: rawHeaderRule,
  // bookUrlPattern 按 raw 重推：存量 rules 缺键 → 声明了它的源搜索时只跑列表规则（补推后命中即按详情页解析）。
  bookUrlPattern: rawRulePattern,
}

/** 表里 `conditional` 档的读口：判据自带前置条件，故交整条源。 */
const CONDITIONAL_READERS: Record<RuleFieldsOf<'conditional'>, (s: NovelSource, mark: () => void) => void> = {
  // 静态头按 raw 补推（与 headerRule 成对）：单引号形态的头若被判成坏 JSON 丢弃，只改解析器不动存量则受害源的头仍然空。
  // 触发条件收窄到「规则形态为 null 且头表也是 null」：不覆盖任何已被判为有效的值（合法空对象派生出来是 {}）。
  header: (s, mark) => {
    if (s.rules.headerRule !== null || s.rules.header !== null) return
    const wantHeader = rawHeaderFields(s.raw)
    if (wantHeader !== undefined) {
      s.rules.header = wantHeader
      mark()
    }
  },
}

export function rehydrateStoredSource(s: NovelSource): boolean {
  // sources.json 是盘上 JSON：损坏条目 / 手改文件可以缺 `rules`——按过线原值验一遍（镜像钉死 ≠ 运行时必有）
  const rulesShape: unknown = s.rules
  if (typeof rulesShape !== 'object' || rulesShape === null) {
    throw new Error(`sources.json 条目缺少 rules 对象（id=${s.id}）：拒绝按空规则继续`)
  }
  let changed = false
  const mark = (): void => {
    changed = true
  }
  /** 「恒覆盖」收敛：raw 在就对齐；raw 不在只把缺席键补成 null（required 形状）。入参键类型取自表的 `always` 档，
   *  读口由 `ALWAYS_READERS` 以同一键集做 Record——表加一行而没补读口，`tsc` 当场红。 */
  const syncRule = (key: RuleFieldsOf<'always'>, want: string | null | undefined): void => {
    // 盘上老条目可以整键缺席（模型的 required 形状管不到已落盘的 JSON）：按过线原值读，缺席才补 null
    const current: unknown = s.rules[key]
    if (want !== undefined && current !== want) {
      s.rules[key] = want
      mark()
    } else if (current === undefined) {
      s.rules[key] = null
      mark()
    }
  }

  // enabled 缺省归一为 true、type 缺省归一为 'text'——存量可能没有这两格，否则参与集判据静默排除老源。
  if (typeof s.enabled !== 'boolean') {
    s.enabled = true
    mark()
  }
  if (!Object.hasOwn(SOURCE_KIND_LABEL, s.type)) {
    s.type = 'text'
    mark()
  }
  // type 按 raw.bookSourceType 重推：库里可能存有 1/2 误标的条目（漫画/短剧混进聚合搜索与文字书架）。
  // **认不出的编码 → 'unknown'**（退出参与集；不打 status——坏源那条道会被下一次重验洗白）。
  const derived = contentTypeOfRaw(s.raw)
  if (derived !== undefined && s.type !== derived) {
    s.type = derived
    mark()
  }

  /** 各收敛段的 runner：段序由表的 `REHYDRATE_PHASES` 给（段号是模式的事实），这里只登记每段做什么。
   *  段内步序不在表里——`ruleExploreKinds` 不是字符串字段、不进表（`ADR-0044`），数组归一留在 vacant 段尾。 */
  const runners: Record<Exclude<RehydrateMode, 'none'>, () => void> = {
    // 恒覆盖档按表的行逐条走读口（表加一行而 ALWAYS_READERS 没补，tsc 红）；raw 非对象 → 读口回 undefined（不动）。
    always: () => {
      for (const spec of RULE_FIELD_SPECS) {
        if (spec.rehydrate === 'always') syncRule(spec.model, ALWAYS_READERS[spec.model](s.raw))
      }
    },
    // ruleExplore* 十一键按 raw 补推：发现面是后来才接的链路，存量 rules 里这一族是空的源在书城整个是空的。
    // 读口就是导入侧那一次 flatten（rawExploreFields）。**这一族（vacant 档）连「在场但为空」也算可填**，与
    // `missing` 档「只填缺席」不同：这一族的派生值只有一个来源，老库的 null/空数组不代表「读过」，按 raw 重推才是当前真相。
    // 派生值为空时不写，所以这一步单调且幂等；键恒在场由缺席那一支负责。
    vacant: () => {
      const wantExplore = rawExploreFields(s.raw)
      if (wantExplore !== undefined) {
        const rules = s.rules as unknown as Record<string, unknown>
        for (const [k, v] of Object.entries(wantExplore)) {
          const cur = rules[k]
          const vacant = cur === undefined || cur === null || (Array.isArray(cur) && (cur as unknown[]).length === 0)
          const hasValue = Array.isArray(v) ? (v as unknown[]).length > 0 : v !== null
          if (hasValue && vacant) {
            rules[k] = v
            mark()
          } else if (cur === undefined) {
            rules[k] = v
            mark()
          }
        }
      }
      // 键恒在场是 required 形状的合同，且**必须在本段补推之后**：消费按 `rules.ruleExploreKinds.length` 读分类面，
      // raw 不是对象 / 没有发现面 / 键上躺着脏形状都靠这一步收敛成空数组；反过来会把按 raw 推出来的分类清掉。
      if (!Array.isArray(s.rules.ruleExploreKinds)) {
        s.rules.ruleExploreKinds = []
        mark()
      }
    },
    // 条件档同样按表走读口（键集由 RuleFieldsOf<'conditional'> 收口，表加一行这里没补 tsc 红）。
    conditional: () => {
      for (const spec of RULE_FIELD_SPECS) {
        if (spec.rehydrate === 'conditional') CONDITIONAL_READERS[spec.model](s, mark)
      }
    },
    // kind / wordCount 按 raw 补推（`missing` 档）：这两个字段后来才接进取值链路，老数据的 rules 没这四个键。
    // **只补 `undefined` 的键、不覆盖已有值**——新源由 normalize 正确派生，这里再读一遍是第二条路，覆盖会把对的改成错的。
    missing: () => {
      const wantMeta = rawBookMetaFields(s.raw)
      if (wantMeta !== undefined) {
        for (const [k, v] of Object.entries(wantMeta)) {
          const rules = s.rules as unknown as Record<string, string | null | undefined>
          if (rules[k] === undefined) {
            rules[k] = v
            mark()
          }
        }
      }
    },
  }
  for (const phase of REHYDRATE_PHASES) runners[phase]()

  // groups 拆分迁移与 name 前缀图标迁移（幂等）：组合串按 splitGroups 收敛、装饰前缀按 stripLeadingIcons 剥掉。
  if (Array.isArray(s.groups)) {
    const migrated = s.groups.flatMap(splitGroups)
    if (migrated.length !== s.groups.length || migrated.some((g, i) => g !== s.groups[i])) {
      s.groups = migrated
      mark()
    }
  }
  if (typeof s.name === 'string') {
    const cleanName = stripLeadingIcons(s.name)
    if (cleanName !== s.name) {
      s.name = cleanName
      mark()
    }
  }
  // AI 搜索标记是用户偏好而非书源格式字段：存量缺键 / 非布尔一律按「未选中」收敛（缺省关闭）。
  if (typeof s.aiSearch !== 'boolean') {
    s.aiSearch = false
    mark()
  }
  return changed
}

export { flattenDialect, rawExploreEnabled, rawExploreFields } from './normalize-fields.js'
export { isNativeSource } from './normalize-native.js'
export { jsHeaderCodeOf, parseObjectJson, rawHeaderRule, stringTableOf } from './normalize-json.js'
