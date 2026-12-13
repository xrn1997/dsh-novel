import { useMemo } from 'react'
import type { Translate } from '../../copy/index.js'
import type { MoyuDraftSnapshot } from '../draft.js'
import type { MoyuLaunchCatalog, MoyuModelRoute, MoyuPermissionOption, MoyuPresetOption } from '../choices.js'
import type { MoyuLaunchChoices } from '../host.js'
import {
  MOYU_DANGEROUS_PERMISSIONS,
  defaultModelRoute,
  defaultPresetOf,
  effortChoicesOf,
  effortLabelOf,
  modelRouteGroups,
  modelRouteOf,
  permissionByValue,
  presetById,
} from '../choices.js'

export interface MoyuLaunchState {
  presetRow: MoyuPresetOption | null
  permissionRow: MoyuPermissionOption | null
  modelRow: MoyuModelRoute | null
  modelGroups: ReturnType<typeof modelRouteGroups>
  effectiveEffort: string | undefined
  effortChoices: ReturnType<typeof effortChoicesOf>
  effortLabel: string | undefined
  launchChoicesOf: () => MoyuLaunchChoices | undefined
  pickPermission: (option: MoyuPermissionOption) => void
}

/** 发射台三枚参数 chip 的显示行与提交袋：显式选择优先，其次空白会话实况，最后宿主缺省。 */
export function useMoyuLaunch(input: {
  t: Translate
  launchCatalog: MoyuLaunchCatalog
  presetChoice: string | null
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
    launchCatalog,
    presetChoice,
    permissionChoice,
    modelChoice,
    draftSnapshot,
    setMenu,
    setPermissionChoice,
    setPermissionAck,
    setPermissionConfirm,
  } = input
  const presetRow = presetById(launchCatalog, presetChoice) ?? defaultPresetOf(launchCatalog)
  const permissionRow = permissionByValue(
    launchCatalog,
    permissionChoice ?? draftSnapshot.sessionPermission ?? launchCatalog.permissions?.defaultPreset ?? null,
  )
  const effectiveModelSelection = modelChoice ?? draftSnapshot.sessionModel
  const modelRow = modelRouteOf(launchCatalog, effectiveModelSelection) ?? defaultModelRoute(launchCatalog)
  // 舞台按 70ms 揭示 tick 重渲染：目录派生只随目录 / 文案 / 选中项变化，不跟每帧重算。
  const modelGroups = useMemo(() => modelRouteGroups(launchCatalog, t), [launchCatalog, t])
  const effectiveEffort = effectiveModelSelection?.reasoningEffort ?? modelRow?.defaultEffort
  const effortChoices = useMemo(() => effortChoicesOf(modelRow, t), [modelRow, t])
  const effortLabel = useMemo(() => effortLabelOf(modelRow, effectiveEffort, t), [modelRow, effectiveEffort, t])

  const launchChoicesOf = (): MoyuLaunchChoices | undefined => {
    const choices: MoyuLaunchChoices = {}
    if (presetChoice !== null && presetById(launchCatalog, presetChoice) !== null) choices.agentPreset = presetChoice
    if (permissionChoice !== null && permissionByValue(launchCatalog, permissionChoice) !== null)
      choices.permission = permissionChoice
    if (modelChoice !== null && modelRouteOf(launchCatalog, modelChoice) !== null) choices.model = modelChoice
    return choices.agentPreset === undefined && choices.permission === undefined && choices.model === undefined
      ? undefined
      : choices
  }

  const pickPermission = (option: MoyuPermissionOption): void => {
    setMenu(null)
    if (MOYU_DANGEROUS_PERMISSIONS.includes(option.value)) {
      setPermissionAck(false)
      setPermissionConfirm(option)
      return
    }
    setPermissionChoice(option.value)
  }

  return {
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
