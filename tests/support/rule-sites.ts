import { staticTocUrl } from '@dsh-novel/server/services/bridge.js'
import { flattenDialect } from '@dsh-novel/server/services/sources/normalize-fields.js'
import { parseObjectJson } from '@dsh-novel/server/services/sources/normalize-json.js'
import { flattenNative, isNativeSource } from '@dsh-novel/server/services/sources/normalize-native.js'
import {
  DIALECT_MAP,
  EXPLORE_CONTAINER,
  EXPLORE_LEGADO_SUBS,
  EXPLORE_NATIVE_SUBS,
  NATIVE_MAP,
  RULE_FIELD_SPECS,
} from '@dsh-novel/server/services/sources/rule-fields.js'
import { isRecord, type RawSource } from '../legado-coverage/demand-keys.js'

/**
 * **规则站点收集口径的唯一实现**（语料 A 与解析面普查共用这一份，不得抄第二副本）。
 *
 * 规则站点按字段表顺序收导入展平后的非空规则，再按容器顺序补未映射字段及数组元素。这样既遵循
 * 平铺优先、Native 隐式终端等实际语义，也保留普查用来发现新语法的原始声明。
 * `corpusReadings` 是同一口径下的四读数（源数 / 规则串 / rule 去重 / (rule+usage) 去重）。
 */

const LEGADO_CONTAINERS = { ...DIALECT_MAP, [EXPLORE_CONTAINER]: EXPLORE_LEGADO_SUBS }
const NATIVE_CONTAINERS = {
  ...NATIVE_MAP,
  ruleContent: { content: 'ruleContent', nextPage: 'nextPageUrl' },
  'ruleFind.ruleSearch': EXPLORE_NATIVE_SUBS,
}

/**
 * **字段 → 实际由哪条消费者读它**。只有进规则引擎求值的字段才该过编译入口，硬塞进来的都是
 * 假阳性（词表字段 `checkKeyWord` 不进编译入口，否则被报成「本仓拒绝的语法」）。取值语义写在值里：
 * `rule-list`/`rule-value` 过 getElements/getString；`js` 进沙箱（脚本面另算）；`regex`/`words`/`flag`
 * 各有消费者。模板和静态头不编译。三个逐章标记由取值规则折布尔，和布尔配置项分开。
 * 未列出的按 `rule-value`（新字段冒出来靠普查的拒绝读数与矩阵行发现，不再设字段分母）。
 */
const FIELD_CONSUMERS: Record<string, 'rule-list' | 'js' | 'regex' | 'words' | 'flag' | 'request'> = {
  probeKeyword: 'words',
  bookUrlPattern: 'regex',
  header: 'request',
  headerRule: 'js',
  searchUrl: 'request',
  exploreUrl: 'request',
  ruleExploreUrl: 'request',
  loginUrl: 'request',
  jsLib: 'js',
  bookList: 'rule-list',
  chapterList: 'rule-list',
  ruleBookList: 'rule-list',
  ruleChapterList: 'rule-list',
  ruleDetailInit: 'rule-list',
  ruleExploreList: 'rule-list',
  downloadUrls: 'rule-list',
  relatedBooks: 'rule-list',
  ruleContentList: 'rule-list',
  formatJs: 'js',
  preUpdateJs: 'js',
  webJs: 'js',
  callBackJs: 'js',
  coverDecodeJs: 'js',
  ruleContentDecode: 'js',
  imageDecode: 'js',
  payAction: 'js',
  ruleReview: 'js',
  sourceRegex: 'regex',
  replaceRegex: 'regex',
  ruleReplaceRegex: 'regex',
  ruleSourceRegex: 'regex',
  checkKeyWord: 'words',
  ruleCheckKeyWord: 'words',
  canReName: 'flag',
  imageStyle: 'flag',
  ruleImageStyle: 'flag',
  // authorPrefix / authorPattern / ruleBookAuthor 这类是**字面量前后缀**，直接拼接，不过规则引擎
  authorPrefix: 'flag',
  ruleBookAuthor: 'flag',
  authorPattern: 'flag',
  bookListUrl: 'flag',
  init: 'rule-list',
  ruleInit: 'rule-list',
}

export interface RuleSite {
  src: string
  where: string
  rule: string
  usage: 'list' | 'value'
}

/** 条目 → raw 容器（`raw` 缺席时条目本身就是 raw 层，与导入前的旧库形态同口径） */
export const rawOf = (entry: unknown): RawSource => {
  if (!isRecord(entry)) return {}
  return isRecord(entry.raw) ? entry.raw : entry
}

/** 报告里的源名（条目名优先，其次 raw.bookSourceName；都没有才用兜底串） */
export const sourceNameOf = (entry: unknown, fallback: string): string => {
  if (!isRecord(entry)) return fallback
  if (typeof entry.name === 'string') return entry.name
  const rawName = rawOf(entry).bookSourceName
  return typeof rawName === 'string' ? rawName : fallback
}

/** 抛错骨架的两半（编译入口抛的是 Error 子类；外来抛出物按有 name/message 串的对象读） */
export const errNameOf = (e: unknown): string => (isRecord(e) && typeof e.name === 'string' ? e.name : 'Error')
export const errMessageOf = (e: unknown): string => (isRecord(e) && typeof e.message === 'string' ? e.message : '')

/** 收集一个源里所有「会当规则求值」的字符串（数组元素逐个收，如 nextContentUrl: [..]） */
export function collectRules(entry: unknown): RuleSite[] {
  const raw = rawOf(entry)
  const src = sourceNameOf(entry, '?')
  const out: RuleSite[] = []
  const add = (field: string, where: string, value: unknown) => {
    const consumer = FIELD_CONSUMERS[field]
    if (consumer !== undefined && consumer !== 'rule-list') return
    const usage = consumer === 'rule-list' ? 'list' : 'value'
    const values: unknown[] = Array.isArray(value) ? (value as unknown[]) : [value]
    for (const rule of values) {
      if (typeof rule !== 'string' || rule.trim() === '') continue
      // 详情页的静态目录地址走 URL 短路，不会进取值引擎。
      if (field === 'ruleTocUrl' && staticTocUrl(rule, 'https://example.org/book') !== null) continue
      out.push({ src, where, rule, usage })
    }
  }

  const native = isNativeSource(raw)
  const view = native ? flattenNative(raw, []) : flattenDialect(raw, [])
  for (const { model } of RULE_FIELD_SPECS) add(model, `rules.${model}`, view[model])

  // 无 raw 的旧库可直接带 rules。已映射字符串由上面的合并视图负责，避免平铺和容器重复计数。
  const containers: Record<string, Record<string, string>> = native ? NATIVE_CONTAINERS : LEGADO_CONTAINERS
  for (const container of ['rules', ...Object.keys(containers)]) {
    const value =
      container === 'ruleFind.ruleSearch' && isRecord(raw.ruleFind) ? raw.ruleFind.ruleSearch : raw[container]
    const box = parseObjectJson(value)
    if (box === undefined) continue
    for (const [key, item] of Object.entries(box)) {
      const model = containers[container]?.[key]
      if (model !== undefined && !Array.isArray(item)) continue
      if (container === 'rules' && typeof view[key] === 'string') continue
      add(model ?? key, `${container}.${key}`, item)
    }
  }
  return out
}

/** 四读数：同一份站点口径下的分母与两个去重面。 */
export interface CorpusReadings {
  /** 条目（源）数 */
  sources: number
  /** 规则串条数（不去重） */
  rules: number
  /** 按 rule 去重 */
  uniqueRules: number
  /** 按 (rule, usage) 去重 */
  uniqueRuleUsage: number
}

/**
 * 现算四读数。去重键里带 usage 的理由：同一条规则串在 list / value 两种用途下链尾未知词语义不同，
 * 算作两个站点；`\u0000` 分隔符不会出现在 usage 里，拼接无歧义。
 */
export function corpusReadings(entries: readonly unknown[]): CorpusReadings {
  const sites = entries.flatMap(collectRules)
  const rules = new Set<string>()
  const ruleUsage = new Set<string>()
  for (const site of sites) {
    rules.add(site.rule)
    ruleUsage.add(`${site.usage}\u0000${site.rule}`)
  }
  return {
    sources: entries.length,
    rules: sites.length,
    uniqueRules: rules.size,
    uniqueRuleUsage: ruleUsage.size,
  }
}
