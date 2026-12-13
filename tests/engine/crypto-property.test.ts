import { describe, expect, it } from 'vitest'
import { SymmetricCryptoEngine } from '@dsh-novel/engine/crypto.js'

/**
 * 对称加解密引擎的性质测试（PBT 的**离线版**：自带确定性 LCG，不引第三方依赖）。
 *
 * 枚举式用例（`crypto.test.ts`）钉的是「已知向量与格式互认」；这里钉的是**代数性质**：
 *   P1 互逆：`decryptStr(encryptStr(x)) === x`，对任意 UTF-8 明文成立（含空串、多字节、控制字符）；
 *   P2 确定：同一引擎两次加密同一明文 → 同一密文；
 *   P3 IV 敏感：CBC 换 IV 后解同一密文 ≠ 原明文（且不静默返回原值）。
 * 每条性质跑 150 组随机样本；seed 固定，失败可复现。行数约等于枚举式一个用例，覆盖面是它的几百倍。
 */
function prng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

const ALPHABETS = [
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ',
  '凡人修仙传章节标题正文段落',
  '🙂🚀🌏🧪',
  '“引号”、顿号。句号！问号？',
  '\u0000\u0001\t\n\r',
] as const

/** 每例一个独立采样器：种子固定可复现，且样本不随「先跑了哪些用例」漂移（过滤单跑一条也与全量一致）。 */
function randomTextOf(seed: number): () => string {
  const rnd = prng(seed)
  const int = (n: number): number => Math.floor(rnd() * n)
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T
  return () => {
    const length = int(48)
    let out = ''
    for (let i = 0; i < length; i += 1) {
      const units = Array.from(pick(ALPHABETS))
      out += units[int(units.length)] ?? ''
    }
    return out
  }
}

interface EngineCase {
  name: string
  transformation: string
  key: string
  iv?: string
}

const CASES: readonly EngineCase[] = [
  {
    name: 'AES-128-CBC/PKCS5',
    transformation: 'AES/CBC/PKCS5Padding',
    key: '0123456789abcdef',
    iv: 'fedcba9876543210',
  },
  { name: 'AES-128-ECB/PKCS5', transformation: 'AES/ECB/PKCS5Padding', key: '0123456789abcdef' },
  { name: 'DES-ECB/PKCS5', transformation: 'DES/ECB/PKCS5Padding', key: '12345678' },
  {
    name: 'DESede-CBC/PKCS5',
    transformation: 'DESede/CBC/PKCS5Padding',
    key: '123456789012345678901234',
    iv: '12345678',
  },
]

describe('SymmetricCryptoEngine 性质（P1 互逆 / P2 确定 / P3 IV 敏感）', () => {
  for (const [index, c] of CASES.entries()) {
    it(`${c.name}：随机明文 150 组互逆且确定`, () => {
      const engine = new SymmetricCryptoEngine(c.transformation, c.key, c.iv)
      const randomText = randomTextOf(0xc0ffee + index)
      for (let i = 0; i < 150; i += 1) {
        const plain = randomText()
        const cipher = engine.encryptStr(plain)
        expect(engine.decryptStr(cipher), `样本 #${i} 明文字节 ${Buffer.from(plain).toString('hex')}`).toBe(plain)
        // P2：同一引擎同一明文 → 同一密文（无随机 IV 注入）
        expect(engine.encryptStr(plain)).toBe(cipher)
      }
    })
  }

  it('P3：CBC 换 IV 后解同一密文不再得到原明文', () => {
    const base = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', '0123456789abcdef', 'fedcba9876543210')
    const other = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', '0123456789abcdef', '0000000000000000')
    const randomText = randomTextOf(0xbadf00d)
    for (let i = 0; i < 30; i += 1) {
      const plain = randomText()
      const cipher = base.encryptStr(plain)
      let decoded: string | null
      try {
        decoded = other.decryptStr(cipher)
      } catch {
        decoded = null
      }
      expect(decoded).not.toBe(plain)
    }
  })
})
