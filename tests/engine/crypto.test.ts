import { describe, expect, it } from 'vitest'
import { SymmetricCryptoEngine } from '@dsh-novel/engine/crypto.js'

describe('SymmetricCryptoEngine 对称加解密引擎', () => {
  it('AES-128 CBC/PKCS5 & ECB/NoPadding & CBC/ZeroPadding 与 UTF-8/字节数组密钥', () => {
    const cbc = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', '0123456789abcdef', 'fedcba9876543210')
    const b64 = cbc.encryptBase64('凡人修仙传')
    expect(cbc.decryptBase64(b64).toString('utf8')).toBe('凡人修仙传')
    const hex = cbc.encryptHex('凡人修仙传')
    expect(cbc.decryptHex(hex).toString('utf8')).toBe('凡人修仙传')

    const keyBytes = Array.from(Buffer.from('0123456789abcdef', 'utf8'))
    const ivBytes = Array.from(Buffer.from('fedcba9876543210', 'utf8'))
    const byteKeyEngine = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', keyBytes, ivBytes)
    expect(byteKeyEngine.decryptStr(b64)).toBe('凡人修仙传')
    expect(byteKeyEngine.encryptBase64('凡人修仙传')).toBe(b64)

    const u8Key = new TextEncoder().encode('0123456789abcdef')
    const u8Iv = new TextEncoder().encode('fedcba9876543210')
    const u8Engine = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', u8Key, u8Iv)
    expect(u8Engine.decryptStr(b64)).toBe('凡人修仙传')
    expect(u8Engine.encryptBase64('凡人修仙传')).toBe(b64)

    const ecbNoPad = new SymmetricCryptoEngine('AES/ECB/NoPadding', '0123456789abcdef')
    const blockHex = ecbNoPad.encryptHex('0123456789abcdef')
    expect(ecbNoPad.decryptHex(blockHex).toString('utf8')).toBe('0123456789abcdef')

    const zeroPad = new SymmetricCryptoEngine('AES/CBC/ZeroPadding', '0123456789abcdef', '0123456789abcdef')
    const zb64 = zeroPad.encryptBase64('abc')
    expect(zeroPad.decryptBase64(zb64).toString('utf8')).toBe('abc')
  })

  it('DES 与 DESede 加解密闭环及 setIv', () => {
    const des = new SymmetricCryptoEngine('DES/ECB/PKCS5Padding', '12345678')
    const b64 = des.encryptBase64('des-payload')
    expect(des.decryptBase64(b64).toString('utf8')).toBe('des-payload')

    const des3 = new SymmetricCryptoEngine('DESede/CBC/PKCS5Padding', '123456789012345678901234', '12345678')
    const hex = des3.encryptHex('3des-payload')
    expect(des3.decryptHex(hex).toString('utf8')).toBe('3des-payload')

    des3.setIv('87654321')
    expect(des3.decryptHex(hex).toString('utf8')).not.toBe('3des-payload')
  })

  it('encryptStr 与 decryptStr 严格互逆（含多字节 UTF-8 中文明文）', () => {
    const eng = new SymmetricCryptoEngine('AES/CBC/PKCS5Padding', '0123456789abcdef', 'fedcba9876543210')
    const plain = '加密正文：修仙与星辰大海 🚀'
    const cipherText = eng.encryptStr(plain)
    expect(cipherText).toBe(eng.encryptBase64(plain))
    expect(eng.decryptStr(cipherText)).toBe(plain)
  })
})
