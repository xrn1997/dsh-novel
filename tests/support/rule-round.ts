/**
 * **记账轮次旋钮**——「连续 3 轮」是删旧主体的证据单位：
 *
 * - `'0/3'` = 机制就位冒烟（缺省轮次）或未点名，**不计入**连续 3 轮判据；
 * - `'1/3'` / `'2/3'` / `'3/3'` = 控制器按**代码状态**逐轮点名（同一 `HEAD` 的三次跑）。
 *
 * 轮次由控制器按代码状态点名，**不由门读历史记账文件自判连续性**：本机 jsonl 是对人读的
 * 过程产物（`.superpowers/` 整棵不入库），拿它反推「上一轮是几」会在换机器 / 清过程目录时
 * 给出假绿。故本函数只做「旋钮回传 + 非法值首用即抛」，缺省 `0/3`。
 *
 * 合法表只认 `0/3`–`3/3` 四个逐字值：不 trim、不猜近义词（`' 2/3'`、`'4/3'` 一律抛）。
 */

/** 轮次旋钮的四个合法值（逐字）。 */
const RULE_ROUNDS = ['0/3', '1/3', '2/3', '3/3'] as const

/** 合法轮次：`0/3` 是冒烟，`1/3`–`3/3` 是连续 3 轮逐轮点名。 */
export type RuleRound = (typeof RULE_ROUNDS)[number]

/** 形状判据收进类型谓词：非法值不进消费方，避免 `as` 断言把坏值放过去。 */
function isRuleRound(raw: string): raw is RuleRound {
  return (RULE_ROUNDS as readonly string[]).includes(raw)
}

/**
 * 读轮次旋钮：缺省（`undefined`）回 `'0/3'`；合法值逐字回传；其余值首用即抛。
 * 两个门与报告 / JSONL 共用本函数，保证「报告写的轮次 = 记账写的轮次」。
 */
export function roundOf(raw: string | undefined): RuleRound {
  if (raw === undefined) return '0/3'
  if (isRuleRound(raw)) return raw
  throw new Error(
    `DSH_RULE_ROUND 非法：${JSON.stringify(raw)}；` +
      `合法值只有 ${RULE_ROUNDS.join(' / ')}（缺省 = 0/3）——不 trim、不猜近义词。`,
  )
}
