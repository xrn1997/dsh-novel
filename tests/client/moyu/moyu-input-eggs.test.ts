// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react'
import { createElement, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachMoyuInputEggs, matchMoyuInputEgg } from '../../../packages/client/src/moyu/input-eggs.js'
import { MoyuComposerInput } from '../../../packages/client/src/moyu/views/MoyuComposerInput.js'
import type { MoyuComposerInputProps } from '../../../packages/client/src/moyu/views/MoyuComposerInput.js'

interface FakeAnimation {
  cancel: ReturnType<typeof vi.fn>
  onfinish: ((this: Animation, ev: AnimationPlaybackEvent) => void) | null
  oncancel: ((this: Animation, ev: AnimationPlaybackEvent) => void) | null
}

function replaceProperty(target: object, key: string, value: unknown): () => void {
  const prev = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { value, configurable: true, writable: true })
  return () => {
    if (prev === undefined) Reflect.deleteProperty(target, key)
    else Object.defineProperty(target, key, prev)
  }
}

function stubDomMeasurement(animations: FakeAnimation[]): () => void {
  const restoreRects = replaceProperty(Range.prototype, 'getClientRects', function (this: Range) {
    const start = this.startOffset
    const left = 100 + start * 8
    return [{ left, right: left + 8, top: 200, bottom: 220 }] as unknown as DOMRectList
  })
  const restoreAnimate = replaceProperty(
    Element.prototype,
    'animate',
    vi.fn(() => {
      const anim: FakeAnimation = { cancel: vi.fn(), onfinish: null, oncancel: null }
      animations.push(anim)
      return anim as unknown as Animation
    }),
  )
  return () => {
    restoreRects()
    restoreAnimate()
  }
}

function mountTextarea(inStage = true): { stage: HTMLDivElement; textarea: HTMLTextAreaElement } {
  const stage = document.createElement('div')
  if (inStage) stage.setAttribute('data-novel-moyu', '')
  const textarea = document.createElement('textarea')
  stage.append(textarea)
  document.body.append(stage)
  return { stage, textarea }
}

function setValueAndCaret(el: HTMLTextAreaElement, value: string, caret = value.length): void {
  el.value = value
  el.selectionStart = caret
  el.selectionEnd = caret
}

describe('matchMoyuInputEgg', () => {
  it('命中三个彩蛋短语并忽略大小写与不换行空格', () => {
    expect(matchMoyuInputEgg('swarm it', 8)).toEqual({ kind: 'swarm', length: 8 })
    expect(matchMoyuInputEgg('SWARM\u00a0IT', 8)).toEqual({ kind: 'swarm', length: 8 })
    expect(matchMoyuInputEgg('let us zerg it', 14)).toEqual({ kind: 'zerg', length: 7 })
    expect(matchMoyuInputEgg('time to MegaCook!', 16)).toEqual({ kind: 'megacook', length: 8 })
  })

  it('遵守词边界：左右紧接词字符或非 ASCII 大小写折叠字符时不误触发', () => {
    expect(matchMoyuInputEgg('aswarm it', 9)).toBeNull()
    expect(matchMoyuInputEgg('1megacook', 9)).toBeNull()
    expect(matchMoyuInputEgg('_zerg it', 8)).toBeNull()
    expect(matchMoyuInputEgg('megacooked', 8)).toBeNull()
    expect(matchMoyuInputEgg('swarm it_now', 8)).toBeNull()
    expect(matchMoyuInputEgg('𠮷megacook', 10)).toBeNull()
    expect(matchMoyuInputEgg('a𠮷megacook', 11)).toBeNull()
    expect(matchMoyuInputEgg('megacook𠮷', 8)).toBeNull()
    expect(matchMoyuInputEgg('\u017Fwarm it', 9)).toBeNull()
    expect(matchMoyuInputEgg('megacoo\u212A', 8)).toBeNull()
  })

  it('在文本中间命中且右侧为标点或空白时触发，越界返回 null', () => {
    expect(matchMoyuInputEgg('试试，swarm it！', 11)).toEqual({ kind: 'swarm', length: 8 })
    expect(matchMoyuInputEgg('🔥megacook', 10)).toEqual({ kind: 'megacook', length: 8 })
    expect(matchMoyuInputEgg('megacook🔥', 8)).toEqual({ kind: 'megacook', length: 8 })
    expect(matchMoyuInputEgg('swarm it', 0)).toBeNull()
    expect(matchMoyuInputEgg('swarm it', 99)).toBeNull()
  })
})

describe('attachMoyuInputEggs', () => {
  let animations: FakeAnimation[]
  let restoreDom: () => void
  let restoreRaf: () => void
  let restoreCancelRaf: () => void
  let restoreMatchMedia: () => void
  let rafQueue: Map<number, FrameRequestCallback>
  let nextRafId: number

  const flushRaf = (): void => {
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) cb(0)
  }

  beforeEach(() => {
    animations = []
    restoreDom = stubDomMeasurement(animations)
    rafQueue = new Map()
    nextRafId = 0
    restoreRaf = replaceProperty(window, 'requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++nextRafId
      rafQueue.set(id, cb)
      return id
    })
    restoreCancelRaf = replaceProperty(window, 'cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })
    restoreMatchMedia = replaceProperty(
      window,
      'matchMedia',
      vi.fn(() => ({ matches: false }) as MediaQueryList),
    )
  })

  afterEach(() => {
    restoreDom()
    restoreRaf()
    restoreCancelRaf()
    restoreMatchMedia()
    document.body.innerHTML = ''
  })

  it('输入框组件挂载时接上监听，卸载时撤层并取消在途动画', () => {
    function Harness() {
      const inputRef = useRef<HTMLTextAreaElement | null>(null)
      const [draft, setDraft] = useState('')
      const props: MoyuComposerInputProps = {
        t: (key) => key,
        draft,
        composing: false,
        setComposing: () => {},
        draftSegments: [],
        claimHint: null,
        mirrorRef: { current: null },
        inputRef,
        placeholder: '',
        disabled: false,
        showPlaceholder: false,
        menu: null,
        setMenu: () => {},
        setDraftText: (text) => {
          setDraft(text)
          return true
        },
        setToast: () => {},
        addDraftFiles: () => {},
        submitComposer: () => {},
        commandController: null,
        popupController: null,
        popupNav: { move: () => {}, pick: async () => {} },
        onModelPicked: () => {},
        onPermissionPicked: () => {},
      }
      return createElement('div', { 'data-novel-moyu': '' }, createElement(MoyuComposerInput, props))
    }

    const view = render(createElement(Harness))
    const textarea = view.container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (textarea === null) return

    fireEvent.input(textarea, { target: { value: 'megacook' } })
    flushRaf()
    expect(view.container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

    view.unmount()
    expect(view.container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    expect(animations.every((anim) => anim.cancel.mock.calls.length === 1)).toBe(true)
  })

  it('三类触发词在舞台根内挂出对应数量的排印动画层并在收尾后自动清理', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    const cases: ReadonlyArray<{ text: string; svgCount: number; animCount: number }> = [
      // swarm it：7 个非空字母，每枚光标 2 个 SVG（箭头 + 点击星芒），3 段动画（deploy / aim / click）
      { text: 'swarm it', svgCount: 14, animCount: 21 },
      // zerg it：4 只星际跳虫，每只 1 个 SVG + 4 段动画（主轨迹 + 前后肢步态 + 双镰颠簸）
      { text: 'zerg it', svgCount: 4, animCount: 16 },
      // megacook：8 个烤红字母动画 + 1 缕蒸汽 SVG 及其动画
      { text: 'megacook', svgCount: 1, animCount: 9 },
    ]
    for (const item of cases) {
      animations.length = 0
      setValueAndCaret(textarea, item.text)
      textarea.dispatchEvent(new Event('input'))
      flushRaf()

      const layers = stage.querySelectorAll('[aria-hidden="true"]')
      expect(layers).toHaveLength(1)
      expect(layers[0]?.querySelectorAll('svg')).toHaveLength(item.svgCount)
      expect(animations).toHaveLength(item.animCount)
      expect(textarea.value).toBe(item.text)
      expect(textarea.selectionStart).toBe(item.text.length)
      expect(textarea.selectionEnd).toBe(item.text.length)

      const settled = animations.find((anim) => anim.onfinish !== null)
      expect(settled).toBeDefined()
      settled?.onfinish?.call(settled as unknown as Animation, {} as AnimationPlaybackEvent)
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    }

    detach()
  })

  it('同款彩蛋重复触发时会先替换旧层，不叠罗汉', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'swarm it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    const firstBatch = [...animations]
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    expect(firstBatch.every((anim) => anim.cancel.mock.calls.length === 1)).toBe(true)

    detach()
  })

  it('系统开启减少动态效果、禁用态或存在选区时不触发', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    const reduceMotion = vi.fn(() => ({ matches: true }) as MediaQueryList)
    window.matchMedia = reduceMotion
    setValueAndCaret(textarea, 'swarm it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(reduceMotion).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)')
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList)
    textarea.disabled = true
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    textarea.disabled = false
    textarea.selectionStart = 0
    textarea.selectionEnd = 8
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    textarea.readOnly = true
    setValueAndCaret(textarea, 'swarm it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    textarea.readOnly = false

    detach()
  })

  it('swarm / zerg 在删改、滚动或禁用后也会立即撤层', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    for (const text of ['swarm it', 'zerg it']) {
      setValueAndCaret(textarea, text)
      textarea.dispatchEvent(new Event('input'))
      flushRaf()
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

      setValueAndCaret(textarea, text.slice(0, -1))
      textarea.dispatchEvent(new Event('input'))
      flushRaf()
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    }

    setValueAndCaret(textarea, 'zerg it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    textarea.dispatchEvent(new Event('scroll'))
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    setValueAndCaret(textarea, 'swarm it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    textarea.disabled = true
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    detach()
  })

  it('删除与组合中输入不触发；compositionend 上屏触发并在卸载时取消全部动画', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'megacook')
    const deleteEvent = new Event('input')
    Object.defineProperty(deleteEvent, 'inputType', { value: 'deleteContentBackward' })
    textarea.dispatchEvent(deleteEvent)
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    const composingEvent = new Event('input')
    Object.defineProperty(composingEvent, 'isComposing', { value: true })
    textarea.dispatchEvent(composingEvent)
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    const canceledComposition = new Event('compositionend')
    Object.defineProperty(canceledComposition, 'data', { value: '' })
    textarea.dispatchEvent(canceledComposition)
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    textarea.dispatchEvent(new Event('compositionend'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

    detach()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    expect(animations.every((anim) => anim.cancel.mock.calls.length === 1)).toBe(true)
  })

  it('同帧内插入后紧接删除或开始组合会取消待决帧；卸载同样取消未执行帧', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'megacookx')
    const insertEvent = new Event('input')
    Object.defineProperty(insertEvent, 'inputType', { value: 'insertText' })
    textarea.dispatchEvent(insertEvent)

    setValueAndCaret(textarea, 'megacook')
    const deleteEvent = new Event('input')
    Object.defineProperty(deleteEvent, 'inputType', { value: 'deleteContentBackward' })
    textarea.dispatchEvent(deleteEvent)
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    textarea.dispatchEvent(insertEvent)
    textarea.dispatchEvent(new Event('compositionstart'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    textarea.dispatchEvent(insertEvent)
    detach()
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
  })

  it('megacook 烤红叠层显式复制字体与内边距长属性，且在清稿、续接词字符或滚动时立即撤除', () => {
    const { stage, textarea } = mountTextarea(true)
    textarea.style.fontFamily = 'serif'
    textarea.style.fontSize = '16px'
    textarea.style.paddingTop = '4px'
    textarea.style.paddingLeft = '14px'
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'megacook')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()

    const layer = stage.querySelector('[aria-hidden="true"]')
    const flow = Array.from(layer?.querySelectorAll<HTMLElement>('div') ?? []).find(
      (node) => node.textContent === 'megacook' && node.childElementCount === 8,
    )
    expect(flow?.style.fontSize).toBe('16px')
    expect(flow?.style.fontFamily).toBe('serif')
    expect(flow?.style.paddingTop).toBe('4px')
    expect(flow?.style.paddingLeft).toBe('14px')

    // 词尾加空格续打同行的其他字时，原词位未动，叠层保留
    setValueAndCaret(textarea, 'megacook ok')
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

    // 紧接字母构成新词时立即撤层，避免重影
    setValueAndCaret(textarea, 'megacooked')
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    // 重新触发后提交清稿（不发 input 事件）也会在下一帧立即撤层
    setValueAndCaret(textarea, 'megacook')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    setValueAndCaret(textarea, '')
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    // 输入框因换行上移时下一帧立即撤层
    let boxTop = 200
    const restoreRect = replaceProperty(textarea, 'getBoundingClientRect', () => ({
      left: 100,
      top: boxTop,
      right: 300,
      bottom: boxTop + 36,
      width: 200,
      height: 36,
      x: 100,
      y: boxTop,
      toJSON: () => ({}),
    }))
    try {
      setValueAndCaret(textarea, 'megacook')
      textarea.dispatchEvent(new Event('input'))
      flushRaf()
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
      boxTop = 176
      flushRaf()
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    } finally {
      restoreRect()
    }

    // 滚动输入框时同步撤层
    setValueAndCaret(textarea, 'megacook')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    textarea.dispatchEvent(new Event('scroll'))
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)

    detach()
  })

  it('页面切到后台（visibilitychange hidden）立即清掉在途彩蛋', () => {
    const { stage, textarea } = mountTextarea(true)
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'zerg it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()
    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)

    const restoreHidden = replaceProperty(document, 'hidden', true)
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    } finally {
      restoreHidden()
    }

    detach()
  })

  it('脱离舞台树时不往 body 注入节点', () => {
    const { textarea } = mountTextarea(false)
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'zerg it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()

    expect(document.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    detach()
  })

  it('环境不支持 Web Animations API 时静默跳过且不留孤儿节点', () => {
    const { stage, textarea } = mountTextarea(true)
    Reflect.deleteProperty(Element.prototype, 'animate')
    const detach = attachMoyuInputEggs(textarea)

    setValueAndCaret(textarea, 'swarm it')
    textarea.dispatchEvent(new Event('input'))
    flushRaf()

    expect(stage.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    detach()
  })
})
