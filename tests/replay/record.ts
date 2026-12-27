import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import iconv from 'iconv-lite'
import {
  declaredCharsetOf,
  decodeBody,
  readBodyLimited,
  sniffCharset,
} from '@dsh-novel/server/services/http/fetcher.js'
import type { FetchedPage } from '@dsh-novel/server/services/http/fetcher.js'
import { requestUrlOf } from '../support/fetch-input.js'
import { sanitize, sourceSnapshot } from './sanitize.js'

/**
 * 录制和回放共用一份清单格式。旧字符串条目是精确 URL → UTF-8 页面（仅 GET）。
 * 新条目用方法和请求摘要定位，不把请求头、地址和正文抄到清单。只保留回放需要的响应元数据，
 * 跳转由生产 fetcher 逐跳执行，Set-Cookie 等凭据不随页落盘。
 */
interface PageMetadata {
  status: number
  contentType?: string
  location?: string
  finalUrl?: string
}
export interface Manifest {
  keyword: string
  capturedAt?: number
  pages: Record<string, string | (PageMetadata & { file: string })>
}
type RecordedPage = PageMetadata & { raw: Buffer }

export function parseManifest(text: string): Manifest {
  const value: unknown = JSON.parse(text)
  const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (
    !object(value) ||
    typeof value.keyword !== 'string' ||
    !object(value.pages) ||
    (value.capturedAt !== undefined && typeof value.capturedAt !== 'number')
  )
    throw new Error('manifest 缺 keyword/pages 或时间错误')
  for (const page of Object.values(value.pages)) {
    if (typeof page === 'string') {
      if (!/^pages\/[\w.-]+\.(?:html|json)$/.test(page)) throw new Error('manifest 旧版页面路径错误')
      continue
    }
    if (
      !object(page) ||
      typeof page.file !== 'string' ||
      !/^pages\/[\w-]+\.bin$/.test(page.file) ||
      typeof page.status !== 'number' ||
      !Number.isInteger(page.status) ||
      page.status < 200 ||
      page.status > 599 ||
      [page.contentType, page.location, page.finalUrl].some((v) => v !== undefined && typeof v !== 'string')
    ) {
      throw new Error('manifest 页面元数据错误')
    }
  }
  return {
    keyword: value.keyword,
    pages: value.pages as Manifest['pages'],
    ...(value.capturedAt === undefined ? {} : { capturedAt: value.capturedAt }),
  }
}

/** 单页和单源的录制上限。按响应流实际字节计数，不能等 clone().arrayBuffer() 吞完整页才检查。 */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024
const MAX_CASE_BYTES = 32 * 1024 * 1024

/** 供脱敏读取，解码与生产同源。 */
export function recordBodyOf(raw: Buffer, finalUrl: string, contentType: string | undefined, status = 200): string {
  const page: FetchedPage = {
    raw,
    finalUrl,
    contentType,
    charset: undefined,
    status,
    setCookie: [],
  }
  return decodeBody(page, declaredCharsetOf(contentType))
}

/** 常态按原字节回放，避免书源指定 GBK 而响应头缺席时被提前转码。脱敏改变文本时才重新编码。 */
export function sanitizedPage(raw: Buffer, contentType?: string): Buffer {
  const bom =
    raw[0] === 0xff && raw[1] === 0xfe
      ? 'utf16-le'
      : raw[0] === 0xfe && raw[1] === 0xff
        ? 'utf16-be'
        : raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
          ? 'utf8'
          : undefined
  const charset = bom ?? declaredCharsetOf(contentType) ?? sniffCharset(raw)
  const text = bom ? iconv.decode(raw, bom) : recordBodyOf(raw, 'fixture', contentType)
  const clean = sanitize(text)
  if (clean === text) return raw
  const encode = (value: string) => iconv.encode(value, charset, { addBOM: bom !== undefined })
  if (!encode(text).equals(raw)) {
    throw new Error('响应需脱敏但无法按声明编码无损往返，请人工核对编码后重新采集')
  }
  return encode(clean)
}

/** 字符串和 Request 两种调用形态按实际方法、地址及发送字节匹配。读取副本，原请求仍可交给 fetch。 */
export async function requestKeyOf(input: RequestInfo | URL, init?: RequestInit) {
  const req = new Request(input instanceof Request ? input.clone() : input, init)
  const digest = createHash('sha256').update(sanitize(req.url)).update('\0')
  if (req.body !== null) {
    const bytes = Buffer.from(await req.arrayBuffer())
    // latin1 在这里是逐字节映射，不能用 UTF-8 把不同的非 UTF-8 表单折成同一串替换字符。
    digest.update(sanitize(bytes.toString('latin1')), 'latin1')
  }
  return { key: `${req.method} ${digest.digest('hex')}`, method: req.method }
}

/** 204/205/304 与 HEAD 必须传 null，零长度 Buffer 也会被 Response 当作带体。 */
export function recordedResponse(raw: Buffer, method: string, status: number, headers: Headers, url?: string) {
  const body = method === 'HEAD' || [204, 205, 304].includes(status) ? null : new Uint8Array(raw)
  const response = new Response(body, { status, headers })
  if (url) Object.defineProperty(response, 'url', { value: url })
  return response
}

/** 采集在传输层读一次有界响应，原始字节原样交付生产链；只有落盘副本会脱敏。 */
export function recordFetch(transport: typeof globalThis.fetch) {
  const pages = new Map<string, RecordedPage>()
  let total = 0
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const { key, method } = await requestKeyOf(input, init)
    const response = await transport(input, init)
    const { status, headers } = response
    const raw = await readBodyLimited(response, key, MAX_PAGE_BYTES, init?.signal ?? undefined)
    const contentType = headers.get('content-type')
    const location = headers.get('location')
    const page: RecordedPage = { raw, status }
    if (contentType !== null) page.contentType = sanitize(contentType)
    if (location !== null) page.location = sanitize(location)
    if (response.url && response.url !== requestUrlOf(input)) page.finalUrl = sanitize(response.url)
    total += raw.byteLength - (pages.get(key)?.raw.byteLength ?? 0)
    if (total > MAX_CASE_BYTES) throw new Error(`录制超过单源大小上限 ${MAX_CASE_BYTES} 字节`)
    pages.set(key, page)
    return recordedResponse(raw, method, status, headers, response.url)
  }
  return { fetchImpl, pages }
}

export async function writeCapture(
  dir: string,
  source: unknown,
  keyword: string,
  pages: ReadonlyMap<string, RecordedPage>,
) {
  const manifest: Manifest = { keyword: sanitize(keyword), capturedAt: Date.now(), pages: {} }
  await fs.mkdir(path.join(dir, 'pages'), { recursive: true })
  await fs.writeFile(path.join(dir, 'source.json'), sourceSnapshot(source), 'utf8')
  let i = 0
  for (const [key, { raw, ...meta }] of pages) {
    const file = `pages/${i++}-${key.slice(-12)}.bin`
    await fs.writeFile(path.join(dir, file), sanitizedPage(raw, meta.contentType))
    manifest.pages[key] = { file, ...meta }
  }
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
}
