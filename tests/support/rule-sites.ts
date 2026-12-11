import { isRecord, type RawSource } from '../legado-coverage/demand-keys.js'

/**
 * **规则站点收集口径的唯一实现**（语料 A 与解析面普查共用这一份，不得抄第二副本）。
 *
 * 规则站点 = rule 容器全集 × FIELD_CONSUMERS 白名单 × 数组展开 × 非空串；遍历顺序固定（条目顺序 ×
 * 容器顺序 × 字段录入顺序 × 数组元素顺序），因此同一份书源库的站点清单可复算、可逐字节比对。
 * `corpusReadings` 是同一口径下的四读数（源数 / 规则串 / rule 去重 / (rule+usage) 去重）。
 */

/** 书源的 rule 容器：本仓只映射其中一部分，这里取全集（含未映射字段） */
export const RULE_CONTAINERS = ['rules', 'ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent', 'ruleExplore']

/**
 * **字段 → 实际由哪条消费者读它**。只有进规则引擎求值的字段才该过编译入口，硬塞进来的都是
 * 假阳性（词表字段 `checkKeyWord` 不进编译入口，否则被报成「本仓拒绝的语法」）。取值语义写在值里：
 * `rule-list`/`rule-value` 过 getElements/getString；`js` 进沙箱（脚本面另算）；`regex`/`words`/`flag`
 * 各有消费者。未列出的按 `rule-value`（新字段冒出来靠普查的拒绝读数与矩阵行发现，不再设字段分母）。
 */
export const FIELD_CONSUMERS: Record<string, 'rule-list' | 'rule-value' | 'js' | 'regex' | 'words' | 'flag'> = {
  bookList: 'rule-list',
  chapterList: 'rule-list',
  ruleBookList: 'rule-list',
  ruleChapterList: 'rule-list',
  downloadUrls: 'rule-list',
  relatedBooks: 'rule-list',
  ruleContentList: 'rule-list',
  nextContentUrl: 'rule-value',
  nextTocUrl: 'rule-value',
  ruleNextContentUrl: 'rule-value',
  ruleNextTocUrl: 'rule-value',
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
  isVolume: 'flag',
  isVip: 'flag',
  isPay: 'flag',
  imageStyle: 'flag',
  ruleImageStyle: 'flag',
  // authorPrefix / authorPattern / ruleBookAuthor 这类是**字面量前后缀**，直接拼接，不过规则引擎
  authorPrefix: 'flag',
  ruleBookAuthor: 'flag',
  authorPattern: 'flag',
  bookListUrl: 'flag',
  init: 'rule-value',
  ruleInit: 'rule-value',
}

/** 非规则字段不计入编译入口分母，但要报出来：它们是「书源读得出、本仓字段都没取」的候选面 */
export const isRuleField = (field: string): boolean => {
  const kind = FIELD_CONSUMERS[field]
  return !kind || kind.startsWith('rule-')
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
  for (const container of RULE_CONTAINERS) {
    const box = raw[container]
    if (typeof box === 'string') {
      // 字符串化容器（本仓导入时二次 parse；容器本身也可能是 JSON 文本，两种形态都要接）
      try {
        const parsed: unknown = JSON.parse(box)
        if (isRecord(parsed)) collectBox(container, parsed, src, out)
      } catch {
        /* 坏 JSON 由导入面点名，不在这里重复判 */
      }
      continue
    }
    if (isRecord(box)) collectBox(container, box, src, out)
  }
  return out
}

export function collectBox(container: string, box: RawSource, src: string, out: RuleSite[]): void {
  for (const [field, value] of Object.entries(box)) {
    if (!isRuleField(field)) continue
    const usage = FIELD_CONSUMERS[field] === 'rule-list' ? 'list' : 'value'
    // Json 数组元素在运行时是任意 JSON；逐个判形，元素不是串就不进规则面。
    const vals: unknown[] = Array.isArray(value) ? (value as unknown[]) : [value]
    for (const v of vals) {
      if (typeof v === 'string' && v.trim() !== '') out.push({ src, where: `${container}.${field}`, rule: v, usage })
    }
  }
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
