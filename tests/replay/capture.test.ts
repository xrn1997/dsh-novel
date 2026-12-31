import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { readSystemProxy, redactProxyUrl, resolveProxyUrl } from '@dsh-novel/server/services/http/proxy.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { must } from '../support/fixture.js'
import { declaresDetail } from './harness.js'
import { recordFetch, writeCapture } from './record.js'

const KEYWORD = process.env.COMPAT_KEYWORD ?? '书'

describe.skipIf(process.env.COMPAT_CAPTURE !== '1')('compat 采集', () => {
  it('逐源：真请求五步 → 录制脱敏字节与跳转元数据', { timeout: 300_000 }, async () => {
    const sourcesDir = fileURLToPath(new URL('./sources/', import.meta.url))
    const files = (await fs.readdir(sourcesDir).catch(() => [])).filter((f) => f.endsWith('.json'))
    expect(files.length, `tests/replay/sources 下没有源 JSON——先投放再采集`).toBeGreaterThan(0)
    // 出站姿态与生产/审计同口径：resolveProxyUrl（config > 环境变量 > 系统代理 > 直连）。
    // 缺这条时采集走直连——只有代理能到的站点会返回反爬/空页，采集在「正文为空」处假红
    // （正文接口直连拿到的是壳页，规则照实报零命中）。
    const proxyUrl = resolveProxyUrl({ env: process.env, systemProxy: await readSystemProxy() })
    console.log(`[compat] 源总数 ${files.length}；出站代理 ${proxyUrl ? redactProxyUrl(proxyUrl) : '(直连)'}`)
    for (const f of files) {
      const caseName = f.replace(/\.json$/, '')
      const raw = JSON.parse(await fs.readFile(path.join(sourcesDir, f), 'utf8')) as Record<string, unknown>
      const { fetchImpl, pages } = recordFetch(globalThis.fetch)
      const dir = await makeTempDir('compat-cap-')
      const svc = trackService(await ReadingService.create({ dir, fetchImpl, proxyUrl }))
      const outcome = (await svc.sources.importSource(raw))[0]
      // 一次导入必回一条回执：回执缺席即采集本身失效——响亮失败，不静默跳过这个源
      if (outcome === undefined) throw new Error(`${caseName}: 导入没有回执（importSource 返回空数组）`)
      expect(outcome.ok, `${caseName}: 导入规范化失败——${outcome.missing.map((m) => m.field).join(',')}`).toBe(true)
      // 导入不探针——采集口径与回放一致：导入后显式探一次
      const sourceId = must(outcome.sourceId, `${caseName}: 导入回执没有 sourceId`)
      const probe = (await svc.sources.probe(sourceId)).result
      expect(probe.ok, `${caseName}: 探针失败——${probe.error?.message}`).toBe(true)
      const groups = await svc.search.search(KEYWORD)
      const hit = groups.flatMap((g) => g.hits).find((h) => h.url !== null)
      expect(hit, `${caseName}: 搜索零命中（关键词 ${KEYWORD}）`).toBeTruthy()
      const bookUrl = must(
        must(hit, `${caseName}: 搜索零命中（关键词 ${KEYWORD}）`).url,
        `${caseName}: 搜索命中没有地址`,
      )
      const toc = await svc.reading.toc(sourceId, bookUrl)
      expect(toc.length, `${caseName}: 目录为空`).toBeGreaterThan(0)
      const text = await svc.reading.chapter(sourceId, bookUrl, 0)
      expect(text.length, `${caseName}: 首章正文为空`).toBeGreaterThan(0)
      // 详情面：与回放**同一份判据**（`declaresDetail`，声明即须到货）。采集侧不查这一面就会
      // 采出「采集绿、回放红」的 fixture：纯 API 源没有 ruleBookInfo，回放却按详情面的书名断言——
      // 采集必须把回放会断的每一条都先断一遍。
      const detail = await svc.reading.detail(sourceId, bookUrl)
      if (declaresDetail(raw, 'name')) {
        expect(detail.title?.trim(), `${caseName}: 详情书名为空（源声明了详情面书名规则）`).toBeTruthy()
      }
      for (const f of ['kind', 'wordCount'] as const) {
        if (declaresDetail(raw, f)) {
          expect((detail[f] ?? '').trim(), `${caseName}: 详情字段未到货：${f}`).toBeTruthy()
        }
      }
      await svc.flush()

      // 落盘：source.json 快照 + manifest（keyword 快照——采集与回放必须同关键词）+ 脱敏 pages
      const outDir = fileURLToPath(new URL(`./fixtures/${caseName}/`, import.meta.url))
      await writeCapture(outDir, raw, KEYWORD, pages)
    }
  })
})
