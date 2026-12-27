import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseManifest, sanitizedPage } from './record.js'

/**
 * 已采 fixture 的**再脱敏**（`COMPAT_RESANITIZE=1` 门控；默认 skip，不进常规集）。
 * 脱敏规则会演进，而 fixture 一旦入库字节就该稳定（回放断言钉在它上面），
 * 不能靠「重新采集」来洗——那要赌站点脸色。本工具就地重放新规则：只改真的变了字节，跑完核对
 * 「再跑一遍零改动」（幂等）。
 * 用法：`COMPAT_RESANITIZE=1 pnpm vitest run --project compat tests/replay/resanitize.test.ts`
 */
describe.skipIf(process.env.COMPAT_RESANITIZE !== '1')('fixture 再脱敏（规则改了就重洗一遍）', () => {
  it('就地重洗每个 case 的 pages，且幂等', () => {
    const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
    if (!existsSync(fixtures)) return
    const files = new Map<string, string | undefined>()
    for (const entry of readdirSync(fixtures, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(fixtures, entry.name)
      const pages = join(dir, 'pages')
      if (!existsSync(pages)) continue
      const manifest = parseManifest(readFileSync(join(dir, 'manifest.json'), 'utf8'))
      for (const page of Object.values(manifest.pages)) {
        if (typeof page !== 'string') files.set(join(dir, page.file), page.contentType)
      }
      // 旧格式为统一 UTF-8，不能再按页面自己的 meta charset 嗅探。
      for (const f of readdirSync(pages)) {
        if (/\.(html|json)$/.test(f)) files.set(join(pages, f), 'text/plain; charset=utf-8')
      }
    }
    let touched = 0
    let again = 0
    for (const [file, ct] of files) {
      const before = readFileSync(file)
      const after = sanitizedPage(before, ct)
      if (!before.equals(after)) {
        writeFileSync(file, after)
        touched++
      }
      if (!sanitizedPage(readFileSync(file), ct).equals(after)) again++
    }
    console.log(`[compat] 再脱敏：${files.size} 个页面，改动 ${touched} 个；幂等复检残留 ${again} 个`)
    expect(again).toBe(0)
  })
})
