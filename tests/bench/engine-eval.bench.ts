import { describe, test } from 'vitest'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import { domHandleOf, evaluate } from '@dsh-novel/engine/index.js'
import { parseTails } from '@dsh-novel/engine/grammar.js'
import { createSourceEval } from '@dsh-novel/server/services/sources/source-eval.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import type { Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'

const TOC_ROWS = 1000
const tocHtml = `<html><body><ul id="list">${Array.from(
  { length: TOC_ROWS },
  (_, i) =>
    `<li class="row" data-idx="${i}"><a href="/ch/${i}"><span>第${i + 1}章 修行之路 ${i}</span></a><em class="meta">VIP</em></li>`,
).join('')}</ul></body></html>`

const tocDom = domHandleOf(tocHtml)
const jsonPayload = JSON.stringify({
  items: Array.from({ length: 500 }, (_, i) => ({
    id: i,
    title: i % 3 === 0 ? `第${i}章 剑道` : `番外 ${i}`,
    url: `/b/${i}`,
  })),
})

const tailChain = `${Array.from({ length: 30 }, (_, i) => `div.a${i}@span.b${i}`).join('@')}@text##\\s+## `

const sourceBase = normalizeSource({
  bookSourceName: 'BenchSource',
  bookSourceUrl: 'https://bench.example',
  ruleContent: 'id.c@text',
}).source
if (sourceBase === undefined) throw new Error('normalizeSource failed')

const benchSource: NovelSource = {
  id: 'bench-src',
  status: 'verified',
  importedAt: 0,
  ...sourceBase,
  auth: {
    cookies: { sid: 'a'.repeat(120) },
    headers: { 'X-Auth-Token': 'tok-'.repeat(20), Cookie: 'sid=abc' },
    acquiredAt: 0,
  },
}

const noopFetcher: Fetcher = {
  fetchPage: async () => {
    throw new Error('offline bench')
  },
}

const logResult = (r: { name: string; latency: { mean: number; p99: number }; throughput: { mean: number } }): void => {
  console.log(
    `[BENCH] ${r.name} | mean=${r.latency.mean.toFixed(3)}ms | p99=${r.latency.p99.toFixed(3)}ms | ops/s=${r.throughput.mean.toFixed(1)}`,
  )
}

const parsedJson = JSON.parse(jsonPayload) as unknown

const checkNonEmpty = async (label: string, p: Promise<{ kind: string }>): Promise<void> => {
  const res = await p
  if (res.kind === 'miss') throw new Error(`${label} returned miss!`)
}

await checkNonEmpty(
  'CSS :contains',
  evaluate(
    'ul#list li.row:contains(修行之路) a@text',
    { baseUrl: 'https://bench.example', html: tocHtml, dom: tocDom },
    'toc',
  ),
)
await checkNonEmpty(
  'XPath following-sibling',
  evaluate('//ul[@id="list"]/li/a/following-sibling::em/text()', {
    baseUrl: 'https://bench.example',
    html: tocHtml,
    dom: tocDom,
  }),
)
await checkNonEmpty(
  'JSONPath =~',
  evaluate('$.items[?(@.title =~ /剑道/)]', {
    baseUrl: 'https://bench.example',
    json: parsedJson,
  }),
)

describe('engine & source-eval hot paths', () => {
  test('grammar.parseTails on long @-chain (30 segments)', async ({ bench }) => {
    const r = await bench('grammar.parseTails (30 segs)', () => {
      parseTails(tailChain)
    }).run({ time: 200 })
    logResult(r)
  })

  test('compiler.compileRulePlan (uncached complex CSS chain)', async ({ bench }) => {
    const r = await bench('compiler.compileRulePlan', () => {
      compileRulePlan('ul#list li.row a@text##第|章##')
    }).run({ time: 200 })
    logResult(r)
  })

  test('evaluate CSS + :contains on 1,000-row DOM', async ({ bench }) => {
    const r = await bench('evaluate CSS :contains (1k rows)', async () => {
      await evaluate(
        'ul#list li.row:contains(修行之路) a@text',
        { baseUrl: 'https://bench.example', html: tocHtml, dom: tocDom },
        'toc',
      )
    }).run({ time: 300 })
    logResult(r)
  })

  test('evaluate XPath following-sibling on 1,000-row DOM', async ({ bench }) => {
    const r = await bench('evaluate XPath following-sibling (1k rows)', async () => {
      await evaluate('//ul[@id="list"]/li/a/following-sibling::em/text()', {
        baseUrl: 'https://bench.example',
        html: tocHtml,
        dom: tocDom,
      })
    }).run({ time: 300 })
    logResult(r)
  })

  test('evaluate JSONPath regex filter (=~) on 500 items', async ({ bench }) => {
    const r = await bench('evaluate JSONPath =~ (500 items)', async () => {
      await evaluate('$.items[?(@.title =~ /剑道/)]', {
        baseUrl: 'https://bench.example',
        json: parsedJson,
      })
    }).run({ time: 300 })
    logResult(r)
  })

  const ev = createSourceEval(noopFetcher, benchSource, { jsTimeoutMs: 5000 })
  const rows = Array.from({ length: 200 }, (_, i) => `<a href="/ch/${i}">第${i}章</a>`)

  test('sourceEval.subEval x 200 static CSS rows (with auth headers)', async ({ bench }) => {
    const r = await bench('sourceEval.subEval x 200 rows', async () => {
      const sub = ev.subEval({ vars: { k: 'v' } })
      for (const html of rows) {
        await sub('a@href', { baseUrl: 'https://bench.example', html }, 'toc', 'value')
      }
    }).run({ time: 300 })
    logResult(r)
  })
})
