/**
 * 金标基线读数：**只许变好**。
 * 每次规则改进后手动下调对应误差项、上调准确度；任何一项变差都说明这次改动在别处捅了洞。
 * 数字来源：`pnpm vitest run tests/server/services/tts/planner/cast-precision.test.ts` 的报告行。
 *
 * 口径：这是**回归闸**，不是「改前 / 改后」的对照——改前的实现没有准入投影与这些金标判据，
 * 跑不出同一张表。要证明「比上一版好」，得拿对应的旧实现另跑一遍，别把这张表当改进证据。
 */
export interface CastGoldBaseline {
  /** 原始名册（抽取 + 解析后）里幽灵行占全部全局实体的比例。 */
  phantomRate: number
  /** 金标人物被至少抽到一次的比例。 */
  recall: number
  /** 同一人物裂成多行的多余行数（Σ(rows-1)）。 */
  excessRows: number
  /** 完全没抽到的金标人物数。 */
  missed: number
  /** 章内临时角色里的幽灵数（键形如 `ch<N>:名`）。 */
  phantomRoles: number
  /** 套上 `isAdmittedEntity` 后（= 用户主表所见）的幽灵率。 */
  admittedPhantomRate: number
  /** 准入后仍能在主表看到的人物比例——准入不许把真角色全挡在门外。 */
  admittedRecall: number
  /** 准入后同一人物的多余行数。 */
  admittedExcessRows: number
  /** 准入后完全消失的金标人物数（召回损失护栏）。 */
  admittedMissed: number
  /** 对白归因金标的说话人准确率。 */
  attributionAccuracy: number
  /** 幽灵实体抢到对白台词的次数。 */
  phantomDialogueCount: number
}

export const CAST_GOLD_BASELINE: CastGoldBaseline = {
  // 7 章多题材（修仙 / 西幻 / 都市 / 跨章高危词压力测试）+ Intl.Segmenter + 锚点种子：
  phantomRate: 0,
  recall: 1,
  excessRows: 0,
  missed: 0,
  phantomRoles: 0,
  admittedPhantomRate: 0,
  admittedRecall: 1,
  admittedExcessRows: 0,
  admittedMissed: 0,
  attributionAccuracy: 0.9,
  phantomDialogueCount: 0,
}
