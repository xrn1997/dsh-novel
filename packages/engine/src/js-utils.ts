/**
 * 沙箱宿主纯工具：无 vm、无 EvalContext、无会话状态，直接可测（tests/engine/js-utils.test.ts）。
 * 纪律：本文件不进 engine barrel——仅由 js-protocol/js-sandbox 内部引用。
 */
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import iconv from 'iconv-lite'
import type { EngineValue } from './types.js'

export function md5Hex(s: string): string {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex')
}

export function md5Hex16(s: string): string {
  return md5Hex(s).slice(8, 24)
}

/**
 * 摘要算法名 → node 摘要名。书源脚本按 JCA 命名族传参（`MD5` / `SHA-256` / `HmacSHA512`），node 的族不同；
 * 名字对不上就点名抛错——**认不出就抛，绝不静默退成 md5**。刻意用显式表而不是 `crypto.getHashNames()`：
 * 后者在部分运行时不存在（实测 vitest 的 node realm 就没有），拿它当白名单会让整桥在加载期炸。
 */
const JCA_TO_NODE_HASH: Record<string, string> = {
  md5: 'md5',
  sha1: 'sha1',
  sha224: 'sha224',
  sha256: 'sha256',
  sha384: 'sha384',
  sha512: 'sha512',
  sha3224: 'sha3-224',
  sha3256: 'sha3-256',
  sha3384: 'sha3-384',
  sha3512: 'sha3-512',
  ripemd160: 'ripemd160',
}

/** `stripHmac` 为 HMAC 族而设：脚本传 `HmacSHA256`，node 的 `createHmac` 要的是摘要名 `sha256`。 */
export function jcaHashName(algorithm: string, stripHmac = false): string {
  const raw = algorithm
  const base = stripHmac ? raw.replace(/^hmac[-_]?/i, '') : raw
  const key = base.replace(/[-_\s]/g, '').toLowerCase()
  const hit = JCA_TO_NODE_HASH[key]
  if (hit === undefined) {
    throw new Error(`不支持的摘要算法：${raw}（本桥认 MD5/SHA-1/SHA-256/…/SHA3-256/…，HMAC 族写 HmacSHA256 这类名字）`)
  }
  return hit
}

export function digestHex(data: string, algorithm: string): string {
  return crypto.createHash(jcaHashName(algorithm)).update(data, 'utf8').digest('hex')
}

/** java.digestBase64Str：标准 base64、**不插换行**（带换行的 base64 会让站点拒收） */
export function digestBase64(data: string, algorithm: string): string {
  return crypto.createHash(jcaHashName(algorithm)).update(data, 'utf8').digest('base64')
}

export function hMacHex(data: string, algorithm: string, key: string): string {
  return crypto.createHmac(jcaHashName(algorithm, true), Buffer.from(key, 'utf8')).update(data, 'utf8').digest('hex')
}

export function hMacBase64(data: string, algorithm: string, key: string): string {
  return crypto.createHmac(jcaHashName(algorithm, true), Buffer.from(key, 'utf8')).update(data, 'utf8').digest('base64')
}

export function base64Encode(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64')
}

export function base64Decode(s: string): string {
  return Buffer.from(s, 'base64').toString('utf8')
}

/** 字节组 → base64（btoa 的二进制语义；与 base64Encode 的 UTF-8 语义分开） */
export function base64EncodeBytes(bytes: number[]): string {
  return Buffer.from(bytes.map((b) => b & 0xff)).toString('base64')
}

/** URLEncoder 表单编码保留集：字母数字 + `-` `_` `.` `*`（空格→`+`；`~ ! ' ( )` 一律百分号转义）。 */
const URL_ENCODER_UNRESERVED: RegExp = /[A-Za-z0-9\-_.*]/

/**
 * `java.encodeURI(str[, charset])` 宿主实现：URLEncoder 表单编码语义——空格→`+`、保留集 `A-Za-z0-9-_.*`
 * 原样，其余字符按目标 charset 的字节逐字节 `%XX`（大写）。缺省/空/UTF-8 与其余编码名**共用这一条**：
 * 第二参只决定字节编码，不是两套字符表（`~`/`!`/`'`/`(`/`)` 一律百分号转义）。
 *
 * 统一逐字符走 iconv（不再分 `encodeURIComponent` 一支）：保留字符（`/`、`&`、`=`）必须仍被转义成 `%2F`
 * 一类，逐字符再套同一张保留集正好等价于对每个字符跑一次表单编码；`iconv.encode` 对不可映射字符给替换符，
 * 比 `encodeURIComponent` 抛错更接近宿主行为。认不出的 charset **点名抛**：静默退成 UTF-8 会把关键词编成
 * 站点解不开的字节（矩阵行 `h-java-encode-uri-charset`）。
 */
export function uriEncode(s: string, enc?: string | null): string {
  const raw = enc === undefined || enc === null ? '' : enc.trim()
  const cs = raw === '' ? 'utf8' : normalizeCharset(raw)
  if (!iconv.encodingExists(cs)) throw new Error(`java.encodeURI：不支持的 charset=${raw}`)
  let out = ''
  for (const ch of s) {
    if (ch === ' ') {
      out += '+'
      continue
    }
    if (URL_ENCODER_UNRESERVED.test(ch)) {
      out += ch
      continue
    }
    for (const b of iconv.encode(ch, cs)) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

/** 十六进制串 → UTF-8 字符串；空串/奇数长/含非 hex 字符 → ''（宁空不猜） */
export function hexDecodeToString(hex: string): string {
  const clean = hex.trim()
  if (clean === '' || clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return ''
  return Buffer.from(clean, 'hex').toString('utf8')
}

/** java.hexEncodeToString 宿主实现：产出**小写**。 */
export function hexEncodeToString(utf8: string): string {
  return Buffer.from(utf8, 'utf8').toString('hex')
}

/**
 * HTML 实体反转义（**白名单近似**，不是全表）：数字引用（`&#n;` / `&#xhh;`）+ HTML4 常用命名集。
 * **未知实体原样留**——与 `engine/dom` 的实体口径同一条纪律（不猜）。用途：`java.getString` 的
 * unescape 开关（缺省 true，在已解码的取值上**再解一次**，专治 JSON API 源返回二次转义文本的站点）。
 */
const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  amp: '&',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: '\u00a0',
  iexcl: '¡',
  cent: '¢',
  pound: '£',
  curren: '¤',
  yen: '¥',
  brvbar: '¦',
  sect: '§',
  uml: '¨',
  copy: '©',
  ordf: 'ª',
  laquo: '«',
  not: '¬',
  shy: '­',
  reg: '®',
  macr: '¯',
  deg: '°',
  plusmn: '±',
  sup2: '²',
  sup3: '³',
  acute: '´',
  micro: 'µ',
  para: '¶',
  middot: '·',
  cedil: '¸',
  sup1: '¹',
  ordm: 'º',
  raquo: '»',
  frac14: '¼',
  frac12: '½',
  frac34: '¾',
  iquest: '¿',
  Agrave: 'À',
  Aacute: 'Á',
  Acirc: 'Â',
  Atilde: 'Ã',
  Auml: 'Ä',
  Aring: 'Å',
  AElig: 'Æ',
  Ccedil: 'Ç',
  Egrave: 'È',
  Eacute: 'É',
  Ecirc: 'Ê',
  Euml: 'Ë',
  Igrave: 'Ì',
  Iacute: 'Í',
  Icirc: 'Î',
  Iuml: 'Ï',
  ETH: 'Ð',
  Ntilde: 'Ñ',
  Ograve: 'Ò',
  Oacute: 'Ó',
  Ocirc: 'Ô',
  Otilde: 'Õ',
  Ouml: 'Ö',
  times: '×',
  Oslash: 'Ø',
  Ugrave: 'Ù',
  Uacute: 'Ú',
  Ucirc: 'Û',
  Uuml: 'Ü',
  Yacute: 'Ý',
  THORN: 'Þ',
  szlig: 'ß',
  agrave: 'à',
  aacute: 'á',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  aelig: 'æ',
  ccedil: 'ç',
  egrave: 'è',
  eacute: 'é',
  ecirc: 'ê',
  euml: 'ë',
  igrave: 'ì',
  iacute: 'í',
  icirc: 'î',
  iuml: 'ï',
  eth: 'ð',
  ntilde: 'ñ',
  ograve: 'ò',
  oacute: 'ó',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  divide: '÷',
  oslash: 'ø',
  ugrave: 'ù',
  uacute: 'ú',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  thorn: 'þ',
  yuml: 'ÿ',
  OElig: 'Œ',
  oelig: 'œ',
  Scaron: 'Š',
  scaron: 'š',
  tilde: '˜',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '‌',
  zwj: '‍',
  lrm: '‎',
  rlm: '‏',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  dagger: '†',
  Dagger: '‡',
  bull: '•',
  hellip: '…',
  permil: '‰',
  prime: '′',
  Prime: '″',
  overline: '‾',
  euro: '€',
  trade: '™',
  larr: '←',
  uarr: '↑',
  rarr: '→',
  harr: '↔',
  crarr: '↵',
  lceil: '⌈',
  rceil: '⌉',
  lfloor: '⌊',
  rfloor: '⌋',
  loz: '◊',
  spades: '♠',
  clubs: '♣',
  hearts: '♥',
  diams: '♦',
}

export function unescapeHtml4(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[\w:]+);?/g, (m, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isNaN(code) || !Number.isFinite(code) ? m : safeFromCodePoint(code, m)
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isNaN(code) || !Number.isFinite(code) ? m : safeFromCodePoint(code, m)
    }
    const hit = NAMED_ENTITIES[body]
    // 解不了的实体一律**原样留**；无分号尾的形态（`&nbsp` 后不跟 ;）同样不解——本表按带分号才认。
    return hit === undefined ? m : hit
  })
}

/** 码点越界/代理区/非法 → 原样留（不猜、不产出乱码字符） */
function safeFromCodePoint(code: number, fallback: string): string {
  if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return fallback
  try {
    return String.fromCodePoint(code)
  } catch {
    return fallback
  }
}

/**
 * 相对地址绝对化（五条口径）：① base 空 → 返回 trim 后的相对串（**不猜**成任何站点）；② base 先剥 `,` 之后
 * 的请求选项；③ 已是绝对地址 / data URI → 原样；④ `javascript` 开头 → 空串；⑤ 其余按 base 解析，失败回退
 * trim 原串。桥侧承接 `getString(..., isUrl=true)`：base 传 EvalContext.baseUrl（重定向落地地址不在这一步
 * 的上下文里，以规则求值的 base 为最近似，差异记在矩阵 `h-abs-urls`）。
 */
export function absolutizeUrl(base: string | null | undefined, relative: string): string {
  const rel = relative.trim()
  if (base === undefined || base === null || base === '') return rel
  const baseUrl = base.split(',')[0]
  if (/^(?:https?|ftp|file|mailto|tel):/i.test(rel) || /^data:/i.test(rel)) return rel
  if (rel.startsWith('javascript')) return ''
  try {
    return new URL(rel, baseUrl).toString()
  } catch {
    return rel
  }
}

/** 时间格式化：yyyy/MM/dd HH:mm（utc 标志决定取 UTC 还是本地分量；非法输入 → ''） */
export function fmtTime(ts: number | string, utc: boolean): string {
  const d = new Date(Number(ts))
  if (Number.isNaN(d.getTime())) return ''
  const p2 = (n: number) => String(n).padStart(2, '0')
  const y = utc ? d.getUTCFullYear() : d.getFullYear()
  const mo = utc ? d.getUTCMonth() : d.getMonth()
  const da = utc ? d.getUTCDate() : d.getDate()
  const h = utc ? d.getUTCHours() : d.getHours()
  const mi = utc ? d.getUTCMinutes() : d.getMinutes()
  return `${y}/${p2(mo + 1)}/${p2(da)} ${p2(h)}:${p2(mi)}`
}

/** 形状不可知的值 → 单串（`String(v)` 的**唯一实现**）：只用于**过线原值**（引导层 JSON.parse 出来的脚本
 *  实参、脚本返回值、宿主响应载荷）。对象走到这里得到 JS 默认串化（`[object Object]`，与脚本侧同口径）。
 *  与 `no-base-to-string` 的分界：那条管「已知可能为对象却直接串化」，这里入参是 unknown，串化是兜底口径。 */
export function textOf(v: unknown): string {
  return String(v)
}

/** 抛错值 → 文案（`err.message` 有就用它，否则按脚本侧口径串化原值）——脚本可 `throw { message, stack }`，
 *  worker 边界回来的也是这个形状，故不假定它是 Error 实例。 */
export function messageOf(e: unknown): string {
  const message = e !== null && typeof e === 'object' ? (e as { message?: unknown }).message : undefined
  return message === undefined || message === null ? textOf(e) : textOf(message)
}

/** EngineValue → 单串（**唯一实现**；nodes 两种宿主口径由参数显式区分）。nodesMode：'inner' = `html()`
 *  （java.getString 口径，默认）；'outer' = `toString()`（@js host.result 口径）。 */
export function engineValueToString(v: EngineValue, nodesMode: 'inner' | 'outer' = 'inner'): string {
  switch (v.kind) {
    case 'value':
      return v.text
    case 'list':
      return v.items.join('\n')
    case 'matches':
      return v.rows.map((r) => r.join('\t')).join('\n')
    case 'nodes':
      return (nodesMode === 'outer' ? v.nodes.toString() : v.nodes.html()) ?? ''
    case 'miss':
      return ''
  }
}

/** EngineValue → 串数组（java.getStringList 口径：value 按换行切分并滤空行） */
export function engineValueToStrings(v: EngineValue): string[] {
  switch (v.kind) {
    case 'value':
      return v.text.split('\n').filter((s) => s !== '')
    case 'list':
      return v.items
    case 'matches':
      return v.rows.map((r) => r.join('\t'))
    case 'nodes': {
      const html = v.nodes.html() ?? ''
      return html ? [html] : []
    }
    case 'miss':
      return []
  }
}

/**
 * PNG → ARGB 像素数组（`Packages.android.graphics.BitmapFactory.decodeStream` 宿主实现）。不引外部位图解码
 * 库，以 node:zlib 解 IDAT + 逐行去滤波自实现——位深 1/2/4/8/16、颜色类型 0/2/3/4/6、tRNS 透明、非隔行。
 * 隔行（Adam7）/未知滤波/数据不足 → 抛错（给错位像素比报错坏得多）。
 *
 * `maxPixels`：像素数上限，**在 IHDR 处判**（尺寸读出即定；膨胀 + 逐行去滤波才是重活）。缺省不设上限。
 */
export function decodePngToArgb(
  bytes: Uint8Array,
  maxPixels?: number,
): { width: number; height: number; pixels: number[] } {
  const fail = (msg: string): never => {
    throw new Error(`PNG 解码失败：${msg}`)
  }
  // 逐字节读口：越界在这里是**真实输入状态**（chunk 截断 / 尺寸与数据不符），走本函数已有的抛错通道。
  const byte = (src: Uint8Array, at: number, what: string): number =>
    src[at] ?? fail(`${what} 越界（偏移 ${at}，长度 ${src.length}）`)
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) fail('不是 PNG 数据')
  let pos = 8
  let width = 0,
    height = 0,
    bitDepth = 8,
    colorType = 6,
    interlace = 0
  let palette: Uint8Array | null = null
  let trns: Uint8Array | null = null
  const idat: Buffer[] = []
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  while (pos + 8 <= bytes.length) {
    const len = dv.getUint32(pos)
    const type = String.fromCharCode(
      byte(bytes, pos + 4, 'chunk 类型'),
      byte(bytes, pos + 5, 'chunk 类型'),
      byte(bytes, pos + 6, 'chunk 类型'),
      byte(bytes, pos + 7, 'chunk 类型'),
    )
    const dataStart = pos + 8
    if (dataStart + len + 4 > bytes.length) fail(`chunk ${type} 越界`)
    const data = bytes.subarray(dataStart, dataStart + len)
    if (type === 'IHDR') {
      width = dv.getUint32(dataStart)
      height = dv.getUint32(dataStart + 4)
      bitDepth = byte(data, 8, 'IHDR 位深')
      colorType = byte(data, 9, 'IHDR 颜色类型')
      interlace = byte(data, 12, 'IHDR 隔行标志')
    } else if (type === 'PLTE') palette = data.slice()
    else if (type === 'tRNS') trns = data.slice()
    else if (type === 'IDAT') idat.push(Buffer.from(data))
    else if (type === 'IEND') break
    pos = dataStart + len + 4
  }
  if (width === 0 || height === 0) fail('IHDR 缺失或尺寸为 0')
  if (maxPixels !== undefined && width * height > maxPixels)
    fail(`图片过大（${width}×${height}）——超过 ${maxPixels} 像素上限（尺寸读出即判，未解像素）`)
  if (interlace !== 0) fail('暂不支持隔行（Adam7）PNG——请换非隔行源图')
  const channelsOf: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
  // 认不出的颜色类型不猜通道数：按本函数已有的抛错通道点名
  const channels = channelsOf[colorType] ?? fail(`未知颜色类型 ${colorType}`)
  if (![1, 2, 4, 8, 16].includes(bitDepth)) fail(`未知位深 ${bitDepth}`)
  if (bitDepth === 16 && colorType === 3) fail('调色板不支持 16 位')

  let raw: Buffer
  try {
    raw = zlib.inflateSync(Buffer.concat(idat))
  } catch (e) {
    return fail(`IDAT 膨胀失败（${String(e)}）`)
  }

  const bitPerPx = channels * bitDepth
  const rowBytes = Math.ceil((width * bitPerPx) / 8)
  const bpp = Math.max(1, Math.ceil(bitPerPx / 8)) // 滤波器参照字节宽度（子字节位深按 1）
  if (raw.length < height * (rowBytes + 1)) fail(`IDAT 数据不足（${raw.length} < ${height * (rowBytes + 1)}）`)

  // 逐行去滤波（Sub/Up/Average/Paeth，PNG 规范标准式）
  const img = Buffer.alloc(height * rowBytes)
  for (let y = 0; y < height; y++) {
    const ft = byte(raw, y * (rowBytes + 1), 'IDAT 滤波类型字节')
    const src = y * (rowBytes + 1) + 1
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? byte(img, y * rowBytes + x - bpp, '去滤波左参照') : 0
      const b = y > 0 ? byte(img, (y - 1) * rowBytes + x, '去滤波上参照') : 0
      const c = x >= bpp && y > 0 ? byte(img, (y - 1) * rowBytes + x - bpp, '去滤波左上参照') : 0
      const v = byte(raw, src + x, 'IDAT 行数据')
      let out: number
      switch (ft) {
        case 0:
          out = v
          break
        case 1:
          out = v + a
          break
        case 2:
          out = v + b
          break
        case 3:
          out = v + ((a + b) >> 1)
          break
        case 4:
          out = v + paeth(a, b, c)
          break
        default:
          return fail(`未知滤波类型 ${ft}（第 ${y} 行）`)
      }
      img[y * rowBytes + x] = out & 0xff
    }
  }

  // 位深采样 → 8 位 → ARGB
  const sampleAt = (row: number, col: number, ch: number): number => {
    const idx = col * channels + ch
    if (bitDepth === 8) return byte(img, row * rowBytes + idx, '采样点')
    if (bitDepth === 16) return byte(img, row * rowBytes + idx * 2, '采样点') // 取高字节（16→8 常规降采样）
    const bitPos = idx * bitDepth
    const byteVal = byte(img, row * rowBytes + (bitPos >> 3), '位深采样字节')
    const shift = 8 - bitDepth - (bitPos & 7)
    return (byteVal >> shift) & ((1 << bitDepth) - 1)
  }
  const maxValue = bitDepth >= 8 ? 255 : (1 << bitDepth) - 1
  const scale = (v: number): number => (maxValue === 255 ? v : Math.round((v * 255) / maxValue))

  const pixels = new Array<number>(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r: number,
        g: number,
        b: number,
        al = 255
      if (colorType === 3) {
        const pi = sampleAt(y, x, 0)
        if (palette === null) throw new Error('PNG 解码失败：调色板颜色类型缺 PLTE chunk')
        if (pi * 3 + 2 >= palette.length) throw new Error(`PNG 解码失败：调色板索引 ${pi} 越界`)
        r = byte(palette, pi * 3, '调色板')
        g = byte(palette, pi * 3 + 1, '调色板')
        b = byte(palette, pi * 3 + 2, '调色板')
        if (trns !== null && pi < trns.length) al = byte(trns, pi, '透明色表')
      } else if (colorType === 0) {
        r = g = b = scale(sampleAt(y, x, 0))
        if (trns !== null && trns.length >= 2) {
          const key = (byte(trns, 0, '透明色键') << 8) | byte(trns, 1, '透明色键')
          if (sampleAt(y, x, 0) === (bitDepth === 16 ? key >> 8 : key)) al = 0
        }
      } else if (colorType === 4) {
        r = g = b = scale(sampleAt(y, x, 0))
        al = scale(sampleAt(y, x, 1))
      } else if (colorType === 2) {
        r = scale(sampleAt(y, x, 0))
        g = scale(sampleAt(y, x, 1))
        b = scale(sampleAt(y, x, 2))
        if (trns !== null && trns.length >= 6) {
          const kr = (byte(trns, 0, '透明色键') << 8) | byte(trns, 1, '透明色键')
          const kg = (byte(trns, 2, '透明色键') << 8) | byte(trns, 3, '透明色键')
          const kb = (byte(trns, 4, '透明色键') << 8) | byte(trns, 5, '透明色键')
          const key16 = sampleAt(y, x, 0) === kr >> 8 && sampleAt(y, x, 1) === kg >> 8 && sampleAt(y, x, 2) === kb >> 8
          const key8 = r === kr >> 8 && g === kg >> 8 && b === kb >> 8
          if (bitDepth === 16 ? key16 : key8) al = 0
        }
      } else {
        // colorType 6
        r = scale(sampleAt(y, x, 0))
        g = scale(sampleAt(y, x, 1))
        b = scale(sampleAt(y, x, 2))
        al = scale(sampleAt(y, x, 3))
      }
      pixels[y * width + x] = (al << 24) | (r << 16) | (g << 8) | b
    }
  }
  return { width, height, pixels }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a),
    pb = Math.abs(p - b),
    pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** charset 名归一（legado 书源脚本传 `ISO8859_1` 这类别名）：剥分隔符小写后查表，未命中回传原名交给
 *  iconv 判定（encodingExists 不成立 → 调用方如实报错，不猜编码）。 */
export function normalizeCharset(raw: string): string {
  const s = raw
    .trim()
    .replace(/[-_\s]/g, '')
    .toLowerCase()
  if (s === '' || s === 'utf8' || s === 'utf8bom') return 'utf8'
  if (s === 'iso88591' || s === 'latin1') return 'latin1' // 字节往返必须无损（downloadFile↔readTxtFile）
  if (s === 'ascii' || s === 'usascii') return 'ascii'
  if (s === 'gbk' || s === 'gb2312' || s === 'gb18030') return raw.trim().toUpperCase()
  return raw.trim()
}

/** 字符串 → 字节（`java.strToBytes` 宿主实现）。未知 charset → 抛错（不拿 UTF-8 冒充）。 */
export function javaEncode(s: string, charset: string): Uint8Array {
  const cs = normalizeCharset(charset)
  if (cs === 'utf8' || cs === 'latin1' || cs === 'ascii') return new Uint8Array(Buffer.from(s, cs))
  if (!iconv.encodingExists(cs)) throw new Error(`不支持的 charset=${charset}`)
  return new Uint8Array(iconv.encode(s, cs))
}

/** 字节 → 字符串（`java.readTxtFile` 宿主实现）。未知 charset → 抛错。 */
export function javaDecode(bytes: Uint8Array, charset: string): string {
  const cs = normalizeCharset(charset)
  if (cs === 'utf8' || cs === 'latin1' || cs === 'ascii') return Buffer.from(bytes).toString(cs)
  if (!iconv.encodingExists(cs)) throw new Error(`不支持的 charset=${charset}`)
  return iconv.decode(Buffer.from(bytes), cs)
}

// ── 中文数字（chineseNumToInt / toNumChapter 共用的一条算法）────────────────────────────
// 口径钉在这条算法上：`一千一` 按它算出 1100（末位跟在「千」后按「补一位」处理），`一千二百` 是 1200——
// 换一套算法会静默改掉输入脚本的排序与标题规整结果，这里交付的是格式口径而不是数学正确。
const CHN_MAP: Record<string, number> = {}
for (const [i, ch] of Array.from('零一二三四五六七八九十').entries()) CHN_MAP[ch] = i
for (const [i, ch] of Array.from('〇壹贰叁肆伍陆柒捌玖拾').entries()) CHN_MAP[ch] = i
Object.assign(CHN_MAP, { 两: 2, 百: 100, 佰: 100, 千: 1000, 仟: 1000, 万: 10000, 萬: 10000, 亿: 100000000 })

/** 中文数字 → 整数；含认不出的字符 → -1（失败给哨兵值，不抛错） */
export function chineseNumToInt(chNum: string): number {
  const cn = Array.from(chNum)
  let result = 0
  let tmp = 0
  let billion = 0
  for (let i = 0; i < cn.length; i++) {
    const ch = cn[i]
    if (ch === undefined) return -1
    const num = CHN_MAP[ch]
    if (num === undefined) return -1
    if (num === 100000000) {
      result = (result + tmp) * num
      billion = billion * 100000000 + result
      result = 0
      tmp = 0
    } else if (num === 10000) {
      result = (result + tmp) * num
      tmp = 0
    } else if (num >= 10) {
      if (tmp === 0) tmp = 1
      result += num * tmp
      tmp = 0
    } else {
      // 上一位的数值（`一千一` 要按「补一位」读成 1100）：i >= 2 时 i-1 必在界内且已过 CHN_MAP 那关。
      const prevCh = cn[i - 1]
      const prev = prevCh === undefined ? 0 : (CHN_MAP[prevCh] ?? 0)
      tmp = i >= 2 && i === cn.length - 1 && prev > 10 ? (num * prev) / 10 : tmp * 10 + num
    }
  }
  return result + tmp + billion
}

/** 字符串 → 整数（先半角化后 parseInt，失败走中文数字；空 → -1） */
export function stringToInt(str: string): number {
  const num = str.replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10)).replace(/\s+/g, '')
  if (num === '') return -1
  return /^-?\d+$/.test(num) ? Number(num) : chineseNumToInt(num)
}

/** java.toNumChapter：把标题里第一个「第…章」的数字段换成阿拉伯数字，无匹配原样返回 */
export function toNumChapter(s: string): string {
  const m = /(第)(.+?)(章)/.exec(s)
  if (m === null) return s
  const head = m[1]
  const body = m[2]
  const tail = m[3]
  if (head === undefined || body === undefined || tail === undefined) return s
  return `${head}${stringToInt(body)}${tail}`
}
