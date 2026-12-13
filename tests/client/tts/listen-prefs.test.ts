import { describe, expect, it } from 'vitest'
import { resolveListenPrefs } from '../../../packages/client/src/tts/listen-prefs.js'

const DEFAULTS = { engineId: 'doubao', rate: 1, volume: 1 }
const STORED = { engineId: 'xiaomi', voice: 'v-x', rate: 1.5, volume: 0.6 }

/**
 * 起播参数解析链的钉子：播放层与摸鱼待机卡共用这一份，所以每条判据都同时钉「谁赢」与「音色夹带」。
 * 尤其是「显式选了与存档相同的引擎」——旧的两份实现在这里给出不同结果（UI 丢音色、播放层留音色），
 * 统一后必须与播放层一致：音色跟着引擎走，不跟着「有没有写过 engineId」走。
 */
describe('resolveListenPrefs：显式 > 存档 > 缺省', () => {
  it('四格都显式给 → 全用显式', () => {
    expect(resolveListenPrefs({ engineId: 'breeze', voice: 'v-b', rate: 2, volume: 0.3 }, STORED, DEFAULTS)).toEqual({
      engineId: 'breeze',
      voice: 'v-b',
      rate: 2,
      volume: 0.3,
    })
  })

  it('没有显式 → 存档优先于缺省', () => {
    expect(resolveListenPrefs({}, STORED, DEFAULTS)).toEqual({
      engineId: 'xiaomi',
      voice: 'v-x',
      rate: 1.5,
      volume: 0.6,
    })
  })

  it('没有存档 → 缺省；音色为空（缺省不带音色）', () => {
    expect(resolveListenPrefs({}, null, DEFAULTS)).toEqual({
      engineId: 'doubao',
      voice: null,
      rate: 1,
      volume: 1,
    })
  })

  it('显式只写一半 → 其余逐格回退（不是整份回退）', () => {
    expect(resolveListenPrefs({ rate: 2 }, STORED, DEFAULTS)).toEqual({
      engineId: 'xiaomi',
      voice: 'v-x',
      rate: 2,
      volume: 0.6,
    })
  })

  it('0 是有效值，不被 ?? 吞掉', () => {
    expect(resolveListenPrefs({ volume: 0 }, { ...STORED, rate: 0 }, DEFAULTS)).toEqual({
      engineId: 'xiaomi',
      voice: 'v-x',
      rate: 0,
      volume: 0,
    })
  })
})

describe('resolveListenPrefs：音色只跟存档引擎走', () => {
  it('显式换了引擎又没给音色 → 不带存档音色', () => {
    expect(resolveListenPrefs({ engineId: 'breeze' }, STORED, DEFAULTS).voice).toBeNull()
  })

  it('显式选了与存档相同的引擎 → 保留存档音色（与播放层同源）', () => {
    expect(resolveListenPrefs({ engineId: 'xiaomi' }, STORED, DEFAULTS).voice).toBe('v-x')
  })

  it('显式音色恒胜，哪怕引擎换了', () => {
    expect(resolveListenPrefs({ engineId: 'breeze', voice: 'v-b' }, STORED, DEFAULTS).voice).toBe('v-b')
  })

  it('显式 null 音色 = 明确不要音色，不回退存档', () => {
    expect(resolveListenPrefs({ voice: null }, STORED, DEFAULTS).voice).toBeNull()
  })
})
