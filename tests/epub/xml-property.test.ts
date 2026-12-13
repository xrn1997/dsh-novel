import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EpubDocumentError } from '@dsh-novel/epub/errors.js'
import { decodeEpubXml, parseXml, xmlBudget } from '@dsh-novel/epub/xml.js'

const SEED = 20261213
const BUDGET = xmlBudget('prop.xhtml', { depth: 32, nodes: 1000 }, 'content')

function encodeUtf16Be(text: string): Buffer {
  const le = Buffer.from(text, 'utf16le')
  const out = Buffer.allocUnsafe(le.length)
  for (let i = 0; i < le.length; i += 2) {
    out[i] = le[i + 1] ?? 0
    out[i + 1] = le[i] ?? 0
  }
  return out
}

describe('EPUB XML 解码与 DOCTYPE 闸门属性测试（PBT #4）', () => {
  it('合法 UTF-16 LE / BE BOM 文档严格无损往返，奇数截断与孤立代理项抛 EpubDocumentError', () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom('a', 'b', '文', '字', ' ', '<', '>', '/', 'p', '1'),
          minLength: 1,
          maxLength: 40,
        }),
        fc.boolean(),
        (body, useBe) => {
          const payload = useBe
            ? Buffer.concat([Buffer.from([0xfe, 0xff]), encodeUtf16Be(body)])
            : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')])
          expect(decodeEpubXml(payload, BUDGET)).toBe(body)

          const truncated = Buffer.concat([payload, Buffer.from([0x41])])
          expect(() => decodeEpubXml(truncated, BUDGET)).toThrow(EpubDocumentError)
        },
      ),
      { seed: SEED, numRuns: 60 },
    )

    // 孤立高代理项 0xD800 (LE: 00 D8) 不得替换成 \uFFFD，必须按预算主语拒收
    const loneSurrogate = Buffer.from([0xff, 0xfe, 0x00, 0xd8])
    expect(() => decodeEpubXml(loneSurrogate, BUDGET)).toThrow(EpubDocumentError)
  })

  it('DOCTYPE 引号内的 [ 不误报为内部子集，真正内部子集严格拒绝', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', 'b', '1', '/', '.', '-', '[', ']'), minLength: 1, maxLength: 18 }),
        (quotedToken) => {
          const safeXml = `<!DOCTYPE html PUBLIC "-//Test//${quotedToken}//EN" "http://example.invalid/${quotedToken}.dtd"><html><body><p>ok</p></body></html>`
          const root = parseXml(safeXml, BUDGET)
          expect(root.name).toBe('html')

          const unsafeXml = `<!DOCTYPE html [<!ELEMENT p (#PCDATA)>]><html><body><p>no</p></body></html>`
          expect(() => parseXml(unsafeXml, BUDGET)).toThrow(EpubDocumentError)
        },
      ),
      { seed: SEED, numRuns: 50 },
    )
  })
})
