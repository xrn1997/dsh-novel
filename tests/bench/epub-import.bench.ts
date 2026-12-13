import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { describe, test } from 'vitest'
import { importEpub } from '@dsh-novel/epub/import.js'

const CHAPTERS = 40

function makeSyntheticEpub(): Buffer {
  const manifestItems = Array.from(
    { length: CHAPTERS },
    (_, i) => `<item id="ch${i}" href="ch${i}.xhtml" media-type="application/xhtml+xml"/>`,
  ).join('')
  const spineItems = Array.from({ length: CHAPTERS }, (_, i) => `<itemref idref="ch${i}"/>`).join('')
  const opf =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package version="3.0" xmlns="http://www.idpf.org/opf" unique-identifier="b">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>基准书</dc:title><dc:creator>测试</dc:creator></metadata>' +
    `<manifest>${manifestItems}<item id="img1" href="bad.png" media-type="image/png"/><item id="svg1" href="ornament.svg" media-type="image/svg+xml"/></manifest>` +
    `<spine>${spineItems}</spine></package>`

  const fakeJpeg = Buffer.alloc(512 * 1024, 0x11)
  fakeJpeg[0] = 0xff
  fakeJpeg[1] = 0xd8
  fakeJpeg[2] = 0xff
  fakeJpeg[3] = 0xe0
  fakeJpeg[4] = 0x00
  fakeJpeg[5] = 0x04
  fakeJpeg[6] = 0x4a
  fakeJpeg[7] = 0x46
  fakeJpeg[fakeJpeg.length - 2] = 0xff
  fakeJpeg[fakeJpeg.length - 1] = 0xd9

  const files: Zippable = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': [
      strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
      { level: 6 },
    ],
    'OEBPS/content.opf': [strToU8(opf), { level: 6 }],
    'OEBPS/bad.png': [fakeJpeg, { level: 0 }],
    'OEBPS/ornament.svg': [
      strToU8(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>',
      ),
      { level: 6 },
    ],
  }

  const body = Array.from(
    { length: 25 },
    (_, p) => `<p id="p${p}">这是用于基准测试的正文段落第 ${p} 段，包含足够的汉字字符用来评估解析开销。</p>`,
  ).join('')
  for (let i = 0; i < CHAPTERS; i++) {
    files[`OEBPS/ch${i}.xhtml`] = [
      strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第${i + 1}章</title></head><body><h1>第${i + 1}章</h1><img src="bad.png" alt="decor"/><img src="ornament.svg" alt="svg"/>${body}</body></html>`,
      ),
      { level: 6 },
    ]
  }
  return Buffer.from(zipSync(files))
}

const epubBytes = makeSyntheticEpub()

describe('epub import hot paths', () => {
  test(`importEpub (${CHAPTERS} chapters, 25 paras/ch + repeated image)`, async ({ bench }) => {
    const r = await bench(`epub.importEpub (${CHAPTERS} ch)`, async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'novel-bench-epub-'))
      try {
        await importEpub(epubBytes, dir)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }).run({ time: 400, iterations: 5 })
    console.log(
      `[BENCH] ${r.name} | mean=${r.latency.mean.toFixed(3)}ms | p99=${r.latency.p99.toFixed(3)}ms | ops/s=${r.throughput.mean.toFixed(1)}`,
    )
  })
})
