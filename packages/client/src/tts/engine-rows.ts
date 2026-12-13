import {
  BROWSER_TTS_ENGINE_ID,
  CORDIS_TTS_ENGINE_ID,
  HOST_TTS_SERVICE_ID,
  TTS_RESERVED_ID_PREFIX,
} from '@dsh-novel/shared/wire.js'
import type { HostSpeechHealth, TtsEnginePublic, TtsEngineTier, TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import type { Translate } from '../copy/index.js'

/** 已适配的语音插件：包名、小说侧适配上限、管理面分组与显示名。**这张表是品牌事实的唯一住处**；
 *  当前档位不读 `max`，只读 sources 的 profile（README「按源真实能力位判定，不按品牌硬编码」）。 */
export const speechPackages = [
  {
    id: HOST_TTS_SERVICE_ID,
    name: '@deepseek-ai/dsh-text-to-speech',
    max: 'T1',
    group: 'host',
    label: 'tts.engine.host',
  },
  { id: CORDIS_TTS_ENGINE_ID, name: 'dsh-xiaomi-tts', max: 'T2', group: 'plugins', label: 'tts.engine.cordis' },
] as const
export type SpeechPackage = (typeof speechPackages)[number]
export const groups = ['basic', 'host', 'plugins', 'http'] as const
/** 按 id 认已适配的包：列表分组、补行与显示名同读这一张表。 */
const packageOf = new Map<string, SpeechPackage>(speechPackages.map((pkg) => [pkg.id, pkg]))
export function groupOf(row: EngineRow): (typeof groups)[number] {
  if (row.kind === 'http') return 'http'
  return packageOf.get(row.id)?.group ?? 'basic'
}

/** 列表行 = 源清单的一行 + （仅 http）注册表投影。`engine` 缺席的内置/浏览器/cordis 行不可写。
 *  `available` 是**客户端**的呈现位：清单只列此刻可用的源，所以清单行一律 true；false 的两种来路
 *  都由本文件合成。`host` 只挂在宿主服务那一枚合成行上：缺席与未就绪是两件事，文案按健康读数分叉。 */
export interface EngineRow {
  id: string
  kind: TtsSourceInfo['kind']
  available: boolean
  pkg?: SpeechPackage
  tier?: TtsEngineTier
  name?: string
  engine?: TtsEnginePublic
  host?: HostSpeechHealth
}

/** 清单的**就绪读数**：最后一次读成功的源行 + 订阅投影。刷新失败只加错误横幅，不清已就绪的清单。 */
export interface ListState {
  rows: EngineRow[]
  engines: TtsEnginePublic[]
}

/**
 * 源清单 + 订阅投影 + 宿主服务健康 → 列表行。以源清单为骨架：订阅行按 id 补到对应 http 源上；
 * 清单漏报但注册表确有的订阅按 http 行补在尾部——能编辑的资产不能因清单漏报而在管理面隐身。
 * cordis 不在清单时合成最后一行灰显，文案按健康读数分叉。
 */
export function rowsOf(
  sources: readonly TtsSourceInfo[],
  engines: readonly TtsEnginePublic[],
  hostSpeech: HostSpeechHealth,
  sourceHealth?: Readonly<Record<string, HostSpeechHealth>>,
): EngineRow[] {
  const byId = new Map(engines.map((engine) => [engine.id, engine] as const))
  const rows = sources.map((source): EngineRow => {
    // 只有注册表（http）源吃订阅投影：内置 / 浏览器 / cordis 的身份归服务端，不挂写入口。
    const engine = source.kind === 'http' ? byId.get(source.id) : undefined
    return {
      id: source.id,
      kind: source.kind,
      available: true,
      ...(source.profile === undefined ? {} : { tier: source.profile.tier }),
      ...(source.name === undefined ? {} : { name: source.name }),
      ...(engine === undefined ? {} : { engine }),
    }
  })
  const seen = new Set(rows.map((row) => row.id))
  for (const engine of engines) {
    if (seen.has(engine.id)) continue
    // 清单漏报但注册表确有的订阅：按**不可用**行补在尾部——但「此刻可用」只有源清单能断言。
    rows.push({ id: engine.id, kind: 'http', available: false, engine })
  }
  for (const pkg of speechPackages) {
    // 每行自己的健康读数：`hostSpeech` 只是 cordis 源那一格的历史入口，其余自有源走 `sourceHealth`。
    const health = sourceHealth?.[pkg.id] ?? (pkg.id === CORDIS_TTS_ENGINE_ID ? hostSpeech : undefined)
    const row = rows.find((r) => r.id === pkg.id)
    if (row) row.pkg = pkg
    else
      rows.push({
        id: pkg.id,
        pkg,
        available: false,
        kind: pkg.id === CORDIS_TTS_ENGINE_ID ? ('cordis' as const) : ('service' as const),
        ...(health === undefined ? {} : { host: health }),
      })
  }
  return rows
}

/** 源显示名的唯一判据：插件自有源按 kind 取词，订阅源的名字是订阅数据本身；管理面与下拉共读。 */
export function sourceLabel(t: Translate, source: { kind: TtsSourceInfo['kind']; id: string; name?: string }): string {
  switch (source.kind) {
    case 'service': {
      const pkg = packageOf.get(source.id)
      return pkg ? t(pkg.label) : (source.name ?? source.id)
    }
    case 'builtin':
      return t('tts.engine.builtin')
    case 'browser':
      return t('tts.engine.browser')
    case 'cordis':
      return t('tts.engine.cordis')
    case 'http':
      return source.name ?? source.id
  }
}

/** 引擎 id 的 kind 判据：给「清单还没到 / 现值已不在清单」这一档认身份用。四支自有源（内置 / 浏览器 / 宿主服务 / cordis 插件）的身份字面量
 *  都住 `shared/wire.ts`；内置按**保留前缀**判而不是按缺省 id 那一枚。 */
export function engineKindOf(id: string): TtsSourceInfo['kind'] {
  if (id === HOST_TTS_SERVICE_ID) return 'service'
  if (id.startsWith(TTS_RESERVED_ID_PREFIX)) return 'builtin'
  if (id === BROWSER_TTS_ENGINE_ID) return 'browser'
  if (id === CORDIS_TTS_ENGINE_ID) return 'cordis'
  return 'http'
}

/** 引擎显示名的唯一判据：**清单外的现值**也走这里；只有订阅 id 才回落原始 id。 */
export function engineLabelOf(t: Translate, id: string): string {
  return sourceLabel(t, { kind: engineKindOf(id), id })
}

/** 列表行的显示名：订阅行可能只带注册表投影（清单漏报那一支），名字从那儿补。 */
export function labelOf(t: Translate, row: EngineRow): string {
  const name = row.name ?? row.engine?.name
  return sourceLabel(t, { kind: row.kind, id: row.id, ...(name === undefined ? {} : { name }) })
}

/** 行首状态徽标的唯一判据：可用 / 未检测到 / 未就绪。「装了没配」与「没装」不折叠成同一句。 */
export function statusLabelOf(t: Translate, row: EngineRow): string {
  if (row.available) return t('tts.engines.status.available')
  if (row.host?.state === 'not-ready') return t('tts.engines.status.notReady')
  return t('tts.engines.status.unavailable')
}

/** 凭据状态位（永不读值）：无记录 / 未配置 / 已配置。TTS 没有登录面，不存在「已过期」这一档。 */
export function authLabelOf(t: Translate, engine: TtsEnginePublic | undefined): string {
  if (engine === undefined) return t('tts.engines.auth.unknown')
  if (!engine.hasAuth) return t('tts.engines.auth.none')
  return t('tts.engines.auth.configured')
}

export function descOf(t: Translate, row: EngineRow): string {
  switch (row.kind) {
    case 'service':
      // 未就绪时把宿主给的原因带上（那格数据不译）：只写「未就绪」等于让用户自己猜要配什么。
      if (row.host?.state === 'not-ready') {
        return row.host.reason === undefined
          ? t('tts.engines.desc.serviceNotReady')
          : t('tts.engines.desc.serviceNotReadyReason', { reason: row.host.reason })
      }
      return row.pkg?.name ?? row.id
    case 'builtin':
      return t('tts.engines.desc.builtin')
    case 'browser':
      return t('tts.engines.desc.browser')
    case 'cordis':
      // 三分：在场可用 / 未安装 / 装了但没配好（后者带服务方的原因码，那格数据不译）
      if (row.available) return ''
      if (row.host?.state === 'not-ready') {
        return row.host.reason === undefined
          ? t('tts.engines.desc.cordisNotReady')
          : t('tts.engines.desc.cordisNotReadyReason', { reason: row.host.reason })
      }
      return ''
    case 'http':
      return t('tts.engines.desc.http', { id: row.id, auth: authLabelOf(t, row.engine) })
  }
}

/** 导出剥凭据的键集：复数 `headers` 与 `auth` 是凭据；单数 `header` 是订阅的静态请求头，保留。 */
const CREDENTIAL_KEYS = new Set(['auth', 'cookies', 'headers', 'loginInfo'])

/** 递归剥凭据：投影本来就干净，这里仍自己剥一遍——导出不依赖「服务端一定记得剥」。 */
function stripCredentials(value: unknown): unknown {
  const list = Array.isArray(value) ? value : null
  if (list !== null) return list.map((item) => stripCredentials(item))
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(record)) {
    if (CREDENTIAL_KEYS.has(key)) continue
    out[key] = stripCredentials(inner)
  }
  return out
}

/** 导出 JSON：公共投影 + 剥凭据。纯函数，测试与实际导出走同一条。 */
export function exportJsonOf(engines: readonly TtsEnginePublic[]): string {
  return JSON.stringify(stripCredentials(engines), null, 2)
}

/** 粘贴 JSON 会被写成「更新」的那几条：导入按条目自带的显式 id 认身份，这里也只认显式 id。
 *  返回命中的既有 id（去重、按首次出现次序），给导入前那条确认用：服务端 upsert 对可编辑文本位是
 *  整体替换，一次粘贴就能静默清掉盘上那几格。JSON 解不开 / 形状不对时返回空表——解析失败归服务端回执。 */
export function overwriteIdsOf(json: string, engines: readonly TtsEnginePublic[]): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch {
    return []
  }
  if (parsed === null || typeof parsed !== 'object') return []
  const existing = new Set(engines.map((engine) => engine.id))
  const hits = new Set<string>()
  for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const id = rawIdOf(raw as Record<string, unknown>)
    if (id !== '' && existing.has(id)) hits.add(id)
  }
  return [...hits]
}

/** 导入条目的显式 id：字符串 trim / 有限数转字符串，其余按缺席。 */
function rawIdOf(raw: Record<string, unknown>): string {
  const value = raw.id
  if (typeof value === 'string') return value.trim()
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}
