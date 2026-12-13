import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 常驻文档预算（`AGENTS.md` §0）：行数与字符数上限。超限先删重复、再压缩，不靠提额。
 * 本仓比单包模板多真链路门、legado 兼容与宿主兼容约束，故上限按本仓现状定；
 * 提额只在删重复后仍必要，并在提交正文写明理由。
 * 这是结构判据，不检查文档内容；内容与路径的正确性仍归评审与 `tests/packaging.test.ts`。
 */
const BUDGETS = {
  'AGENTS.md': { lines: 200, chars: 12000 },
  'ARCHITECTURE.md': { lines: 200, chars: 12000 },
  'README.md': { lines: 420, chars: 30000 },
  'CHANGELOG.md': { lines: 600, chars: 30000 },
} as const

/** 行数按 `\n` 数：没有尾换行的最后一行也算一行。 */
const lineCountOf = (text: string): number => text.split('\n').length - (text.endsWith('\n') ? 1 : 0)

/** 字符数按 Unicode 码点数：中文算 1 个字符，不按 UTF-8 字节。 */
const charCountOf = (text: string): number => Array.from(text).length

describe('常驻文档预算', () => {
  for (const [file, budget] of Object.entries(BUDGETS)) {
    it(`${file} 在预算内`, () => {
      const text = readFileSync(file, 'utf8')
      const lines = lineCountOf(text)
      const chars = charCountOf(text)
      expect(lines, `${file}: ${lines} 行 > 预算 ${budget.lines} 行`).toBeLessThanOrEqual(budget.lines)
      expect(chars, `${file}: ${chars} 字符 > 预算 ${budget.chars} 字符`).toBeLessThanOrEqual(budget.chars)
    })
  }
})
