import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { withoutComments } from '../without-comments.js'
import { maskRegions, TEMPLATE_MARK, XPATH_HEAD } from '../../src/engine/rule/constants.js'

const RULE = fileURLToPath(new URL('../../src/engine/rule', import.meta.url))
const files = readdirSync(RULE).filter((n) => n.endsWith('.ts'))
const codeOf = (n: string): string => withoutComments(readFileSync(join(RULE, n), 'utf8'))
const defining = (probe: string): string[] => files.filter((n) => new RegExp(probe).test(codeOf(n)))

describe('前端常量与受保护区掩码：rule/ 内只有一处定义', () => {
  it('TEMPLATE_MARK / XPATH_HEAD / maskRegions 只在 constants.ts 定义', () => {
    expect(defining('(?:const|let) TEMPLATE_MARK')).toEqual(['constants.ts'])
    expect(defining('(?:const|let) XPATH_HEAD')).toEqual(['constants.ts'])
    expect(defining('function maskRegions\\(|const maskRegions =')).toEqual(['constants.ts'])
  })
  it('掩码把受保护区替换为等长空格（行为中性验收）', () => {
    const masked = maskRegions('a<js>x@y</js>b{{z}}c@put:{k:v}d')
    expect(masked).toHaveLength('a<js>x@y</js>b{{z}}c@put:{k:v}d'.length)
    expect(masked).not.toContain('@y')
    expect(masked).not.toContain('{{')
    expect(TEMPLATE_MARK.test('x@get:{y}')).toBe(true)
    expect(TEMPLATE_MARK.test('@css:.x')).toBe(false)
    expect(XPATH_HEAD.test('//div')).toBe(true)
  })
})
