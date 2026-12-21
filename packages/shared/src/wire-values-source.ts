/** 书源/探针/后台任务的值形状：身份、状态、能力表与导入回执。 */
// ── 身份与状态枚举（sources.json 持久化与 wire 共用；services/types.ts 反向 re-export）────

/** 书源状态五态（顺序即展示序，`SOURCE_STATUSES` 不是全局优先级判据）：未验证 → 探针中 → 待复核 → 可用 → 坏源。
 *  **值集单点**：`SourceStatus` 由它派生；持久化形状、wire 投影与客户端过滤维都读这一份。
 *  `probing` 是持久化的瞬态（加载期归一为 `review`）；`review` = 复核退避中（`probeReview` 记排期）。 */
export const SOURCE_STATUSES = ['unverified', 'probing', 'review', 'verified', 'broken'] as const
export type SourceStatus = (typeof SOURCE_STATUSES)[number]

/** 书源内容形态（bookSourceType：0/-1/缺省=文本，1=音频，2=图片，3=文件）。`unknown` = 编码读不懂，不是第五种
 *  媒介：读不懂不等于文本，一律不进参与集（判定单点 `services/sources/participation.ts` 的 `participates`），也不写 `status`
 *  （探针按搜索面重判，用状态承载会被洗白）。当前只支持文本源；存量误标由注册表 load 按 raw 收敛。 */
export type SourceContentKind = 'text' | 'image' | 'audio' | 'file' | 'unknown'

/** 探针失败原因：引擎三类 + 抓取两类 + 规则缺失；'Error' 为兜底（出现即分类漏了） */
export type ProbeErrorCode =
  | 'UnsupportedRuleError'
  | 'RuleEvalError'
  | 'JsSandboxError'
  | 'FetchError'
  | 'DecodeError'
  | 'RuleMissing'
  | 'Error'

/** 探针失败归因两档：规则/站点类才判源坏；网络类（含未知 `Error` 兜底）进待复核——
 *  网络抖动不许把源写成永久坏源，这是「分类兜底只许更保守」的落点。 */
export type ProbeErrorKind = 'rule' | 'network'

/** 失败码 → 归因的**唯一投影**：`Record<ProbeErrorCode, …>` 逼全表可枚举（缺一码 tsc 红，加一码要表态）。
 *  状态分档（`services/sources/probe.ts` 的迁移表）只读这一份，别处不许再推一次 verdict→status。 */
export const PROBE_ERROR_KINDS: Record<ProbeErrorCode, ProbeErrorKind> = {
  UnsupportedRuleError: 'rule',
  RuleEvalError: 'rule',
  JsSandboxError: 'rule',
  RuleMissing: 'rule',
  FetchError: 'network',
  DecodeError: 'network',
  Error: 'network',
}

/** 本地书（TXT/EPUB）的保留源 id——跨半契约常量的唯一主人：client 与测试直接 import，服务半 re-export；改名只改这一行。 */
export const LOCAL_SOURCE_ID = '__local__'

// ── 书源面 ──────────────────────────────────────────────────────────────

/** 书源能力表的三个高危授权位（`cpuMs`/`memoryMb` 是预算、`filesystem` 恒 `none`）：判据与默认值住
 *  `services/sources/capabilities.ts`，这里只定跨半形状。 */
export type SourceNetCapability = 'public' | 'private'
export type SourceCookieCapability = 'site' | 'none'
export interface SourceCapabilities {
  /** 出站目的地：`public` 只许公网，`private` 额外许私网/本机（局域网源、NAS） */
  net: SourceNetCapability
  /** 脚本可读的 Cookie 面：`site` 同站可见，`none` 脚本读不到传输层 jar */
  cookie: SourceCookieCapability
  /** 是否允许该源启动真浏览器（缺省拒绝：不启动、不出站） */
  webview: boolean
  /** 单次源操作的 JS 预算（毫秒）：表里的默认值必须与 `DEFAULT_JS_BUDGET_MS` 同一读数 */
  cpuMs: number
  /** 源运行时 worker 的 V8 堆预算（MB）；不管外部内存，残余见 ADR */
  memoryMb: number
  /** 文件系统能力：能力表里唯一拒绝且不可授予的一格 */
  filesystem: 'none'
}

/** 可写授权位的键集：`filesystem` 恒 `none`、预算不随普通授权一起放开。读口/构造器/客户端同用一份。 */
export const CAPABILITY_PATCH_KEYS = ['net', 'cookie', 'webview'] as const
export type SourceCapabilityPatch = Partial<Pick<SourceCapabilities, (typeof CAPABILITY_PATCH_KEYS)[number]>>

/** 书源对外投影（`SourceRegistry.toPublic`）：绝不含 raw / rules / auth——凭据与原文只落盘。 */
export interface SourcePublic {
  id: string
  name: string
  baseUrl: string
  enabled: boolean
  /** 是否参与 AI 搜索工具的聚合搜索；与 `enabled` 正交（停用 ⇔ 两种搜索都不参与） */
  aiSearch: boolean
  groups: string[]
  /** 内容形态（legado bookSourceType）：非文本源在本插件属异常 */
  type: SourceContentKind
  status: SourceStatus
  statusDetail?: string
  importedAt: number
  lastProbedAt?: number
  hasHeader: boolean
  hasAuth: boolean
  authExpired: boolean
  /** 源是否声明 loginUrl（派生自 `rules.loginUrl` 非空，与门面 `loginPlan` 同一判据）；UI 据此分支，不靠错误文案猜。 */
  hasLoginUrl: boolean
  /** loginUi 里可渲染的行（text/password/button；@js: 与 webView 形态不投影，UI 回退 cookie 录入）。 */
  loginUi?: LoginUiField[]
  /** 该源的能力表（只读投影）：写口只走 `POST sources/:id/capabilities`。 */
  capabilities: SourceCapabilities
}

export interface LoginUiText {
  /** 同时是 loginInfo 的键与界面标签（书源格式里 `loginUi` 每一行的 `name` 字段） */
  name: string
  type: 'text' | 'password'
  default?: string
}

export interface LoginUiButton {
  /** 按钮标签；动作由服务端按 `loginUi` 里同名的那一行查，客户端只回传名字、不持脚本 */
  name: string
  type: 'button'
}

export type LoginUiField = LoginUiText | LoginUiButton

/** 探针结论（search 面）：verified/broken 口径 + 段级原因透出 */
export interface ProbeResult {
  ok: boolean
  itemCount: number
  firstTitle: string | null
  error?: { code: ProbeErrorCode; message: string }
  probedAt: number
}

/** 单源探针回执：verdict + 服务端落定状态；`status: null` = 探针在途源被替换，结论不适用。 */
export interface SourceProbeReply extends ProbeResult {
  status: SourceStatus | null
}

/** 后台任务明细条目（failed/warning/dup/replaced） */
export interface JobIssue {
  name: string
  kind: 'failed' | 'warning' | 'dup' | 'replaced'
  detail: string
}

/** 后台任务状态（单任务槽：运行中互斥、结果保留到下一任务开始；任务态只在内存） */
export type JobState = JobProgress & {
  id: string
  kind: 'import' | 'batch-probe'
  total: number
  done: number
  /** 已受理停止（协作式）：在跑的那一格走完并落盘后结算；运行卡据此说「正在停止」并收起停止钮。 */
  stopRequested: boolean
  /** 终态由用户停止（停止不是失败）：`phase='failed'` 但界面说「已停止」而非报错。 */
  cancelled: boolean
  /** 本轮处置读数（wire 单点，客户端直接读、不从明细数）：`review` 只由「落定状态 = review」与
   *  「复核退避未到/已停排期而跳过」两格累加；`verified` 沿用结论与源不存在不进 `review`，留在
   *  `done − ok − failed − review` 的未归类余量里；探针抛错（abort 回退）按既有口径计 `failed`。 */
  counts: { ok: number; failed: number; dupSkipped: number; replaced: number; review: number }
  /** 明细截断 200 条（计数字段不受影响） */
  issues: JobIssue[]
  fileErrors: Array<{ file: string; error: string }>
  startedAt: number
}

export type JobProgress =
  | { phase: 'running'; finishedAt?: never; error?: never }
  | { phase: 'done'; finishedAt: number; error?: string }
  | { phase: 'failed'; finishedAt: number; error?: string }
