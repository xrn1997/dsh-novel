import type { TtsVoice } from '../../../shared/wire.js'
import type { EntityAgeHint } from '../planner/types.js'
import { lookupVoicePreset } from '../voice-presets.js'

/**
 * 门槛受控的 KM 选角：静态贪心 + 滑窗在任何时候都是**兜底**，只有两道门槛同时
 * 成立才把剩余角色交给全局最优匹配：
 *
 * ① 预置画像覆盖 `knownPresets / pool.length >= 0.5`——画像表盖不住池里一半音色时，
 *    代价矩阵大半是中性 0，KM 只是在噪声上求最优，不如让贪心的滑窗/粘性接管；
 * ② 可配对实体 `>= 2`——没有性别/年龄先验的实体不参与匹配（`hasUsableVoicePrior`）。
 *
 * 调用方**必须先冻结用户已锁音色**再把这批「未锁定实体 + 剩余音色」交进来：锁定是用户
 * 意图，KM 无权为了全局最优把它换掉。
 */

/** 可配对实体：只带匹配需要的最小面（性别方向 + 年龄档）。 */
export interface KmPairableEntity {
  entityId: string
  genderScore: number
  ageHint: EntityAgeHint
}

/** 一条 KM 指派：实体 → 唯一音色。 */
export interface KmAssignment {
  entityId: string
  voiceId: string
}

/** 有效先验：性别方向非中性，或年龄档不是 unknown。 */
export function hasUsableVoicePrior(entity: { genderScore: number; ageHint: EntityAgeHint }): boolean {
  return entity.genderScore !== 0 || entity.ageHint !== 'unknown'
}

/**
 * 门槛判定（纯函数）：预置覆盖 >= 50% 且可配对实体 >= 2。空池恒 false。
 * 覆盖只认 `lookupVoicePreset`（预置表是画像的唯一来源，未入表的自定义音色不编假画像）。
 */
export function canUseKmMatching(
  pool: readonly TtsVoice[],
  entities: readonly KmPairableEntity[],
): boolean {
  if (pool.length === 0) return false
  const knownPresets = pool.filter((voice) => lookupVoicePreset(voice.id) !== undefined).length
  if (knownPresets / pool.length < 0.5) return false
  return entities.filter(hasUsableVoicePrior).length >= 2
}

/**
 * 标准 O(N^3) 匈牙利/KM 最小权匹配（1 索引电位实现）。
 * `cost[row][col]` 的行与 `unlockedEntities` 同序、列与 `freeVoices` 同序。
 * 实体多于音色时只前 `freeVoices.length` 个实体进 KM（调用方已按优先级排序），其余由调用方回落 LRU/滑窗。
 * 维度不符是编程错误：响抛，不静默截断出一份看似成功的错配。
 */
export function matchVoicesKm(
  unlockedEntities: readonly { entityId: string }[],
  freeVoices: readonly TtsVoice[],
  costMatrix: readonly (readonly number[])[],
): KmAssignment[] {
  if (costMatrix.length !== unlockedEntities.length
    || costMatrix.some((row) => row.length !== freeVoices.length)) {
    throw new Error(
      `KM 代价矩阵维度不符：实体 ${unlockedEntities.length} / 音色 ${freeVoices.length} / 矩阵 ${costMatrix.length}×${costMatrix[0]?.length ?? 0}`,
    )
  }
  const rows = Math.min(unlockedEntities.length, freeVoices.length)
  if (rows === 0) return []
  const cost = costMatrix.slice(0, rows).map((row) => row.slice(0, freeVoices.length))
  const columns = cost[0]?.length ?? 0
  if (columns === 0) return []
  const assignment = hungarian(cost)
  const matches: KmAssignment[] = []
  for (let row = 0; row < rows; row += 1) {
    const column = assignment[row]
    if (column === undefined || column < 0) continue
    const voice = freeVoices[column]
    const entity = unlockedEntities[row]
    if (voice === undefined || entity === undefined) continue
    matches.push({ entityId: entity.entityId, voiceId: voice.id })
  }
  return matches
}

/**
 * 匈牙利算法（e-maxx 版）：`cost` 是 rows × columns 且 rows <= columns。
 * 返回 `assignment[row] = column`；平局按列号升序取先到者，结果确定。
 */
function hungarian(cost: readonly (readonly number[])[]): number[] {
  const rows = cost.length
  const columns = cost[0]?.length ?? 0
  const infinity = Number.POSITIVE_INFINITY
  const u = new Array<number>(rows + 1).fill(0)
  const v = new Array<number>(columns + 1).fill(0)
  /** `p[column]` = 该列当前匹配的行（0 = 未匹配）。 */
  const p = new Array<number>(columns + 1).fill(0)
  /** 增广路径的前一列：`way[column]` 从哪一列走过来。 */
  const way = new Array<number>(columns + 1).fill(0)
  for (let row = 1; row <= rows; row += 1) {
    p[0] = row
    let currentColumn = 0
    const minValue = new Array<number>(columns + 1).fill(infinity)
    const used = new Array<boolean>(columns + 1).fill(false)
    do {
      used[currentColumn] = true
      const currentRow = p[currentColumn] ?? 0
      let delta = infinity
      let nextColumn = 0
      for (let column = 1; column <= columns; column += 1) {
        if (used[column] === true) continue
        const value = (cost[currentRow - 1]?.[column - 1] ?? infinity)
          - (u[currentRow] ?? 0) - (v[column] ?? 0)
        if (value < (minValue[column] ?? infinity)) {
          minValue[column] = value
          way[column] = currentColumn
        }
        if ((minValue[column] ?? infinity) < delta) {
          delta = minValue[column] ?? infinity
          nextColumn = column
        }
      }
      for (let column = 0; column <= columns; column += 1) {
        if (used[column] === true) {
          const matchedRow = p[column] ?? 0
          u[matchedRow] = (u[matchedRow] ?? 0) + delta
          v[column] = (v[column] ?? 0) - delta
        } else {
          minValue[column] = (minValue[column] ?? infinity) - delta
        }
      }
      currentColumn = nextColumn
    } while ((p[currentColumn] ?? 0) !== 0)
    do {
      const previous = way[currentColumn] ?? 0
      p[currentColumn] = p[previous] ?? 0
      currentColumn = previous
    } while (currentColumn !== 0)
  }
  const assignment = new Array<number>(rows).fill(-1)
  for (let column = 1; column <= columns; column += 1) {
    const row = p[column] ?? 0
    if (row > 0 && row <= rows) assignment[row - 1] = column - 1
  }
  return assignment
}