/** 平铺 / 对象方言的字段展平、发现面与 header/searchUrl 归一。 */
import { parseExploreKinds, usableKind } from './explore-url.js'
import { appendTail, withImplicitText } from '@dsh-novel/engine/grammar.js'
import {
  EXPLORE_GATE_SUBS,
  EXPLORE_LEGADO_SUBS,
  RULE_FIELD_SPECS,
  VACANT_RULE_FIELDS,
  dialectMapOf,
  legadoContainersOf,
  wholeSetEnabled,
} from './rule-fields.js'
import { flattenNative, isNativeSource } from './normalize-native.js'
import { parseObjectJson, stringTableOf } from './normalize-json.js'
import type { NormalizeIssue } from './normalize.js'
import type { RuleFieldSpec, RuleFieldsOf } from './rule-fields.js'
import type { NormalizedRules, SourceContentKind } from '../types.js'

export function splitGroups(raw: string): string[] {
  const out: string[] = []
  for (const part of raw.split(/[\\,，]/)) {
    const g = part.trim()
    if (g !== '' && !out.includes(g)) out.push(g)
  }
  return out
}

/** 名称前缀图标剥离：只剥开头连续的装饰符号段——\p{So}\p{Sk} 覆盖 ⚡📂🎬，FE0F/200D 是 emoji 组合件；
 *  括号是 Po/Ps 不在列，尾部/中部不动。剥完为空（整名都是图标）→ 保留原名（宁丑不空）。 */
export function stripLeadingIcons(name: string): string {
  const stripped = name.replace(/^[\s\p{So}\p{Sk}\uFE0F\u200D]+/u, '').trimStart()
  return stripped === '' ? name : stripped
}

/** 书源内容形态取值（书源格式定义：0/-1/缺省=文本，**1=音频，2=图片，3=文件**——读反会让漫画/短剧源混进聚合搜索）：
 *  -1=ALL 按文本放行。**唯一映射表**：导入拒绝文案与存量重推共用这一份。认不出 → 'unknown'（读不懂不等于文本）。
 *  模块私有（矩阵 impl 锚只要求符号在场）。 */
const CONTENT_KIND_OF: Record<number, SourceContentKind> = {
  0: 'text',
  [-1]: 'text',
  1: 'audio',
  2: 'image',
  3: 'file',
}

/** bookSourceType 原始值 → 内容形态。**认得出才算数**：0/-1/缺省=文本，1/2/3=音频/图片/文件，其余 unknown。
 *  `typeof` 那道闸必需：数值键会强转，`CONTENT_KIND_OF['0']` 竟返回 'text'。导入预检与存量重推共用此单点。 */
export function kindOfSourceValue(v: unknown): SourceContentKind {
  if (v === undefined || v === null) return 'text'
  return typeof v === 'number' ? (CONTENT_KIND_OF[v] ?? 'unknown') : 'unknown'
}

/** raw.bookSourceType → 内容形态（quiet 版，供存量重推）：缺省/0/-1 → 'text'，其余按映射或 'unknown'；
 *  已被误标成文本入库的条目在此收敛；raw 不是对象 → undefined（别动）。 */
export function contentTypeOfRaw(raw: unknown): SourceContentKind | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  return kindOfSourceValue((raw as Record<string, unknown>).bookSourceType)
}

/** raw → 单个模型字段的派生值：与 `normalizeSource` 共用**同一份**展平实现，只是不跑准入（补推不许拒掉存量源）。
 *  返回：非空串 / null（派生到空）/ undefined（raw 不是对象，调用方别动）。新增需存量收敛的字段**只加调用点**，
 *  不再写第二个读 raw 的函数（第二份解释会与导入侧口径不同、补推恒覆盖 → 把正确值改写落盘）。 */
export function deriveRuleField(raw: unknown, field: string): string | null | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const r = isNativeSource(raw)
    ? flattenNative(raw as Record<string, unknown>, [])
    : flattenDialect(raw as Record<string, unknown>, [])
  const v = r[field]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** raw.bookUrlPattern（书源格式的**顶层**字段，不在任何 rule 对象里）：存量重推口——旧数据的 rules 没这个键，
 *  不重推则嗅探对老源永不生效。raw 非对象 → undefined（不动）；空白 → null。 */
export function rawRulePattern(raw: unknown): string | null | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const v = (raw as Record<string, unknown>).bookUrlPattern
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

/** 存量重推用的四个模型键：**模式 `missing` 的字段就是这份名单**（表是唯一登记处），容器与子字段名取自
 *  同一行的 legado 路径——平铺方言写在 raw 顶层，对象/Native 方言住在容器里。 */
const BOOK_META_KEYS = RULE_FIELD_SPECS.flatMap((s) =>
  s.rehydrate === 'missing' ? [{ container: s.legadoObject, nested: s.legadoKey, model: s.model }] : [],
)

/** raw 的分类 / 字数四项（存量重推口）：分类与字数只从 `rules` 取值，存量的 rules 可能没这四个键 → 老库永远
 *  null，这个读口补那一格。读口复用导入时的同一套材料：容器走 `ruleContainer`，容器与键名取自字段表的
 *  legado 路径，Native 的裸选择器补隐式 `@text`（`withImplicitText`，与 flattenNative 同口径）。raw 非对象 → undefined。 */
export function rawBookMetaFields(raw: unknown): Record<string, string | null> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const native = isNativeSource(raw)
  const out: Record<string, string | null> = {}
  for (const { container, nested, model } of BOOK_META_KEYS) {
    const box = ruleContainer(r[container])
    const inBox = 'obj' in box ? box.obj[nested] : undefined
    const v = typeof inBox === 'string' ? inBox : typeof r[model] === 'string' ? r[model] : undefined
    const trimmed = v === undefined || v.trim() === '' ? null : v
    out[model] = trimmed !== null && native ? withImplicitText(trimmed) : trimmed
  }
  return out
}

/** 发现面键：表里 `vacant` 档的模型键 + 分类入口数组（`ruleExploreKinds` 是数组不进表——ADR-0044）。
 *  键集由表派生；表改档，本类型与 `rawExploreFields` 的返回对象一起变。 */
type ExploreField = RuleFieldsOf<'vacant'> | 'ruleExploreKinds'

/** 原生 `ruleFind` → 发现面取值（导入侧 `flattenNative` 与存量侧 `rawExploreFields` 跑同一份 flatten，不会分叉）。
 *  只交材料、不产留痕——`sawChildren` 回给调用方点名（导入与补推的留痕渠道不同）。口径：整套覆盖的启用
 *  只看闸行 native 子字段非空（`EXPLORE_GATE_SUBS`；逐字段回落会读成半套）、kinds 去空白后非空、children 非空要报。 */
/** 发现面字符串键 = 表里模式 `vacant` 的字段（`ruleExploreKinds` 是数组，另落）。 */
type ExploreStringField = Exclude<ExploreField, 'ruleExploreKinds'>
const EXPLORE_STRING_MODELS: readonly ExploreStringField[] = VACANT_RULE_FIELDS

export function rawExploreFields(raw: unknown): Pick<NormalizedRules, ExploreField> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const view = isNativeSource(raw)
    ? flattenNative(raw as Record<string, unknown>, [])
    : flattenDialect(raw as Record<string, unknown>, [])
  const vacantNulls = Object.fromEntries(EXPLORE_STRING_MODELS.map((model) => [model, null])) as Record<
    ExploreStringField,
    string | null
  >
  const out: Pick<NormalizedRules, ExploreField> = { ruleExploreKinds: [], ...vacantNulls }
  for (const k of Object.keys(out) as ExploreField[]) {
    const got = view[k]
    if (k === 'ruleExploreKinds') {
      // 键恒落一个数组：脏形状（非数组）留在这一格里由调用方那一步收敛，不在此处冒充分类
      if (Array.isArray(got)) out.ruleExploreKinds = got as NormalizedRules['ruleExploreKinds']
    } else if (typeof got === 'string' && got.length > 0) {
      ;(out as unknown as Record<string, string>)[k] = got
    }
  }
  return out
}

/** 发现开关（书源格式的 `enabledExplore`）：**只有显式 false 才算关**。缺省是开——原生方言的 raw 根本没这个键，
 *  「没写」不等于「关掉」；raw 不是对象同样返回 true（读不动就不据此把源藏起来）。 */
export function rawExploreEnabled(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return true
  return (raw as Record<string, unknown>).enabledExplore !== false
}

/** 规则容器的三态解析结果：拿到对象 / 明确缺席（静默）/ 看着像容器但读不出来（点名）。 */
type Container = { obj: Record<string, unknown> } | { absent: true } | { unreadable: string }
/**
 * 规则容器解析（书源格式里**每一个** rule 对象都允许 JSON 对象或一段 JSON **字符串**——公开分享里常这么存；
 * 对非对象容器直接 continue 会让规则全丢，表现成「缺正文规则」，读起来像源坏了而不是格式没接）。
 * 判定边界刻意收窄：只有**以 `{` 开头**的字符串才是容器候选——`ruleContent` 还有平铺形态（值就是规则串），
 * 不以 `{` 开头的串照旧当规则用；`"null"` 与非串非对象按缺席静默。解析不出对象 → `unreadable`（原文截断点名），
 * 不拿坏 JSON 冒充规则串；展平后还必须 `delete` 该键，否则坏串会以规则串身份活到求值期。
 */
function ruleContainer(v: unknown): Container {
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) return { obj: v as Record<string, unknown> }
  if (typeof v !== 'string') return { absent: true }
  const t = v.trim()
  if (!t.startsWith('{')) return { absent: true }
  try {
    const p = JSON.parse(t) as unknown
    if (p !== null && typeof p === 'object' && !Array.isArray(p)) return { obj: p as Record<string, unknown> }
  } catch {
    /* 落到下面的 unreadable */
  }
  return { unreadable: t.slice(0, 60) }
}

/** 一次导入里每块容器只解析一遍（方言映射 / replaceRegex / ruleExplore 三处都要看它）。`containers` 是字段表的投影
 *  （四个通用容器 + `ruleExplore` 具名特例），表加一个新容器的行，这里自动跟着多一块。 */
function ruleContainers(
  raw: Record<string, unknown>,
  warnings: NormalizeIssue[],
  containers: readonly string[],
): Record<string, Record<string, unknown> | undefined> {
  const out: Record<string, Record<string, unknown> | undefined> = {}
  for (const field of containers) {
    const c = ruleContainer(raw[field])
    if ('obj' in c) out[field] = c.obj
    else {
      out[field] = undefined
      if ('unreadable' in c) {
        warnings.push({
          field,
          message: `看着像字符串化的规则容器但读不出对象（不是合法 JSON 或不是对象），整块按缺席处理：${c.unreadable}`,
        })
      }
    }
  }
  return out
}

/** 合并视图这一格是否**已带可用的分类入口**（平铺 raw 自己写了非空数组）——「平铺优先」在数组键上的读法：
 *  判到条目级（脏数组与「没写」同一种值，由派生值接管；条目级的尺住 `explore-url.usableKind`，本函数只加「每条都过」）。 */
function isArrayOfKinds(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.every((e) => usableKind(e) !== null)
}

/**
 * 对象方言展平：规则容器（表的投影——四个通用容器 + `ruleExplore` 具名特例）为对象或字符串化 JSON 时，
 * 把已映射子字段填进合并视图的目标位（平铺字段已占的位不覆盖——平铺优先）。未映射且非空的子字段、
 * ruleExplore 里没被消费的子字段都并进同一处 warning（同一类留痕全仓只开一条）。
 * ruleContent.replaceRegex 追加 `##regex##` 净化尾（语义：匹配替换为空串）。
 * `fieldSpecs` 导出只为钉子：给一张合成的表行集就能证明「表加一行 ⇒ 新容器下的字段也展平」。
 */
export function flattenDialect(
  raw: Record<string, unknown>,
  warnings: NormalizeIssue[],
  fieldSpecs: readonly RuleFieldSpec[] = RULE_FIELD_SPECS,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  // 容器集合与子字段映射同从这批表行派生：映射的键就是通用容器，外加 ruleExplore 具名特例
  const dialectMap = dialectMapOf(fieldSpecs)
  const containers = ruleContainers(raw, warnings, legadoContainersOf(dialectMap))
  const setIfVacant = (field: string, value: unknown): void => {
    const cur = out[field]
    const occupied = typeof cur === 'string' && cur.length > 0
    if (!occupied && typeof value === 'string' && value.length > 0) out[field] = value
  }
  const unsupported: string[] = []
  for (const [objField, mapping] of Object.entries(dialectMap)) {
    const obj = containers[objField]
    // 字符串形态的容器值住这一键：它是容器原文不是平铺规则，不清掉会挡住 setIfVacant、甚至把整段 JSON 当规则串；
    // 读不出的坏串同清（坏 JSON 冒充规则串）。两半的另一半见 ruleContainer。
    if (typeof raw[objField] === 'string' && raw[objField].trim().startsWith('{')) Reflect.deleteProperty(out, objField)
    if (obj === undefined) continue
    for (const [sub, v] of Object.entries(obj)) {
      const field = mapping[sub]
      if (field !== undefined) {
        if (typeof v === 'string' && v.length > 0) setIfVacant(field, v)
      } else if (typeof v === 'string' && v.length > 0) {
        unsupported.push(`${objField}.${sub}`) // 非空才点名（书源导出空字段一大片，全列是噪音）
      }
    }
  }
  // checkKeyWord → 探针关键词：含 `http`/`::`/`++`/`--` 的值弃用回默认（与调试输入语法冲突）。
  if (typeof out.probeKeyword === 'string' && /http|::|\+\+|--/.test(out.probeKeyword)) {
    delete out.probeKeyword
  }
  // replaceRegex：仅当正文规则来自容器 content 时追加（对象或字符串化 JSON；纯字符串平铺不在此列）；
  // 拼串归 grammar.appendTail（round-trip 自校验，越界当场 warning）
  const contentObj = containers.ruleContent
  if (contentObj !== undefined) {
    const rr = contentObj.replaceRegex
    if (typeof rr === 'string' && rr.length > 0 && typeof out.ruleContent === 'string') {
      const t = appendTail(out.ruleContent, rr, '')
      if (t.warning !== null) warnings.push({ field: 'ruleContent.replaceRegex', message: t.warning })
      out.ruleContent = t.rule
    }
  }
  // ruleExplore：判据只看闸行（`EXPLORE_GATE_SUBS` 的 legado 子字段），子字段名与目标模型由表派生；
  // 为什么不逐字段回落住 `bridge.hitRuleOf`。这块里未被消费的**非空**子字段并入上面那圈 unsupported 点名。
  const explore = containers.ruleExplore
  if (explore !== undefined) {
    const wholeSet = wholeSetEnabled(explore[EXPLORE_GATE_SUBS.legado])
    if (wholeSet) {
      for (const [sub, field] of Object.entries(EXPLORE_LEGADO_SUBS)) setIfVacant(field, explore[sub])
    }
    // 未启用的那档整块一条都不被消费，故同样逐条点名（判据与上面那圈同一把尺：非空串才报）
    for (const [sub, v] of Object.entries(explore)) {
      const consumed = wholeSet && sub in EXPLORE_LEGADO_SUBS
      if (!consumed && typeof v === 'string' && v.length > 0) unsupported.push(`ruleExplore.${sub}`)
    }
  }
  // exploreUrl → 分类入口（唯一实现住 services/sources/explore-url.ts）。js 档与读不出的形状都**如实为空 + 点名**：
  // 静默给空等于把「没接」写成「这源没分类」；那两条文案只答 exploreUrl 这一档（平铺自带入口时书城照样有入口）。
  const parsed = parseExploreKinds(out.exploreUrl)
  // 平铺优先也管这一格：raw 顶层自带分类入口、exploreUrl 却缺席或读不出的平铺源，被派生值无条件覆盖就是**静默清空**。
  // 在场是非空数组才让位；脏形状照旧被派生值接管，收敛成数组在 normalizeSource 落位处。
  if (!isArrayOfKinds(out.ruleExploreKinds)) out.ruleExploreKinds = parsed.kinds
  if (parsed.form === 'js') {
    warnings.push({
      field: 'exploreUrl',
      message: '发现入口是脚本形态（@js:/<js>），本仓不执行脚本，该源在书城无分类入口',
    })
  } else if (parsed.form === 'unknown') {
    warnings.push({
      field: 'exploreUrl',
      message: '发现入口读不出任何可用分类（声明的形状读不出条目，或形状本身认不出），该源在书城无分类入口',
    })
  }
  if (unsupported.length > 0) {
    warnings.push({ field: '(未支持子字段)', message: `已忽略不支持的子字段：${unsupported.join('、')}` })
  }
  return out
}

export function normalizeSearchUrl(v: unknown, warnings: NormalizeIssue[]): string | null {
  if (typeof v === 'string' && v.length > 0) return v
  if (v !== undefined && v !== null) {
    warnings.push({ field: 'searchUrl', message: 'v1 仅支持字符串 URL 模板，此源搜索不可用' })
  }
  return null
}

export function normalizeHeader(v: unknown, warnings: NormalizeIssue[]): Record<string, string> | null {
  if (v == null) return null
  const obj = parseObjectJson(v)
  if (obj === undefined) {
    warnings.push({ field: 'header', message: 'header 不是合法 JSON（严格与单引号两种都不行），已忽略' })
    return null
  }
  return stringTableOf(obj)
}
