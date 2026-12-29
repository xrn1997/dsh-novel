import { useEffect, useMemo, useState } from 'react'
import type { Translate } from '../../copy/index.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import type { MoyuDraftSnapshot } from '../draft.js'
import type { MoyuLaunchCatalog, MoyuModelRoute, MoyuPermissionOption, MoyuPresetOption } from '../choices.js'
import type { MoyuHostPort, MoyuLaunchChoices, MoyuSessionId } from '../host.js'
import {
  MOYU_DANGEROUS_PERMISSIONS,
  defaultModelRoute,
  defaultPresetOf,
  effortChoicesOf,
  effortLabelOf,
  isPermissionSelectable,
  isPresetOffered,
  loadComposedPreset,
  loadMoyuLaunchCatalog,
  loadMoyuPresets,
  modelRouteGroups,
  modelRouteOf,
  permissionByValue,
  presetById,
} from '../choices.js'

export interface MoyuLaunchState {
  launchCatalog: MoyuLaunchCatalog
  selectedPresetId: string | undefined
  presetRow: MoyuPresetOption | null
  permissionRow: MoyuPermissionOption | null
  modelRow: MoyuModelRoute | null
  modelGroups: ReturnType<typeof modelRouteGroups>
  effectiveEffort: string | undefined
  effortChoices: ReturnType<typeof effortChoicesOf>
  effortLabel: string | undefined
  launchChoicesOf: () => MoyuLaunchChoices | { error: string } | undefined
  pickPermission: (option: MoyuPermissionOption) => void
}

/** 模式热更不影响模型与访问目录。始终把可选项和仅供回显的旧模式分开。 */
function useLaunchCatalog(hostPort: MoyuHostPort | null, presetChoice: string | null): MoyuLaunchCatalog {
  const [catalog, setCatalog] = useState<MoyuLaunchCatalog>({
    presets: null,
    permissions: null,
    models: null,
  })
  useEffect(() => {
    if (hostPort === null) return
    let alive = true
    let revision = 0
    let refreshed = false
    void loadMoyuLaunchCatalog(hostPort).then((initial) => {
      if (!alive) return
      // 模型目录可能后到。只有成功读到的新名册才能覆盖已有名册。
      const keepModes = refreshed || (initial.presets === null && hostPort.agentPresets !== undefined)
      setCatalog((previous) => ({
        ...(keepModes ? previous : initial),
        permissions: initial.permissions ?? (hostPort.permissionPresets === undefined ? null : previous.permissions),
        models: initial.models,
      }))
    })
    const off = hostPort.modeSettings?.subscribe?.((source) => {
      // 开关在本地立即生效，不等名册 RPC。视图变化无需向宿主重取名册。
      setCatalog((previous) => ({ ...previous }))
      if (source === 'view') return
      const request = ++revision
      void loadMoyuPresets(hostPort).then((roster) => {
        if (!alive || request !== revision || roster === null) return
        refreshed = true
        setCatalog((previous) => ({ ...previous, ...roster }))
      })
    })
    return () => {
      alive = false
      off?.()
    }
  }, [hostPort])
  // 菜单、工作区绑定和提交只消费这一份可选行，隐藏的旧选择不能随发射送达。
  const developerTools = hostPort?.modeSettings?.developerTools ?? true
  // 设置服务重连时读不到开关，不等于用户关闭了已选的聊天模式。
  const chatSetting = hostPort?.modeSettings?.chatEnabled
  const chatEnabled = chatSetting ?? presetChoice === 'chat'
  const legacyEnabled = hostPort?.modeSettings?.legacyEnabled
  return useMemo(() => {
    if (catalog.presets === null) return catalog
    const unavailable = new Map(catalog.unavailable)
    const presets: MoyuPresetOption[] = []
    for (const option of catalog.presets) {
      const row: MoyuPresetOption =
        option.sessionMode || chatSetting === undefined ? option : { ...option, sessionMode: true }
      if (isPresetOffered(row, developerTools, chatEnabled, legacyEnabled)) presets.push(row)
      else if (row.sessionMode) unavailable.set(row.id, row)
    }
    return { ...catalog, presets, unavailable }
  }, [catalog, developerTools, chatSetting, chatEnabled, legacyEnabled])
}

/** 发射台三枚参数 chip 的显示行与提交袋。工作区连接和发送共用同一份显式选择。 */
export function useMoyuLaunch(input: {
  t: Translate
  hostPort: MoyuHostPort | null
  presetChoice: string | null
  setPresetChoice: (id: string | null) => void
  permissionChoice: string | null
  modelChoice: { provider: string; model: string; reasoningEffort?: string } | null
  draftSnapshot: MoyuDraftSnapshot
  setMenu: (menu: 'workspace' | null) => void
  setPermissionChoice: (value: string | null) => void
  setPermissionAck: (value: boolean) => void
  setPermissionConfirm: (option: MoyuPermissionOption | null) => void
}): MoyuLaunchState {
  const {
    t,
    hostPort,
    presetChoice,
    setPresetChoice,
    permissionChoice,
    modelChoice,
    draftSnapshot,
    setMenu,
    setPermissionChoice,
    setPermissionAck,
    setPermissionConfirm,
  } = input
  const launchCatalog = useLaunchCatalog(hostPort, presetChoice)
  const { sessionId, sessionPreset } = draftSnapshot
  const [composed, setComposed] = useState<{ sessionId: MoyuSessionId; id: string } | null>(null)
  const sessionModes = launchCatalog.presets?.[0]?.sessionMode
  useEffect(() => {
    if (hostPort === null || !sessionModes || sessionId === null || sessionPreset !== null) return
    let alive = true
    void loadComposedPreset(hostPort, sessionId).then((id) => {
      if (alive) setComposed(id === null ? null : { sessionId, id })
    })
    return () => {
      alive = false
    }
  }, [hostPort, sessionModes, sessionId, sessionPreset, launchCatalog.presets])
  const chosenPreset = presetById(launchCatalog, presetChoice)
  const actual = sessionPreset ?? (composed?.sessionId === sessionId ? composed.id : null)
  const unknownMode = sessionModes && sessionId !== null && actual === null
  useIsomorphicLayoutEffect(() => {
    if (presetChoice === null || launchCatalog.presets === null || chosenPreset !== null || unknownMode) return
    // 切工作区可能已把刚撤下的选择写入空白会话。此时发送前须显式切回可选模式。
    if (actual !== presetChoice) setPresetChoice(null)
    else {
      // 先前的默认项也可能已撤下。在宿主确认新默认项前保留待处理的选择，不猜第一项。
      const fallback = launchCatalog.presets.find((row) => row.isDefault)
      if (fallback !== undefined) setPresetChoice(fallback.id)
    }
  }, [launchCatalog, presetChoice, chosenPreset, actual, unknownMode, setPresetChoice])
  // 已绑定的会话可能与宿主默认模式不同，查不到组合时提示选择，不能误报默认聊天。
  const recorded =
    actual === null ? null : (presetById(launchCatalog, actual) ?? launchCatalog.unavailable?.get(actual))
  const current =
    chosenPreset ??
    recorded ??
    (sessionModes && sessionId !== null
      ? { id: actual ?? '', name: actual ?? t('reader.moyu.launch.chooseMode'), isDefault: false }
      : defaultPresetOf(launchCatalog))
  // 旧会话的模式可能不再可选。仅当唯一选项就是当前模式时才隐藏入口。
  const currentId = chosenPreset?.id ?? actual ?? current?.id
  const presetRow =
    !launchCatalog.presets?.length ||
    (sessionModes && launchCatalog.presets.length === 1 && launchCatalog.presets[0]?.id === currentId)
      ? null
      : current
  const currentPermission =
    permissionChoice ?? draftSnapshot.sessionPermission ?? launchCatalog.permissions?.defaultPreset ?? null
  const permission = permissionByValue(launchCatalog, currentPermission)
  // custom 等派生状态不在可选目录中，仍须展示当前值，让用户能切回只读。
  const permissionRow =
    permission ??
    (launchCatalog.permissions !== null && currentPermission !== null
      ? { value: currentPermission, name: currentPermission }
      : null)
  const effectiveModelSelection = modelChoice ?? draftSnapshot.sessionModel
  const modelRow = modelRouteOf(launchCatalog, effectiveModelSelection) ?? defaultModelRoute(launchCatalog)
  // 舞台按 70ms 揭示 tick 重渲染：目录派生只随目录 / 文案 / 选中项变化，不跟每帧重算。
  const modelGroups = useMemo(() => modelRouteGroups(launchCatalog, t), [launchCatalog, t])
  const effectiveEffort = effectiveModelSelection?.reasoningEffort ?? modelRow?.defaultEffort
  const effortChoices = useMemo(() => effortChoicesOf(modelRow, t), [modelRow, t])
  const effortLabel = useMemo(() => effortLabelOf(modelRow, effectiveEffort, t), [modelRow, effectiveEffort, t])

  const launchChoicesOf: MoyuLaunchState['launchChoicesOf'] = () => {
    const choices: MoyuLaunchChoices = {}
    if (chosenPreset === null && (presetChoice !== null || unknownMode))
      return { error: t('reader.moyu.launch.err.modeUnavailable') }
    if (chosenPreset !== null) choices.agentPreset = chosenPreset.id
    if (permissionChoice !== null) {
      if (permission === null || !isPermissionSelectable(permission))
        return { error: t('reader.moyu.launch.err.accessUnavailable') }
      choices.permission = permissionChoice
    }
    if (modelChoice !== null && modelRouteOf(launchCatalog, modelChoice) !== null) choices.model = modelChoice
    return choices.agentPreset === undefined && choices.permission === undefined && choices.model === undefined
      ? undefined
      : choices
  }

  const pickPermission = (option: MoyuPermissionOption): void => {
    if (!isPermissionSelectable(option)) return
    setMenu(null)
    if (MOYU_DANGEROUS_PERMISSIONS.includes(option.value)) {
      setPermissionAck(false)
      setPermissionConfirm(option)
      return
    }
    setPermissionChoice(option.value)
  }

  return {
    launchCatalog,
    selectedPresetId: chosenPreset?.id,
    presetRow,
    permissionRow,
    modelRow,
    modelGroups,
    effectiveEffort,
    effortChoices,
    effortLabel,
    launchChoicesOf,
    pickPermission,
  }
}
