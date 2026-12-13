import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PREFS, prefsStore, setPref } from '../../../packages/client/src/app/store.js'

/**
 * 摸鱼偏好（用户选择的三格）：普通阅读方式的往返记忆 `lastNormalMode`、对话流形态 `moyuStyle`、
 * 揭示节奏 `moyuReveal`。偏好住 `app/store` 的 prefsStore（唯一真相），**流式揭示的投影**另住
 * `moyu/stream.ts`——所以拆两个文件：这里只钉缺省与往返，`nextPhase` / 格式化住 `moyu-stream.test.ts`。
 */
describe('Moyu reading preferences', () => {
  beforeEach(() => setPref(DEFAULT_PREFS))

  it('defaults to the DSH stream presentation', () => {
    expect(prefsStore.get()).toMatchObject({
      readingMode: 'scroll',
      lastNormalMode: 'scroll',
      moyuStyle: 'dsh',
      moyuReveal: 'stream',
    })
  })

  it('remembers the last normal mode when entering and leaving Moyu', () => {
    setPref({ readingMode: 'page' })
    setPref({ readingMode: 'moyu' })
    expect(prefsStore.get().lastNormalMode).toBe('page')

    setPref({ readingMode: 'scroll' })
    expect(prefsStore.get().lastNormalMode).toBe('scroll')

    setPref({ readingMode: 'moyu' })
    setPref({ readingMode: 'page' })
    expect(prefsStore.get()).toMatchObject({ readingMode: 'page', lastNormalMode: 'page' })
  })
})
