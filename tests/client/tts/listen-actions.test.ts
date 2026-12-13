import { describe, expect, it } from 'vitest'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { listenErrorReporter, runListen } from '../../../packages/client/src/tts/listen-actions.js'
import { TtsPlayerError } from '../../../packages/client/src/tts/listen-session.js'

/**
 * 动作面公共件的钉子：四个表面共用同一套失败上报与异步收口，措辞只经 `ttsErrorMessage`。
 * 播放/暂停的判据在组件用例里钉（按钮与键盘各有一条），这里只钉纯件。
 */
describe('listenErrorReporter', () => {
  it('播放层错误码翻成人话，不把裸码交出去', () => {
    const seen: string[] = []
    const report = listenErrorReporter(zhTranslate, (message) => {
      seen.push(message)
    })
    report(new TtsPlayerError('TTS_NO_VOICES'))
    expect(seen).toEqual([zhTranslate('tts.error.noVoices')])
    expect(seen[0]).not.toContain('TTS_NO_VOICES')
  })

  it('非播放层错误走 describeError（服务端理由原样是人话）', () => {
    const seen: string[] = []
    const report = listenErrorReporter(zhTranslate, (message) => {
      seen.push(message)
    })
    report(new Error('第五章读取失败'))
    expect(seen[0]).toContain('第五章读取失败')
  })
})

describe('runListen', () => {
  it('成功不发报', async () => {
    const seen: unknown[] = []
    runListen(Promise.resolve(), (e) => {
      seen.push(e)
    })
    await Promise.resolve()
    expect(seen).toHaveLength(0)
  })

  it('失败接住并上报一次（不产生未处理的 rejection）', async () => {
    const seen: unknown[] = []
    const error = new Error('boom')
    runListen(Promise.reject(error), (e) => {
      seen.push(e)
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([error])
  })
})
