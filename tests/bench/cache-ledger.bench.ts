import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'vitest'
import { SizeLedger } from '@dsh-novel/server/services/cache/size-ledger.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'

const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'novel-bench-ledger-'))
for (let i = 0; i < 600; i++) {
  writeFileSync(path.join(cacheDir, `item-${i}.json`), '{"k":1}')
}

const regDir = mkdtempSync(path.join(os.tmpdir(), 'novel-bench-reg-'))
const sampleSources = Array.from({ length: 400 }, (_, i) => {
  const norm = normalizeSource({
    bookSourceName: `Bench ${i}`,
    bookSourceUrl: `https://bench-${i}.example`,
    ruleContent: 'id.c@text',
  }).source
  if (norm === undefined) throw new Error('normalize failed')
  return norm
})

const reg = await SourceRegistry.load(regDir)
const ids: string[] = []
await reg.edit((tx) => {
  for (const s of sampleSources) {
    ids.push(tx.add({ ok: true, missing: [], warnings: [], source: s }).id)
  }
})
await reg.flush()

const shelfDir = mkdtempSync(path.join(os.tmpdir(), 'novel-bench-shelf-'))
const shelf = await Shelf.load(shelfDir)
for (let i = 0; i < 400; i++) {
  shelf.add({
    bookKey: `https://bench.example/book/${i}`,
    sourceId: ids[i % ids.length] ?? 's0',
    title: `书 ${i}`,
  })
}
await shelf.flush()

process.once('exit', () => {
  rmSync(cacheDir, { recursive: true, force: true })
  rmSync(regDir, { recursive: true, force: true })
  rmSync(shelfDir, { recursive: true, force: true })
})

const logResult = (r: { name: string; latency: { mean: number; p99: number }; throughput: { mean: number } }): void => {
  console.log(
    `[BENCH] ${r.name} | mean=${r.latency.mean.toFixed(3)}ms | p99=${r.latency.p99.toFixed(3)}ms | ops/s=${r.throughput.mean.toFixed(1)}`,
  )
}

describe('cache ledger & registry/shelf indexing', () => {
  test('SizeLedger.prune on 600-file directory', async ({ bench }) => {
    const r = await bench('SizeLedger.prune (600 files)', async () => {
      const ledger = new SizeLedger(cacheDir, 1024 * 1024 * 1024)
      await ledger.prune()
    }).run({ time: 300 })
    logResult(r)
  })

  test('SourceRegistry 400 x get(id) + toPublic', async ({ bench }) => {
    const r = await bench('SourceRegistry 400 x get+toPublic', () => {
      for (const id of ids) {
        const s = reg.get(id)
        if (s !== undefined) reg.toPublic(s)
      }
    }).run({ time: 300 })
    logResult(r)
  })

  test('Shelf 400 x get(bookKey)', async ({ bench }) => {
    const r = await bench('Shelf 400 x get', () => {
      for (let i = 0; i < 400; i++) {
        shelf.get(`https://bench.example/book/${i}`)
      }
    }).run({ time: 300 })
    logResult(r)
  })
})
