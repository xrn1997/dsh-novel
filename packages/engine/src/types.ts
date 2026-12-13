import type { Cheerio, CheerioAPI } from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { SourceSession } from './session.js'

export type Facet = 'search' | 'detail' | 'toc' | 'content' | 'explore' | 'rule'

/** 取值用途：同一条规则串在两种用途下链尾未知词语义不同——value 当 **HTML 属性名**，list 按 **CSS** 求值。
 *  调用方显式声明；缺省 'list'。 */
export type RuleUsage = 'value' | 'list'

export type EngineValue =
  | { kind: 'miss'; detail: string }
  | { kind: 'value'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'nodes'; nodes: Cheerio<AnyNode> }
  | { kind: 'matches'; rows: string[][] }
export interface SegmentLoc {
  segmentIndex: number
  segmentRaw: string
}

/** 活节点位置：条目（列表规则命中的节点）在**原文档**里的定位——`docHtml` 是那一页的原文，
 *  `path` 是从 Document 的 children 起逐层取的下标。条目求值时会变成脱离文档的片段，父与兄弟
 *  只能靠它回到原文档里找（矩阵 `h-jsoup-live-node-navigation`）。 */
export interface LiveNode {
  docHtml: string
  path: number[]
}

/** 预解析文档句柄：**懒解析 + 自带原文**。构造不解析，首次 `api()` 才 `loadHtml`（纯 JSONPath / 纯 JS
 *  规则因此一次都不解析）；同柄内复用。`html` 是失效键——引擎只在它与 `EvalContext.html` 同串时才用
 *  这棵树，派生上下文换了片段不会读到上一份 DOM。 */
export interface DomHandle {
  readonly html: string
  api(): CheerioAPI
}

export interface EvalContext {
  html?: string
  /** 同片段多条字段规则共用一棵 DOM 的装配缝（服务层 `subEval` 按片段缓存句柄）。句柄自带原文，
   *  与 `html` 不同串时引擎按 `html` 重解析——失效判据只有 `$()` 一处，调用点不用记得清。 */
  dom?: DomHandle | undefined
  /** 当前 `html` 片段是活节点时的原文档定位（缺省 = 普通片段，没有节点导航能力）。 */
  live?: LiveNode
  json?: unknown
  baseUrl?: string
  source?: string
  /** 源实体字段 `bookSourceComment`：输入里有把**解密脚本**存在这里、用插值读 `source.bookSourceComment` 再
   *  执行的形态，漏掉时脚本拿到 undefined、静默不映射。 */
  sourceComment?: string
  sourceName?: string
  /** 源实体字段 `loginUrl`（部分源脚本通过 `eval(String(source.loginUrl))` 复用登录脚本定义的函数）。 */
  sourceLoginUrl?: string
  vars?: Record<string, string>
  /** 变量链的 **ruleData/book/chapter 层**（跨调用、按 source / book / chapter 隔离、不落盘；由沙箱从
   *  `SourceSession.ruleVars` 按 chapter → book → ruleData 顺序接线）。 */
  ruleVar?: (key: string) => string | undefined
  /** `java.put` / `@put` 的跨调用写口（落入当前最窄激活作用域：chapter / book / source ruleData）。 */
  putRuleVar?: (key: string, value: string) => void
  /** 变量链的 **source 层**（跨门面调用、按源隔离；由沙箱从 `SourceSession` 接线）。读序
   *  vars→chapter→book→ruleData→source，每级空串继续下找。 */
  sourceVar?: (key: string) => string | undefined
  /** 当前请求规则 URL（插值并按请求 charset 编码后、绝对化前的规则串；GET query 可能已按 charset 重编码。
   *  供 `loginCheckJs` 的 `java.ruleUrl` 读取）。 */
  ruleUrl?: string
  /** `url,{…,"js":"…"}` 请求前钩子执行时的当前请求地址（脚本侧 `java.url`）。**只在钩子上下文给**——
   *  普通规则求值不给，脚本读到 undefined 是真话而不是编一个近似地址。 */
  requestUrl?: string
  /** 同一钩子的可变请求头表（脚本侧 `java.headerMap` 的宿主写口）：沙箱里 put/remove 经 `__hmap.*` 落到
   *  这个对象，钩子跑完后由 `SourceRequest` 合并回请求计划（键去重/大小写归并只在那一处做）。 */
  requestHeaders?: Record<string, string>
  /** `finalUrl` = 跟随重定向后的落地地址 */
  fetch?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<{ body: string; contentType?: string; finalUrl?: string }>
  /** 本仓**实际出站**的 User-Agent（惰性取，源规则可覆盖）——对浏览器内核 UA 是**近似**；未接线时桥点名
   *  抛错而不编一个值（矩阵 `h-java-webview-ua`）。 */
  userAgent?: () => string
  /** 二进制抓取（`java.downloadFile`）：返回**原始字节**——经字符集解码链的字符串会损坏 PNG。 */
  fetchRaw?: (url: string) => Promise<Uint8Array>
  /** `java.post` 的出站口（`services/engine-fetch.ts` 的 engineFetchPost——**同一个守门 fetcher**）。 */
  fetchPost?: (
    url: string,
    body: string,
    headers?: Record<string, string>,
  ) => Promise<{
    url: string
    body: string
    contentType?: string
    charset?: string
    statusCode: number
    headers: Record<string, string>
    cookies: Record<string, string>
  }>
  /** `java.head` 的出站口：HEAD + **不跟重定向**（脚本读 `res.headers()["location"]` 取直链）。 */
  fetchHead?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<{
    url: string
    statusCode: number
    headers: Record<string, string>
    cookies?: Record<string, string>
  }>
  /** `java.get(url, headers)` 的出站口：GET + **不跟重定向**，返回 `Connection.Response` 数据面。 */
  fetchGet?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<{
    url: string
    body: string
    contentType?: string
    charset?: string
    statusCode: number
    headers: Record<string, string>
    cookies: Record<string, string>
  }>
  /** `java.net.URL.openConnection` 的出站口：跟重定向、可 GET/POST，走同一个守门 fetcher，不开裸 socket。 */
  fetchConn?: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    url: string
    statusCode: number
    headers: Record<string, string>
    cookies: Record<string, string>
    body: Uint8Array
  }>
  jsTimeoutMs?: number
  /** 源能力表的 V8 堆预算（MB）；缺省 256。 */
  jsMemoryMb?: number
  /** 源级 jsLib：全局 JS 函数库——先于每段 @js 代码在同上下文执行（函数定义全局可见） */
  jsLib?: string
  /** 脚本可见的 `book` 变量（书籍身份：bookUrl/name/author…）——目录/正文面由服务层注入 */
  book?: Record<string, unknown>
  /** 脚本可见的 `chapter` 变量（章节身份：title/index/url/baseUrl）——正文面由服务层注入 */
  chapter?: Record<string, unknown>
  /** 登录面投影：source.getLoginInfoMap() 的条目；服务层未接线时缺省空表。 */
  loginInfo?: Record<string, string>
  /** 登录面投影：source.getLoginHeader() 的原始串；缺省空串。 */
  loginHeader?: string
  /** `@webjs:` 规则段：在真浏览器里执行代码并返回字符串（服务层经 WebViewRuntime 接线）。 */
  evalWebJs?: (code: string, baseUrl?: string) => Promise<string>
  /** 宿主设备 ID（androidId 的稳定替代；数据根 device-id 文件生成一次） */
  deviceId?: string
  /** `java.webView(url)` / `java.webView(html, url, js)`：真浏览器渲染与脚本执行（同步桥，worker SAB） */
  webView?: (url: string, opts?: { html?: string; webJs?: string }) => Promise<string>
  /** 源级状态会话（源变量/cookie 垫片/cache）；服务层可注入落盘实现。 */
  session?: SourceSession
  /** HTTP cookie jar 的脚本读口（`Packages…CookieManager` / `CookieStore`）——与请求自动回带同一张表。 */
  httpCookies?: {
    headerFor(url: string): string
    setCookie(url: string, raw: string): void
    removeSessionCookies(): void
  }
  /** AllInOne 行上下文（**只有**「按整页正则列出的条目」那条链路会带）：字段规则文本里的 `$n` 按本行取值
   *  （`$0` = 整段），在编译入口之前绑定。非 AllInOne 的条目没有行 → 缺席，规则原样解析。 */
  regexRow?: string[]
}

/** 脚本预算缺省（`EvalContext.jsTimeoutMs` 缺席时的回退）：与服务缺省 `DEFAULT_JS_BUDGET_MS` 同值，
 *  对齐由 tests/server/services/defaults.test.ts 钉住。 */
export const DEFAULT_JS_TIMEOUT_MS = 15_000

// ── 编译入口产物 AST ────────────────────────────────────────────────

export type IndexSpec =
  | { kind: 'all' }
  | { kind: 'index'; value: number }
  // 方括号索引区间（`[a:b[:c]]`）：**闭区间**，step 缺省按方向自动（from>to → -1）；负数从尾数。
  // `[-1:0]` = 整表倒序（`tag.div[-1:0]` 可在任意位置让列表反向）
  | { kind: 'range'; from: number; to: number; step?: number }
  // 多条目并集：点号/冒号形态 `.0:2` 与方括号形态 `[0,2]` 都收成它——两条路都是**逐个数字累进**集合，
  // 冒号不是区间符。取位按**插入序**，去重靠 Set、越界静默丢弃。
  | { kind: 'multi'; entries: IndexSpec[] }

/** `!` 排除条目：整数保持 `number`（既有冻结用例的 `exclude:[0,-1]` 不重取）；区间条目 = 方括号形态
 *  `[!a:b[:c]]`，与 `IndexSpec` 的 range 同口径（闭区间、step 缺省按方向、负数从尾数）。 */
export type ExcludeSpec = number | { kind: 'range'; from: number; to: number; step?: number }

export type Segment =
  | { kind: 'default'; mode: string; arg: string | null; index: IndexSpec | null; exclude?: ExcludeSpec[] }
  // css 段位置后缀（隐式 CSS 回落 `a.0`/`.odd.0`——选择器 + 取第 n 个；@css: 显式形态恒 null）
  | { kind: 'css'; selector: string; exclude?: ExcludeSpec[]; index?: IndexSpec | null }
  | { kind: 'jsonpath'; path: string }
  | { kind: 'xpath'; path: string }
  | { kind: 'allinone'; pattern: string; flags: string }
  | { kind: 'js'; code: string; form: 'at-js' | 'inline' }
  | { kind: 'put'; pairsRaw: string }
  | { kind: 'getvar'; name: string }
  // 模板字面段：URL/文本模板——`{{expr}}` 与 `{$.path}` 插值后整段产出 Value
  | { kind: 'literal'; raw: string }
  // AllInOne 行模板段（矩阵 a-allinone-group-zero）：整支是「行组引用模板」——值 = 用当前行把 `$n` 绑好后
  // 的原文（`$0` = 整段），**不再按规则解析**；没有行时给原文。
  | { kind: 'regexRow'; raw: string }

/** raws 与 segments 一一对应，供错误定位 */
export interface Branch {
  segments: Segment[]
  raws: string[]
}

export interface ReplaceStep {
  pattern: string
  flags: string
  replacement: string
}

/**
 * 片级尾的一片：**段序列 + 该片自己的替换尾**（顺序 = 片序）。规则里首个 `##` 之后出现 JS 区
 * （`<js>…</js>` / `@js:`）时，JS 区另起一片——它前面的替换尾先于它求值，不会再被吞进 pattern
 * （切分判据住 `grammar.splitRulePieces`）。多片规则才带 `ParsedRule.pieces`；单片规则该字段**真缺席**。
 */
export interface RulePiece {
  branches: Branch[]
  combinator: ParsedRule['combinator']
  reverse: boolean
  replaces: ReplaceStep[]
  onlyOne: boolean
}

export interface ParsedRule {
  branches: Branch[]
  /** 解析时的用途——js 段的 `result` 绑定形态按它决定（列表用途下前段零命中仍是空元素集） */
  usage: RuleUsage
  /** || → 'first'；&& → 'and'；%% → 'zip'；无连接符 → 'first' */
  combinator: 'first' | 'and' | 'zip'
  reverse: boolean
  replaces: ReplaceStep[]
  onlyOne: boolean
  /** 片级尾（仅多片规则在场）：根上的字段是**首片**字段，求值按片序进行。单片规则真缺席。 */
  pieces?: RulePiece[]
}
