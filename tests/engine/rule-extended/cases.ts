import type { RuleUsage } from '../../../src/engine/types.js'

/**
 * extended 组合符前端的**合成语料**（不进 conformance CASES：compat 产物零变化，两套语料互不冒充）。
 *
 * 现库真实混用需求只有 4 条 / 4 源、且全是 `a||b&&c` 型（读数归矩阵行 `a-combining-mixed`）：
 * E1 的收益在真实源上**不可证**，因此 extended 只做 opt-in，证据只来自这里的合成串。
 * 每条 `rationale` 必须带 `ADR-0153`（优先级方言）或 `ADR-0157`（opt-in 边界），
 * 让「这条串为什么这样结合」与裁决同源，不靠测试标题里的散文。
 */
export interface ExtendedCase {
  id: string
  rule: string
  usage: RuleUsage
  /** 树形摘要（人读 + 机器比对）：`||(branch, &&(branch, branch))`，`error` 是延迟拒收叶。 */
  tree: string
  rationale: string
}

export const EXTENDED_CASES: readonly ExtendedCase[] = [
  {
    id: 'precedence-or-over-and',
    rule: 'a||b&&c',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：&& 紧于 ||，左结合；extended opt-in（ADR-0157）',
  },
  {
    id: 'precedence-and-over-or-left',
    rule: 'a&&b||c',
    usage: 'list',
    tree: '||(&&(branch, branch), branch)',
    rationale: '本仓方言（ADR-0153）：&& 紧于 ||；extended opt-in（ADR-0157）',
  },
  {
    id: 'same-op-flatten-or',
    rule: 'a||b||c',
    usage: 'list',
    tree: '||(branch, branch, branch)',
    rationale: '本仓方言（ADR-0153）：同 op 左结合展平（不嵌套同 op）；extended opt-in（ADR-0157）',
  },
  {
    id: 'same-op-flatten-and',
    rule: 'a&&b&&c',
    usage: 'list',
    tree: '&&(branch, branch, branch)',
    rationale: '本仓方言（ADR-0153）：同 op 左结合展平；extended opt-in（ADR-0157）',
  },
  {
    id: 'three-level-nest',
    rule: 'a&&b||c&&d',
    usage: 'list',
    tree: '||(&&(branch, branch), &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：三层嵌套仍按 && 紧于 ||；extended opt-in（ADR-0157）',
  },
  {
    id: 'flatten-after-and',
    rule: 'a||b&&c||d',
    usage: 'list',
    tree: '||(branch, &&(branch, branch), branch)',
    rationale: '本仓方言（ADR-0153）：|| 的同 op 展平跨过 && 子树；extended opt-in（ADR-0157）',
  },
  {
    id: 'segments-with-at',
    rule: 'a.b@text||c&&d[href]',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：@ 先于组合符，段内 @ 不参与优先级；extended opt-in（ADR-0157）',
  },
  {
    id: 'tail-replace',
    rule: 'a||b&&c##p##r',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：尾内字面不重判，组合符树与片尾分开；extended opt-in（ADR-0157）',
  },
  {
    id: 'only-one-tail',
    rule: 'a||b&&c###',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：### 只作片尾 OnlyOne 标志；extended opt-in（ADR-0157）',
  },
  {
    id: 'protected-js',
    rule: 'a||b&&c<js>x||y</js>',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：保护区先于一切，区内 || 不参与优先级；extended opt-in（ADR-0157）',
  },
  {
    id: 'protected-brace',
    rule: 'a||b&&{{x}}',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：{{}} 保护区先于一切；extended opt-in（ADR-0157）',
  },
  {
    id: 'protected-put',
    rule: '@put:{x:1}||a&&b',
    usage: 'list',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：@put 值区整体成段、不参与优先级；extended opt-in（ADR-0157）',
  },
  {
    id: 'single-branch-reverse',
    rule: '-a',
    usage: 'list',
    tree: 'branch',
    rationale: '本仓方言（ADR-0153）：无组合符时链首 - 仍是片级反向；extended opt-in（ADR-0157）',
  },
  {
    id: 'error-branch-deferred',
    rule: 'a||:badge(',
    usage: 'list',
    tree: '||(branch, error)',
    rationale: '本仓方言（ADR-0153）：|| 的非最左操作数可短路，拒收在此留延迟 error 叶；extended opt-in（ADR-0157）',
  },
  {
    id: 'multi-piece-js-after-tail',
    rule: 'a||b##p<js>x</js>##q',
    usage: 'list',
    tree: '||(branch, branch)',
    rationale: '本仓方言（ADR-0153）：片级尾逐片建树，片 1 的树仍按 && 紧于 ||（ADR-0156 片界、ADR-0157 opt-in）',
  },
  {
    id: 'multi-piece-at-js-after-tail',
    rule: 'a||b##p@js:result',
    usage: 'list',
    tree: '||(branch, branch)',
    rationale: '本仓方言（ADR-0153）：`@js:` 片与 `<js>` 片同轴，逐片建树（ADR-0156 片界、ADR-0157 opt-in）',
  },
  {
    id: 'value-usage',
    rule: 'a||b&&c',
    usage: 'value',
    tree: '||(branch, &&(branch, branch))',
    rationale: '本仓方言（ADR-0153）：优先级与用途轴无关；extended opt-in（ADR-0157）',
  },
]
