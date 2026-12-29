/**
 * 摸鱼会话草稿的三项宿主新会话参数（Agent 预设 / 访问模式 / 模型）：宿主公开目录
 * （`remote.agentPresets` / `remote.permissionPresets` / `remote.models` / `remote.session`；旧宿主的模型目录
 * 仍在会话域的 `remote.session.modelCatalog`）的防御式读取、形状解析与显示名解析的唯一住处。
 *
 * 三份目录都按可缺席处理（旧代宿主 / 受限 Peer）：面缺席或首读失败＝该控件隐藏，模式刷新失败保留上次名册；
 * 形状认不出也只降级这一格，不猜、不炸面板（与工作区枚举面同一口径）。发射时的
 * 应用顺序与失败语义住 `draft.ts` 的 `submitMoyuDraft`。
 */
import type { Translate } from '../copy/index.js'
import type { MoyuHostPort, MoyuRemoteOutcome, MoyuSessionId } from './host.js'

/** 一行 Agent 预设：内置预设不发布名称，显示名走文案词典。 */
export interface MoyuPresetOption {
  id: string
  name?: string
  description?: string
  isDefault: boolean
  /** 新版会话模式名册已由宿主筛选，ptc 与 standard 的显示名也随之变化。 */
  sessionMode?: true
  legacy?: true
  /** 宿主名册里的组合失败原因：在场即不可选（宿主选择器会把它过滤掉）。 */
  broken?: string
}

/** 一行访问模式（宿主权限预设目录）。 */
export interface MoyuPermissionOption {
  value: string
  name: string
  description?: string
  requiresConfirmation?: true
}

export interface MoyuPermissionCatalog {
  options: readonly MoyuPermissionOption[]
  defaultPreset: string
}

/** 一条可选的模型路由（提供商 × 模型），推理档取该路由的缺省档。 */
export interface MoyuModelRoute {
  provider: string
  providerName: string
  model: string
  name: string
  /** 该路由的缺省推理档（没有推理元数据时缺席）。 */
  defaultEffort?: string
  /** 该路由声明的推理档位（宿主目录原样，未声明＝空表）。 */
  efforts: readonly { id: string; name: string }[]
}

export interface MoyuModelCatalog {
  default: { provider: string; model: string; reasoningEffort?: string } | null
  routes: readonly MoyuModelRoute[]
}

interface MoyuModeRoster {
  presets: readonly MoyuPresetOption[] | null
  /** 只用于回显现有会话。键是记录的 id，值是宿主提供的显示信息（可能指向后继模式）。 */
  unavailable?: ReadonlyMap<string, MoyuPresetOption>
}

/** 三份目录的投影；null＝该面缺席、读取失败或形状认不出（对应控件隐藏）。 */
export interface MoyuLaunchCatalog extends MoyuModeRoster {
  permissions: MoyuPermissionCatalog | null
  models: MoyuModelCatalog | null
}

type CopyKeyOf = Parameters<Translate>[0]

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parsePreset(entry: unknown, sessionMode: boolean): MoyuPresetOption | null {
  const row = recordOf(entry)
  if (row === null || typeof row.id !== 'string' || row.id === '') return null
  return {
    id: row.id,
    ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
    ...(typeof row.description === 'string' ? { description: row.description } : {}),
    isDefault: row.isDefault === true,
    ...(sessionMode ? { sessionMode: true } : {}),
    ...(typeof row.broken === 'string' && row.broken !== '' ? { broken: row.broken } : {}),
  }
}

/** 这些标记随宿主名册到达。自定义组合还可能靠之后就绪的聊天设置识别新版。 */
export function parsePresetRoster(value: unknown): MoyuPresetOption[] | null {
  const root = recordOf(value)
  if (root === null || !Array.isArray(root.presets)) return null
  const sessionModes =
    typeof root.legacyEnabled === 'boolean' || Array.isArray(root.legacyIds) || recordOf(root.unavailable) !== null
  const presets: MoyuPresetOption[] = []
  for (const entry of root.presets) {
    const row = parsePreset(entry, sessionModes)
    if (row === null) continue
    if (Array.isArray(root.legacyIds) && root.legacyIds.includes(row.id)) row.legacy = true
    presets.push(row)
  }
  return presets
}

/** `remote.permissionPresets.catalog` 的值：`{ options: [{ value, name, description? }], defaultPreset }`。 */
export function parsePermissionCatalog(value: unknown): MoyuPermissionCatalog | null {
  const root = recordOf(value)
  if (root === null || !Array.isArray(root.options) || typeof root.defaultPreset !== 'string') return null
  const options: MoyuPermissionOption[] = []
  for (const entry of root.options) {
    const row = recordOf(entry)
    if (row === null || typeof row.value !== 'string' || row.value === '' || typeof row.name !== 'string') continue
    options.push({
      value: row.value,
      name: row.name,
      ...(row.requiresConfirmation === true ? { requiresConfirmation: true } : {}),
      ...(typeof row.description === 'string' ? { description: row.description } : {}),
    })
  }
  return { options, defaultPreset: root.defaultPreset }
}

/** 模型目录的值：`{ default: {provider, model}, groups: [{ id, name, models }] }`
 *  （新宿主取自 `remote.models.catalog`，旧宿主取自 `remote.session.modelCatalog`；模型选择仍归 `remote.session`）。 */
export function parseModelCatalog(value: unknown): MoyuModelCatalog | null {
  const root = recordOf(value)
  if (root === null || !Array.isArray(root.groups)) return null
  const routes: MoyuModelRoute[] = []
  for (const groupEntry of root.groups) {
    const group = recordOf(groupEntry)
    if (
      group === null ||
      typeof group.id !== 'string' ||
      typeof group.name !== 'string' ||
      !Array.isArray(group.models)
    )
      continue
    for (const modelEntry of group.models) {
      const model = recordOf(modelEntry)
      if (model === null || typeof model.id !== 'string' || model.id === '' || typeof model.name !== 'string') continue
      const reasoning = recordOf(model.reasoning)
      const efforts =
        reasoning !== null && Array.isArray(reasoning.efforts)
          ? reasoning.efforts.flatMap((entry) => {
              const row = recordOf(entry)
              return row !== null && typeof row.id === 'string' && row.id !== '' && typeof row.name === 'string'
                ? [{ id: row.id, name: row.name }]
                : []
            })
          : []
      routes.push({
        provider: group.id,
        providerName: group.name,
        model: model.id,
        name: model.name,
        ...(reasoning !== null && typeof reasoning.defaultEffort === 'string'
          ? { defaultEffort: reasoning.defaultEffort }
          : {}),
        efforts,
      })
    }
  }
  const fallback = recordOf(root.default)
  const defaultSelection =
    fallback !== null && typeof fallback.provider === 'string' && typeof fallback.model === 'string'
      ? {
          provider: fallback.provider,
          model: fallback.model,
          ...(typeof fallback.reasoningEffort === 'string' ? { reasoningEffort: fallback.reasoningEffort } : {}),
        }
      : null
  return { default: defaultSelection, routes }
}

async function readFace<T>(
  call: (() => Promise<MoyuRemoteOutcome<unknown>>) | undefined,
  parse: (value: unknown) => T | null,
): Promise<T | null> {
  if (call === undefined) return null
  try {
    const result = await call()
    return result.ok ? parse(result.value) : null
  } catch {
    return null
  }
}

/** 会话日志暂未记下模式时，新宿主可直接报告当前 Agent 的组合。 */
export function loadComposedPreset(port: MoyuHostPort, sessionId: MoyuSessionId): Promise<string | null> {
  const presets = port.agentPresets
  return readFace(presets?.composed?.bind(presets, sessionId), (value) =>
    typeof value === 'string' && value !== '' ? value : null,
  )
}

/** 模式设置热更只重取此名册，不刷新权限与模型。 */
export function loadMoyuPresets(port: MoyuHostPort): Promise<MoyuModeRoster | null> {
  const agentPresets = port.agentPresets
  return readFace(agentPresets === undefined ? undefined : () => agentPresets.list(), (value) => {
    const presets = parsePresetRoster(value)
    if (presets === null) return null
    const unavailable = new Map<string, MoyuPresetOption>()
    for (const [id, entry] of Object.entries(recordOf(recordOf(value)?.unavailable) ?? {})) {
      const row = parsePreset(entry, true)
      if (row !== null) unavailable.set(id, row)
    }
    return { presets, unavailable }
  })
}

/** 并发读三份目录；任一面缺席/失败只留 null（对应控件隐藏），不阻断其余两面。 */
export async function loadMoyuLaunchCatalog(port: MoyuHostPort): Promise<MoyuLaunchCatalog> {
  const permissionPresets = port.permissionPresets
  const modelsRemote = port.modelsRemote
  const legacyCatalog = port.sessionRemote?.modelCatalog?.bind(port.sessionRemote)
  const permissionsCall = permissionPresets === undefined ? undefined : () => permissionPresets.catalog()
  // 目录的家随宿主代际：新宿主在 `remote.models`，旧宿主仍在会话域；两者取到一份即可。
  const modelsCall =
    modelsRemote !== undefined
      ? () => modelsRemote.catalog()
      : legacyCatalog === undefined
        ? undefined
        : () => legacyCatalog()
  const [roster, permissions, models] = await Promise.all([
    loadMoyuPresets(port),
    readFace(permissionsCall, parsePermissionCatalog),
    readFace(modelsCall, parseModelCatalog),
  ])
  return { ...(roster ?? { presets: null }), permissions, models }
}

/* ── 显示名解析（宿主内置口径的投影）──────────────────────────────────────── */

/** 内置预设的显示文案键：宿主内置预设不发名称，复制键按预设 id 定（与宿主同一张表）。 */
type PresetCopy = Readonly<Record<string, { name: CopyKeyOf; description: CopyKeyOf }>>
const PRESET_COPY = {
  standard: { name: 'reader.moyu.launch.presetStandard', description: 'reader.moyu.launch.presetStandardDesc' },
  chat: { name: 'reader.moyu.launch.presetChat', description: 'reader.moyu.launch.presetChatDesc' },
  ptc: { name: 'reader.moyu.launch.presetPtc', description: 'reader.moyu.launch.presetPtcDesc' },
  minimal: { name: 'reader.moyu.launch.presetMinimal', description: 'reader.moyu.launch.presetMinimalDesc' },
  cordis: { name: 'reader.moyu.launch.presetCordis', description: 'reader.moyu.launch.presetCordisDesc' },
} satisfies PresetCopy

const MODE_COPY: PresetCopy = {
  chat: PRESET_COPY.chat,
  minimal: PRESET_COPY.minimal,
  standard: { name: 'reader.moyu.launch.presetLegacy', description: 'reader.moyu.launch.presetLegacyDesc' },
  ptc: { name: 'reader.moyu.launch.presetAgent', description: 'reader.moyu.launch.presetAgentDesc' },
}

/** 预设行的显示文案：内置（未发布名称）走词典，自发布名称/描述原样展示。 */
export function presetText(preset: MoyuPresetOption, t: Translate): { name: string; description?: string } {
  const table: PresetCopy = preset.sessionMode ? MODE_COPY : PRESET_COPY
  const copy = preset.name === undefined && Object.hasOwn(table, preset.id) ? table[preset.id] : undefined
  if (copy !== undefined) return { name: t(copy.name), description: t(copy.description) }
  return {
    name: preset.name ?? preset.id,
    ...(preset.description === undefined ? {} : { description: preset.description }),
  }
}

/** 一行预设是否可选：宿主名册带 `broken` 的行在组合期就不可用，选择器不列它。 */
export function isPresetSelectable(preset: MoyuPresetOption): boolean {
  return preset.broken === undefined
}

/** 宿主「开发者工具」关掉时隐藏的两档内置预设（PTC / 极简）；自定义同名预设仍展示。 */
export function presetNeedsCodingTools(preset: MoyuPresetOption): boolean {
  return !preset.sessionMode && preset.name === undefined && (preset.id === 'ptc' || preset.id === 'minimal')
}

/** 一行预设是否向用户提供：菜单、chip 回退与发射选择共用这一条判据，别只在菜单滤。 */
export function isPresetOffered(
  preset: MoyuPresetOption,
  developerTools: boolean,
  chatEnabled = false,
  legacyEnabled?: boolean,
): boolean {
  if (preset.legacy && legacyEnabled === false) return false
  if (preset.sessionMode && preset.id === 'chat' && preset.name === undefined && !preset.isDefault && !chatEnabled)
    return false
  return isPresetSelectable(preset) && (developerTools || !presetNeedsCodingTools(preset))
}

/** 宿主内置访问模式的文案键（`auto` 是实验位的独立标签）。 */
const PERMISSION_LABEL: Readonly<Record<string, CopyKeyOf>> = {
  'read-only': 'reader.moyu.launch.permReadOnly',
  'workspace-write': 'reader.moyu.launch.permWorkspaceWrite',
  'danger-full-access': 'reader.moyu.launch.permFullAccess',
  auto: 'reader.moyu.launch.permAuto',
}

/** 需要显式风险确认的内置访问模式。 */
export const MOYU_DANGEROUS_PERMISSIONS: readonly string[] = ['danger-full-access', 'auto']

/** 缺少对应的风险提示时只能回显该权限，不能经普通选择路径开启。 */
export function isPermissionSelectable(option: MoyuPermissionOption): boolean {
  return !option.requiresConfirmation || MOYU_DANGEROUS_PERMISSIONS.includes(option.value)
}

/** 常规键名（kebab）→ 标题式展示名；宿主口径：非 kebab 的名称原样展示。 */
export function titleCasePresetName(name: string): string {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return name
  return name
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/** 访问模式行的显示名：内置走词典，自定义按宿主规则标题化。 */
export function permissionText(option: MoyuPermissionOption, t: Translate): string {
  if (option.value === 'auto' && option.requiresConfirmation) return t('reader.moyu.launch.permAutoMode')
  const key = Object.hasOwn(PERMISSION_LABEL, option.value) ? PERMISSION_LABEL[option.value] : undefined
  return key !== undefined ? t(key) : titleCasePresetName(option.name)
}

/** 访问模式行的说明：内置 `auto` 带说明，其余透传宿主描述。 */
export function permissionDescription(option: MoyuPermissionOption, t: Translate): string | undefined {
  if (option.value !== 'auto') return option.description
  return option.requiresConfirmation ? t('reader.moyu.launch.permAutoModeDesc') : t('reader.moyu.launch.permAutoDesc')
}

/** 目录里的缺省预设（可选行里 `isDefault` 优先，否则第一行）；空表或全不可选＝null。 */
export function defaultPresetOf(from: MoyuLaunchCatalog): MoyuPresetOption | null {
  const presets = from.presets
  if (presets === null) return null
  return (
    presets.find((preset) => preset.isDefault && isPresetSelectable(preset)) ?? presets.find(isPresetSelectable) ?? null
  )
}

/** 在目录里按 id 找预设行。 */
export function presetById(from: MoyuLaunchCatalog, id: string | null): MoyuPresetOption | null {
  if (id === null || from.presets === null) return null
  return from.presets.find((preset) => preset.id === id) ?? null
}

/** 按 value 找访问模式行。 */
export function permissionByValue(from: MoyuLaunchCatalog, value: string | null): MoyuPermissionOption | null {
  if (value === null || from.permissions === null) return null
  return from.permissions.options.find((option) => option.value === value) ?? null
}

/** 按 {provider, model} 找可路由的模型行。 */
export function modelRouteOf(
  from: MoyuLaunchCatalog,
  selection: { provider: string; model: string } | null,
): MoyuModelRoute | null {
  if (selection === null || from.models === null) return null
  return (
    from.models.routes.find((route) => route.provider === selection.provider && route.model === selection.model) ?? null
  )
}

/** 目录缺省模型在可路由列表里的那一行；缺省不可路由＝null（chip 显示占位）。 */
export function defaultModelRoute(from: MoyuLaunchCatalog): MoyuModelRoute | null {
  if (from.models === null) return null
  const route = modelRouteOf(from, from.models.default)
  if (route === null) return null
  const effort = from.models.default?.reasoningEffort
  return effort === undefined ? route : { ...route, defaultEffort: effort }
}

/** 提供商展示排序：`deepseek-account` 第一、`deepseek-official` 第二，其余保持目录原序。 */
export function orderModelProviders<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  const rank = (id: string): number => (id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2)
  return [...groups].sort((left, right) => rank(left.id) - rank(right.id))
}

/** 模型菜单的分组投影：按宿主展示顺序列提供商，`deepseek-account` 走本地化名称。 */
export function modelRouteGroups(
  from: MoyuLaunchCatalog,
  t?: Translate,
): Array<{
  id: string
  name: string
  routes: readonly MoyuModelRoute[]
}> {
  if (from.models === null) return []
  const groups: Array<{ id: string; name: string; routes: MoyuModelRoute[] }> = []
  for (const route of from.models.routes) {
    let group = groups.find((candidate) => candidate.id === route.provider)
    if (group === undefined) {
      const name =
        route.provider === 'deepseek-account' && t !== undefined
          ? t('reader.moyu.launch.providerAccount')
          : route.providerName
      group = { id: route.provider, name, routes: [] }
      groups.push(group)
    }
    group.routes.push(route)
  }
  return orderModelProviders(groups)
}

function modelMatchScore(route: MoyuModelRoute, query: string): number | null {
  if (query === '') return 0
  const name = route.name.toLowerCase()
  const model = route.model.toLowerCase()
  if (name.startsWith(query)) return 0
  const subName = name.indexOf(query)
  if (subName >= 0) return 100 + subName
  if (model.startsWith(query)) return 200
  const subModel = model.indexOf(query)
  if (subModel >= 0) return 300 + subModel
  let cursor = 0
  let gaps = 0
  for (let i = 0; i < name.length && cursor < query.length; i += 1) {
    if (name[i] === query[cursor]) cursor += 1
    else if (cursor > 0) gaps += 1
  }
  return cursor === query.length ? 1000 + gaps : null
}

/** 单条模型路由是否命中搜索词（不区分大小写：子串或有序子序列）。 */
export function matchModelRoute(route: MoyuModelRoute, query: string): boolean {
  const normalized = query.trim().toLowerCase()
  return modelMatchScore(route, normalized) !== null
}

/** 按宿主规则在各提供商分组内过滤并排序模型（前缀 > 子串 > 有序子序列 > 目录原序）。 */
export function filterModelGroups(
  groups: ReadonlyArray<{ id: string; name: string; routes: readonly MoyuModelRoute[] }>,
  query: string,
): Array<{ id: string; name: string; routes: readonly MoyuModelRoute[] }> {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return groups.map((group) => ({ ...group }))
  const out: Array<{ id: string; name: string; routes: readonly MoyuModelRoute[] }> = []
  for (const group of groups) {
    const scored = group.routes.flatMap((route, index) => {
      const score = modelMatchScore(route, normalized)
      return score === null ? [] : [{ route, score, index }]
    })
    if (scored.length === 0) continue
    scored.sort((a, b) => a.score - b.score || a.index - b.index)
    out.push({ id: group.id, name: group.name, routes: scored.map((entry) => entry.route) })
  }
  return out
}

/** 一档推理等级（`effort` 为 undefined 表示「跟随提供商缺省」）。 */
export interface MoyuEffortChoice {
  effort: string | undefined
  label: string
}

/**
 * 模型声明的推理等级选项（宿主口径：声明了缺省档的模型不再列「Default」，
 * 未声明任何推理元数据的模型没有这一段）。
 */
export function effortChoicesOf(route: MoyuModelRoute | null, t: Translate): MoyuEffortChoice[] {
  if (route === null) return []
  if (route.efforts.length === 0 && route.defaultEffort === undefined) return []
  return [
    ...(route.defaultEffort === undefined ? [{ effort: undefined, label: t('reader.moyu.launch.effortDefault') }] : []),
    ...route.efforts.map((effort) => ({ effort: effort.id, label: effort.name })),
  ]
}

/** 当前生效推理等级的显示名；没有推理元数据＝undefined（chip 不附强度）。 */
export function effortLabelOf(
  route: MoyuModelRoute | null,
  effort: string | undefined,
  t: Translate,
): string | undefined {
  if (route === null) return undefined
  if (route.efforts.length === 0 && route.defaultEffort === undefined) return undefined
  const current = effort ?? route.defaultEffort
  if (current === undefined) return t('reader.moyu.launch.effortDefault')
  return route.efforts.find((level) => level.id === current)?.name ?? current
}
