import crypto from 'node:crypto'
import { javaEncode, textOf } from './js-utils.js'

const SUPPORTED_MODES = new Set(['cbc', 'ecb', 'ctr', 'cfb', 'ofb'])

export interface CryptoSpec {
  readonly keyAlgorithm: 'AES' | 'DES' | 'DESEDE'
  readonly mode: string
  readonly padding: 'PKCS5' | 'NOPADDING' | 'ZEROPADDING'
  readonly blockSize: number
}

/**
 * 统一对称加解密引擎（零外部依赖，基于 `node:crypto`）。
 * 支持 AES（128/192/256）、DES（通过 3DES 等价密钥扩展支持 OpenSSL 3）、DESede（3DES）；
 * 密钥与 IV 同时接受 UTF-8 字符串与原始字节数组（`number[]` / `Uint8Array`）。
 */
export class SymmetricCryptoEngine {
  readonly spec: CryptoSpec
  private readonly keyBuf: Buffer
  private ivBuf: Buffer | null

  constructor(transformation: string, key: unknown, iv?: unknown) {
    this.spec = parseTransformation(transformation)
    this.keyBuf = normalizeKeyBytes(toBytes(key), this.spec.keyAlgorithm)
    this.ivBuf = iv === undefined || iv === null || (typeof iv === 'string' && iv === '')
      ? null
      : toBytes(iv)
  }

  setIv(iv: unknown): this {
    this.ivBuf = iv === undefined || iv === null || (typeof iv === 'string' && iv === '')
      ? null
      : toBytes(iv)
    return this
  }

  decrypt(data: unknown): Buffer {
    return this.decryptBytes(decodeCipherInput(data))
  }

  decryptBase64(data: string): Buffer {
    return this.decryptBytes(Buffer.from(textOf(data), 'base64'))
  }

  decryptHex(data: string): Buffer {
    const clean = textOf(data).trim()
    if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
      throw new Error(`非法 hex 密文（长度 ${clean.length}）`)
    }
    return this.decryptBytes(Buffer.from(clean, 'hex'))
  }

  decryptStr(data: unknown): string {
    return this.decrypt(data).toString('utf8')
  }

  encrypt(data: unknown, charset?: string): Buffer {
    return this.encryptBytes(encodePlainInput(data, charset))
  }

  encryptBase64(data: unknown, charset?: string): string {
    return this.encrypt(data, charset).toString('base64')
  }

  encryptHex(data: unknown): string {
    return this.encrypt(data).toString('hex')
  }

  encryptStr(data: unknown, charset?: string): string {
    return this.encryptBase64(data, charset)
  }

  private resolveCipher(): { algo: string; key: Buffer; iv: Buffer | null } {
    const { keyAlgorithm, mode, blockSize } = this.spec
    let algo: string
    let key = this.keyBuf
    if (keyAlgorithm === 'AES') {
      if (![16, 24, 32].includes(key.length)) {
        throw new Error(`AES 密钥长度不合法（${key.length} 字节，需 16/24/32）`)
      }
      algo = `aes-${key.length * 8}-${mode}`
    } else if (keyAlgorithm === 'DES') {
      if (key.length !== 8) {
        throw new Error(`DES 密钥长度不合法（${key.length} 字节，需 8）`)
      }
      // OpenSSL 3 默认不挂单 DES，用 K||K||K 走 3DES 达成数学等价
      algo = `des-ede3-${mode}`
      key = Buffer.concat([key, key, key])
    } else {
      if (key.length !== 24) {
        throw new Error(`DESede 密钥长度不合法（${key.length} 字节，需 24）`)
      }
      algo = `des-ede3-${mode}`
    }
    const iv = mode === 'ecb' ? null : this.ivBuf
    if (mode !== 'ecb') {
      if (iv === null || iv.length !== blockSize) {
        throw new Error(`${keyAlgorithm} ${mode.toUpperCase()} 的 IV 长度不合法（${iv?.length ?? 0} 字节，需 ${blockSize}）`)
      }
    }
    return { algo, key, iv }
  }

  private decryptBytes(cipherBytes: Buffer): Buffer {
    const { algo, key, iv } = this.resolveCipher()
    try {
      const decipher = crypto.createDecipheriv(algo, key, iv)
      decipher.setAutoPadding(this.spec.padding === 'PKCS5')
      const out = Buffer.concat([decipher.update(cipherBytes), decipher.final()])
      return this.spec.padding === 'ZEROPADDING' ? stripZeroPadding(out) : out
    } catch (e) {
      throw new Error(`${this.spec.keyAlgorithm} 解密失败：${e instanceof Error ? e.message : textOf(e)}`, { cause: e })
    }
  }

  private encryptBytes(plainBytes: Buffer): Buffer {
    const { algo, key, iv } = this.resolveCipher()
    const input = this.spec.padding === 'ZEROPADDING'
      ? applyZeroPadding(plainBytes, this.spec.blockSize)
      : plainBytes
    try {
      const cipher = crypto.createCipheriv(algo, key, iv)
      cipher.setAutoPadding(this.spec.padding === 'PKCS5')
      return Buffer.concat([cipher.update(input), cipher.final()])
    } catch (e) {
      throw new Error(`${this.spec.keyAlgorithm} 加密失败：${e instanceof Error ? e.message : textOf(e)}`, { cause: e })
    }
  }
}

function parseTransformation(raw: string): CryptoSpec {
  const trimmed = raw.trim()
  const full = trimmed.includes('/') ? trimmed : `${trimmed}/ECB/PKCS5Padding`
  const parts = full.toUpperCase().split('/')
  const rawAlg = parts[0] ?? 'AES'
  const rawMode = (parts[1] ?? 'ECB').toLowerCase()
  const rawPad = parts[2] ?? 'PKCS5PADDING'

  let keyAlgorithm: CryptoSpec['keyAlgorithm']
  if (rawAlg === 'AES') keyAlgorithm = 'AES'
  else if (rawAlg === 'DES') keyAlgorithm = 'DES'
  else if (rawAlg === 'DESEDE' || rawAlg === '3DES') keyAlgorithm = 'DESEDE'
  else throw new Error(`AES 变换不支持：${raw}（支持 AES/DES/DESede）`)

  if (!SUPPORTED_MODES.has(rawMode)) {
    throw new Error(`AES 变换不支持：${raw}（支持 CBC/ECB/CTR/CFB/OFB）`)
  }

  let padding: CryptoSpec['padding']
  if (rawPad === 'PKCS5PADDING' || rawPad === 'PKCS7PADDING') padding = 'PKCS5'
  else if (rawPad === 'NOPADDING') padding = 'NOPADDING'
  else if (rawPad === 'ZEROPADDING') padding = 'ZEROPADDING'
  else throw new Error(`AES 变换不支持：${raw}（支持 PKCS5/PKCS7/NoPadding/ZeroPadding）`)

  return {
    keyAlgorithm,
    mode: rawMode,
    padding,
    blockSize: keyAlgorithm === 'AES' ? 16 : 8,
  }
}

function toBytes(input: unknown): Buffer {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input)
  if (Array.isArray(input)) {
    return Buffer.from(input.map((n) => (Number(n) || 0) & 0xff))
  }
  if (input === null || input === undefined) return Buffer.alloc(0)
  return Buffer.from(textOf(input), 'utf8')
}

function normalizeKeyBytes(key: Buffer, alg: CryptoSpec['keyAlgorithm']): Buffer {
  if (alg === 'DES' && key.length > 8) return key.subarray(0, 8)
  if (alg === 'DESEDE' && key.length > 24) return key.subarray(0, 24)
  return key
}

function decodeCipherInput(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (Array.isArray(data)) return toBytes(data)
  const str = textOf(data)
  if (str.length > 0 && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str)) {
    return Buffer.from(str, 'hex')
  }
  return Buffer.from(str, 'base64')
}

function encodePlainInput(data: unknown, charset?: string): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (Array.isArray(data)) return toBytes(data)
  const str = textOf(data)
  if (charset !== undefined && charset.trim() !== '') {
    return Buffer.from(javaEncode(str, charset))
  }
  return Buffer.from(str, 'utf8')
}

function applyZeroPadding(buf: Buffer, blockSize: number): Buffer {
  const rem = buf.length % blockSize
  if (rem === 0) return buf
  const padded = Buffer.alloc(buf.length + (blockSize - rem), 0)
  buf.copy(padded)
  return padded
}

function stripZeroPadding(buf: Buffer): Buffer {
  let end = buf.length
  while (end > 0 && buf[end - 1] === 0) end--
  return end === buf.length ? buf : buf.subarray(0, end)
}
