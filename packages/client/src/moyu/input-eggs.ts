/** 摸鱼输入框的隐藏触发词彩蛋：字符级排印微交互，不改草稿、不碰宿主管线。 */

export type MoyuInputEggKind = 'swarm' | 'zerg' | 'megacook'

export interface MoyuInputEggMatch {
  kind: MoyuInputEggKind
  length: number
}

interface LetterBox {
  left: number
  right: number
  top: number
  cx: number
  cy: number
}

interface MirrorTypography {
  box: DOMRect
  fontStyle: string
  fontVariant: string
  fontWeight: string
  fontStretch: string
  fontSizeCss: string
  fontFamily: string
  fontSize: number
  letterSpacing: string
  wordSpacing: string
  textAlign: string
  textIndent: string
  textTransform: string
  direction: string
  tabSize: string
  paddingTop: string
  paddingRight: string
  paddingBottom: string
  paddingLeft: string
  lineHeight: string
  wordBreak: string
  overflowWrap: string
  whiteSpace: string
  clientWidth: number
  clientLeft: number
  clientTop: number
  scrollLeft: number
  scrollTop: number
}

interface MeasuredWord {
  value: string
  start: number
  end: number
  text: string
  letters: LetterBox[]
  typo: MirrorTypography
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const EGG_PHRASE_RE = /(megacook|(?:swarm|zerg)[ \u00a0]it)$/i
const WORD_CHAR_RE = /^[\p{L}\p{M}\p{N}\p{Cf}_]/u

const SWARM_DURATION_MS = 540
const ZERG_DURATION_MS = 560
const SEAR_LETTER_MS = 290
const SEAR_STAGGER_MS = 32
const STEAM_DURATION_MS = 540

const SWARM_ARCS: ReadonlyArray<readonly [number, number]> = [
  [-7, 9],
  [0, -13],
  [-4, 4],
  [4, -10],
  [0, 14],
  [9, -12],
  [10, 6],
]

interface ZergRunnerSpec {
  pick: (firstWordEnd: number, lastIndex: number) => number
  edge: -1 | 1
  flip: -1 | 1
  runEm: number
  lag: number
}

const ZERG_RUNNERS: readonly ZergRunnerSpec[] = [
  { pick: (firstEnd) => firstEnd, edge: -1, flip: -1, runEm: 1.45, lag: 0 },
  { pick: () => 0, edge: 1, flip: 1, runEm: 1.45, lag: 0.21 },
  { pick: (_firstEnd, last) => last, edge: 1, flip: -1, runEm: 0.8, lag: 0.06 },
  { pick: (firstEnd) => firstEnd + 1, edge: -1, flip: 1, runEm: 0.55, lag: 0.14 },
]

/** 检查光标左侧是否刚好落成彩蛋短语（带词边界，右侧不能紧接词字符）。 */
export function matchMoyuInputEgg(value: string, end: number): MoyuInputEggMatch | null {
  if (end <= 0 || end > value.length) return null
  const left = value.slice(Math.max(0, end - 8), end)
  const matched = EGG_PHRASE_RE.exec(left)?.[1]
  if (matched === undefined) return null
  const start = end - matched.length
  // 显式按码点取左侧紧邻字符，避开 `/u` + `$` 在 V8 下对代理对前缀的漏匹配。
  const prevChar = start > 0 ? Array.from(value.slice(Math.max(0, start - 2), start)).at(-1) : undefined
  if (prevChar !== undefined && WORD_CHAR_RE.test(prevChar)) return null
  if (WORD_CHAR_RE.test(value.slice(end, end + 2))) return null
  const lower = matched.toLowerCase()
  const kind: MoyuInputEggKind = lower === 'megacook' ? 'megacook' : lower.startsWith('swarm') ? 'swarm' : 'zerg'
  return { kind, length: matched.length }
}

function prefersReducedMotion(win: Window | null): boolean {
  return typeof win?.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function isInsertionInput(event: Event): boolean {
  const isComposing = 'isComposing' in event && event.isComposing === true
  if (isComposing) return false
  const inputType = 'inputType' in event && typeof event.inputType === 'string' ? event.inputType : ''
  return inputType === '' || inputType.startsWith('insert')
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Readonly<Record<string, string>>,
): SVGElementTagNameMap[K] {
  const node = doc.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}

function readTypography(el: HTMLTextAreaElement, win: Window): MirrorTypography {
  const box = el.getBoundingClientRect()
  const css = win.getComputedStyle(el)
  const parsedSize = Number.parseFloat(css.fontSize)
  return {
    box,
    fontStyle: css.fontStyle,
    fontVariant: css.fontVariant,
    fontWeight: css.fontWeight,
    fontStretch: css.fontStretch,
    fontSizeCss: css.fontSize,
    fontFamily: css.fontFamily,
    fontSize: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 14,
    letterSpacing: css.letterSpacing,
    wordSpacing: css.wordSpacing,
    textAlign: css.textAlign,
    textIndent: css.textIndent,
    textTransform: css.textTransform,
    direction: css.direction,
    tabSize: css.tabSize,
    paddingTop: css.paddingTop,
    paddingRight: css.paddingRight,
    paddingBottom: css.paddingBottom,
    paddingLeft: css.paddingLeft,
    lineHeight: css.lineHeight,
    wordBreak: css.wordBreak,
    overflowWrap: css.overflowWrap,
    whiteSpace: el.wrap === 'off' ? 'pre' : 'pre-wrap',
    clientWidth: el.clientWidth,
    clientLeft: el.clientLeft,
    clientTop: el.clientTop,
    scrollLeft: el.scrollLeft,
    scrollTop: el.scrollTop,
  }
}

function applyMirrorTypography(node: HTMLElement, typo: MirrorTypography, offsetToClip: boolean): void {
  const style = node.style
  style.fontStyle = typo.fontStyle
  style.fontVariant = typo.fontVariant
  style.fontWeight = typo.fontWeight
  style.fontStretch = typo.fontStretch
  style.fontSize = typo.fontSizeCss
  style.fontFamily = typo.fontFamily
  style.letterSpacing = typo.letterSpacing
  style.wordSpacing = typo.wordSpacing
  style.textAlign = typo.textAlign
  style.textIndent = typo.textIndent
  style.textTransform = typo.textTransform
  style.direction = typo.direction
  style.tabSize = typo.tabSize
  style.paddingTop = typo.paddingTop
  style.paddingRight = typo.paddingRight
  style.paddingBottom = typo.paddingBottom
  style.paddingLeft = typo.paddingLeft
  style.lineHeight = typo.lineHeight
  style.wordBreak = typo.wordBreak
  style.overflowWrap = typo.overflowWrap
  style.whiteSpace = typo.whiteSpace
  style.width = `${typo.clientWidth}px`
  if (offsetToClip) {
    style.left = `${typo.clientLeft - typo.scrollLeft}px`
    style.top = `${typo.clientTop - typo.scrollTop}px`
  } else {
    style.left = `${typo.box.left + typo.clientLeft - typo.scrollLeft}px`
    style.top = `${typo.box.top + typo.clientTop - typo.scrollTop}px`
  }
}

/** 单次挂镜像测出命中词每个非空字符的视口盒，测完立即摘除。 */
function measureWord(
  el: HTMLTextAreaElement,
  win: Window,
  host: Element,
  start: number,
  end: number,
): MeasuredWord | null {
  const typo = readTypography(el, win)
  const doc = el.ownerDocument
  const mirror = doc.createElement('div')
  mirror.className = 'novel-moyu-egg-mirror'
  mirror.setAttribute('aria-hidden', 'true')
  applyMirrorTypography(mirror, typo, false)
  mirror.textContent = el.value
  host.append(mirror)
  try {
    const textNode = mirror.firstChild
    if (textNode === null) return null
    const text = el.value.slice(start, end)
    const range = doc.createRange()
    const letters: LetterBox[] = []
    for (const m of text.matchAll(/\S/g)) {
      const offset = m.index
      range.setStart(textNode, start + offset)
      range.setEnd(textNode, start + offset + 1)
      const rects = range.getClientRects()
      const rect = rects[rects.length - 1]
      if (rect === undefined) return null
      letters.push({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        cx: (rect.left + rect.right) / 2,
        cy: (rect.top + rect.bottom) / 2,
      })
    }
    if (letters.length === 0) return null
    return { value: el.value, start, end, text, letters, typo }
  } finally {
    mirror.remove()
  }
}

interface BurstHandle {
  animations: Animation[]
  node: HTMLSpanElement
  onCleanup: (fn: () => void) => void
  cleanup: () => void
}

function supportsWaapi(doc: Document): boolean {
  const probeHtml = doc.createElement('span')
  const probeSvg = doc.createElementNS(SVG_NS, 'svg')
  return typeof probeHtml.animate === 'function' && typeof probeSvg.animate === 'function'
}

function createBurstHost(
  doc: Document,
  host: Element,
  kind: MoyuInputEggKind,
  activeByKind: Map<MoyuInputEggKind, () => void>,
): BurstHandle | null {
  if (!supportsWaapi(doc)) return null
  activeByKind.get(kind)?.()
  const layer = doc.createElement('span')
  layer.className = 'novel-moyu-egg-layer'
  layer.setAttribute('data-novel-moyu-effect', '')
  layer.setAttribute('aria-hidden', 'true')
  host.append(layer)
  const animations: Animation[] = []
  const disposers: Array<() => void> = []
  let done = false
  const cleanup = (): void => {
    if (done) return
    done = true
    if (activeByKind.get(kind) === cleanup) activeByKind.delete(kind)
    for (const dispose of disposers) dispose()
    for (const anim of animations) {
      anim.onfinish = null
      anim.oncancel = null
      anim.cancel()
    }
    layer.remove()
  }
  activeByKind.set(kind, cleanup)
  return {
    animations,
    node: layer,
    onCleanup: (fn) => {
      if (done) fn()
      else disposers.push(fn)
    },
    cleanup,
  }
}

function finishWhenSettled(handle: BurstHandle, anchorAnim: Animation): void {
  const onDone = (): void => handle.cleanup()
  anchorAnim.onfinish = onDone
  anchorAnim.oncancel = onDone
}

/** 三类彩蛋共用的词位锚定：删改、续接词字符、滚动、盒位或可用状态变化时立即撤层。 */
function watchWordAnchor(el: HTMLTextAreaElement, win: Window, word: MeasuredWord, handle: BurstHandle): void {
  const prefix = word.value.slice(0, word.end)
  el.addEventListener('scroll', handle.cleanup)
  let watchId = 0
  const watchAlignment = (): void => {
    const box = el.getBoundingClientRect()
    if (
      !el.isConnected ||
      el.disabled ||
      el.readOnly ||
      el.value.slice(0, word.end) !== prefix ||
      WORD_CHAR_RE.test(el.value.slice(word.end, word.end + 2)) ||
      el.scrollLeft !== word.typo.scrollLeft ||
      el.scrollTop !== word.typo.scrollTop ||
      el.clientWidth !== word.typo.clientWidth ||
      Math.abs(box.left - word.typo.box.left) > 0.5 ||
      Math.abs(box.top - word.typo.box.top) > 0.5 ||
      Math.abs(box.width - word.typo.box.width) > 0.5
    ) {
      handle.cleanup()
      return
    }
    watchId = win.requestAnimationFrame(watchAlignment)
  }
  watchId = win.requestAnimationFrame(watchAlignment)
  handle.onCleanup(() => {
    el.removeEventListener('scroll', handle.cleanup)
    if (watchId !== 0) win.cancelAnimationFrame(watchId)
  })
}

/** `megacook`：与输入框同排版叠层上逐字扫过一道炙热火浪，并在双 `o` 交界上方升起一缕细蒸汽。 */
function playMegacook(
  el: HTMLTextAreaElement,
  win: Window,
  word: MeasuredWord,
  host: Element,
  activeByKind: Map<MoyuInputEggKind, () => void>,
): void {
  const doc = host.ownerDocument
  const handle = createBurstHost(doc, host, 'megacook', activeByKind)
  if (handle === null) return

  // 裁切在 textarea 盒内并与之共享同一套行盒/基线排版，确保烤红字形与原文像素级重合。
  const clip = doc.createElement('div')
  clip.className = 'novel-moyu-egg-sear-clip'
  clip.setAttribute('data-novel-moyu-effect-clip', '')
  clip.style.left = `${word.typo.box.left}px`
  clip.style.top = `${word.typo.box.top}px`
  clip.style.width = `${word.typo.box.width}px`
  clip.style.height = `${word.typo.box.height}px`

  const flow = doc.createElement('div')
  flow.className = 'novel-moyu-egg-sear-flow'
  applyMirrorTypography(flow, word.typo, true)
  if (word.start > 0) flow.append(doc.createTextNode(word.value.slice(0, word.start)))

  const lastIdx = word.text.length - 1
  for (let i = 0; i < word.text.length; i += 1) {
    const ch = word.text[i]
    if (ch === undefined) continue
    const glyph = doc.createElement('span')
    glyph.className = 'novel-moyu-egg-sear'
    glyph.textContent = ch
    flow.append(glyph)
    const anim = glyph.animate(
      [
        { opacity: 0, offset: 0 },
        { opacity: 1, offset: 0.2, easing: 'ease-out' },
        { opacity: 1, offset: 0.58, easing: 'ease-out' },
        { opacity: 0, offset: 1 },
      ],
      { duration: SEAR_LETTER_MS, delay: (lastIdx - i) * SEAR_STAGGER_MS, fill: 'both' },
    )
    handle.animations.push(anim)
  }

  if (word.end < word.value.length) flow.append(doc.createTextNode(word.value.slice(word.end)))
  clip.append(flow)
  handle.node.append(clip)

  // 在第二个 `o` 左缘（双 `o` 交界）上方升起一缕纤细热气（按字号相对定位）。
  const oIndex = word.text.toLowerCase().lastIndexOf('o')
  const steamAnchor = word.letters[oIndex >= 0 ? oIndex : Math.max(0, word.letters.length - 2)]
  if (steamAnchor === undefined) {
    handle.cleanup()
    return
  }
  const steam = doc.createElement('span')
  steam.className = 'novel-moyu-egg-steam'
  steam.style.left = `${steamAnchor.left}px`
  steam.style.top = `${steamAnchor.cy}px`
  const svg = svgEl(doc, 'svg', { viewBox: '0 0 8 11', width: '8', height: '11' })
  svg.append(svgEl(doc, 'path', { d: 'M4.2 9.6C1.4 7.1 6.6 4.7 3.6 1.4' }))
  steam.append(svg)
  handle.node.append(steam)

  const em = word.typo.fontSize
  const steamAnim = steam.animate(
    [
      { opacity: 0, transform: `translate(-50%, ${-0.58 * em}px) scaleY(0.32)`, offset: 0 },
      { opacity: 0.85, transform: `translate(-50%, ${-0.98 * em}px) scaleY(1)`, offset: 0.38 },
      { opacity: 0, transform: `translate(calc(-50% + 1.5px), ${-1.42 * em}px) scaleY(1.06)`, offset: 1 },
    ],
    { duration: STEAM_DURATION_MS, easing: 'linear', fill: 'both' },
  )
  handle.animations.push(steamAnim)

  // 烤红层与原文必须像素级重合：在途若发生删改、提交清稿、续接词字符、滚动或盒位漂移，立即撤层避免双影。
  watchWordAnchor(el, win, word, handle)
  finishWhenSettled(handle, steamAnim)
}

/** `swarm it`：7 枚迷你光标从词尾涌出，沿各自弧线分赴每个字母上下两侧，齐齐轻按点击并散去。 */
function playSwarm(
  el: HTMLTextAreaElement,
  win: Window,
  word: MeasuredWord,
  host: Element,
  activeByKind: Map<MoyuInputEggKind, () => void>,
): void {
  const doc = host.ownerDocument
  const handle = createBurstHost(doc, host, 'swarm', activeByKind)
  if (handle === null) return

  const spaceAt = word.text.search(/\s/)
  const firstWordEnd = spaceAt > 0 ? spaceAt - 1 : word.letters.length - 1
  const firstEndBox = word.letters[firstWordEnd]
  const lastBox = word.letters[word.letters.length - 1]
  if (firstEndBox === undefined || lastBox === undefined) {
    handle.cleanup()
    return
  }
  const em = word.typo.fontSize
  const wrapped = Math.abs(lastBox.top - firstEndBox.top) > em * 0.5
  let anchorAnim: Animation | null = null

  for (let i = 0; i < word.letters.length; i += 1) {
    const letter = word.letters[i]
    if (letter === undefined) continue
    const isTop = i % 2 === 1
    const touchY = Math.round((isTop ? -0.36 : 0.44) * em)
    const pressY = isTop ? 2 : -2
    const aimDeg = isTop ? -180 : 0
    const originRight = wrapped && i <= firstWordEnd ? firstEndBox.right : lastBox.right
    const startDx = originRight - letter.cx
    const startDy = Math.round(0.44 * em)
    const [arcX, arcY] = SWARM_ARCS[i % SWARM_ARCS.length] ?? [0, 0]

    const runner = doc.createElement('span')
    runner.className = 'novel-moyu-egg-pointer'
    runner.style.left = `${Math.round(letter.cx)}px`
    runner.style.top = `${Math.round(letter.cy)}px`

    const cursor = svgEl(doc, 'svg', {
      class: 'novel-moyu-egg-pointer-arrow',
      viewBox: '0 0 8 10',
      width: '8',
      height: '10',
    })
    cursor.append(svgEl(doc, 'path', { d: 'M0.6 0.6L7.4 5.4H4.2L5.7 8.4L4.2 9.2L2.7 6.2L0.6 8.1Z' }))

    const spark = svgEl(doc, 'svg', {
      class: 'novel-moyu-egg-pointer-spark',
      viewBox: '0 0 6 6',
      width: '6',
      height: '6',
    })
    spark.append(svgEl(doc, 'path', { d: 'M0.8 1.8H3.1M1.4 4.6L3.2 2.8' }))

    runner.append(cursor, spark)
    handle.node.append(runner)

    const deployAnim = runner.animate(
      [
        { transform: `translate(${startDx}px, ${startDy}px)`, offset: 0 },
        {
          transform: `translate(${startDx}px, ${startDy}px)`,
          offset: 0.07,
          easing: 'cubic-bezier(0.25, 0.6, 0.55, 1)',
        },
        { transform: `translate(0px, ${touchY}px)`, offset: 0.5 },
        { transform: `translate(0px, ${touchY + pressY}px)`, offset: 0.57 },
        { transform: `translate(0px, ${touchY + pressY}px)`, offset: 0.64 },
        { transform: `translate(0px, ${touchY}px)`, offset: 0.74 },
        { transform: `translate(0px, ${touchY}px)`, offset: 1 },
      ],
      { duration: SWARM_DURATION_MS, easing: 'linear', fill: 'both' },
    )
    const aimAnim = cursor.animate(
      [
        { opacity: 0, transform: 'translate(0px, 0px) rotate(0deg) scale(0.65)', offset: 0 },
        { opacity: 1, transform: 'translate(0px, 0px) rotate(0deg) scale(1)', offset: 0.07 },
        {
          opacity: 1,
          transform: `translate(${arcX}px, ${arcY}px) rotate(${aimDeg * 0.8}deg) scale(1)`,
          offset: 0.29,
        },
        { opacity: 1, transform: `translate(0px, 0px) rotate(${aimDeg}deg) scale(1)`, offset: 0.5 },
        { opacity: 1, transform: `translate(0px, 0px) rotate(${aimDeg}deg) scale(1)`, offset: 0.86 },
        { opacity: 0, transform: `translate(0px, 0px) rotate(${aimDeg}deg) scale(0.9)`, offset: 1 },
      ],
      { duration: SWARM_DURATION_MS, easing: 'ease-in-out', fill: 'both' },
    )
    const clickAnim = spark.animate(
      [
        { opacity: 0, transform: `rotate(${aimDeg}deg) translate(-100%, -35%) scale(0.45)`, offset: 0 },
        { opacity: 0, transform: `rotate(${aimDeg}deg) translate(-100%, -35%) scale(0.45)`, offset: 0.54 },
        { opacity: 0.85, transform: `rotate(${aimDeg}deg) translate(-100%, -35%) scale(0.9)`, offset: 0.6 },
        { opacity: 0, transform: `rotate(${aimDeg}deg) translate(-100%, -35%) scale(1.25)`, offset: 0.76 },
        { opacity: 0, transform: `rotate(${aimDeg}deg) translate(-100%, -35%) scale(1.25)`, offset: 1 },
      ],
      { duration: SWARM_DURATION_MS, easing: 'ease-out', fill: 'both' },
    )
    handle.animations.push(deployAnim, aimAnim, clickAnim)
    anchorAnim = deployAnim
  }

  if (anchorAnim !== null) {
    watchWordAnchor(el, win, word, handle)
    finishWhenSettled(handle, anchorAnim)
  } else handle.cleanup()
}

/** 原创星际异虫跳虫（Zergling）矢量轮廓：紫甲躯干 + 成对高拱骨白镰刃 + 关节爪腿狂奔步态。 */
function buildZerglingSvg(doc: Document): {
  svg: SVGSVGElement
  wings: SVGGElement
  frontLegs: SVGGElement
  hindLegs: SVGGElement
} {
  const svg = svgEl(doc, 'svg', {
    class: 'novel-moyu-egg-zerg-svg',
    viewBox: '0 0 24 22',
    width: '18',
    height: '17',
  })

  // 远侧背镰（略偏右上，与近侧镰刃错开成双翼立体轮廓）
  const farWing = svgEl(doc, 'g', { class: 'novel-moyu-egg-zerg-far' })
  farWing.append(
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-bone-dark',
      d: 'M11.6 10.8C11.8 6.2 14.5 2.8 18.6 3.5C20.9 3.9 22.3 5.8 22.7 9.1C21.3 6.8 19.8 5.5 17.5 5.4C15.1 5.3 13.4 7.3 12.9 11Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-bone',
      d: 'M12.3 9.2C12.7 5.8 15 3.7 18.4 4.1C20.3 4.4 21.5 5.6 22.2 7.8C20.9 6.1 19.4 5 17.3 4.9C15 4.8 13.4 6.4 12.9 9.2Z',
    }),
  )
  svg.append(farWing)

  // 后足群（带膝节折角与尖爪的后蹬猛兽腿）
  const hindLegs = svgEl(doc, 'g', { class: 'novel-moyu-egg-zerg-hind' })
  hindLegs.append(
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-leg-dark',
      d: 'M7.4 13.2L4.2 14.4L2.2 17.9L3.6 18.2L5.3 15.6L8.2 14.4Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-leg',
      d: 'M9.3 13.3L6.6 15.6L5.2 20.1L6.4 20.1L8.1 16.5L10.4 14.4Z',
    }),
  )
  svg.append(hindLegs)

  // 前足群（前扑抓地的锋利前爪）
  const frontLegs = svgEl(doc, 'g', { class: 'novel-moyu-egg-zerg-front' })
  frontLegs.append(
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-leg-dark',
      d: 'M15.2 13.6L17.9 15.1L19.6 18.6L18.4 18.8L16.7 16.1L14.2 14.6Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-leg',
      d: 'M13.4 13.6L15.1 16.4L16.6 20.2L15.3 20.1L13.6 16.9L12.1 14.4Z',
    }),
  )
  svg.append(frontLegs)

  // 异虫紫甲躯干 + 锐利尾刺 + 獠牙尖头 + 微光眼点
  svg.append(
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-body-dark',
      d: 'M1.2 11.1L5.8 11.4L9.2 10.3L14.8 10.9L18.6 12.2L21.9 14.3L19.4 15.9L17.4 15.2L14.6 15.6L9.4 14.9L5.4 13.9L1.2 11.1Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-body',
      d: 'M3.1 11.7L6.2 11.8C8.4 10.5 12.1 10.6 15.2 11.7L18.9 13.1L20.8 14.2L18.3 14.9L13.8 14.5L8.2 13.8L3.1 11.7Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-highlight',
      d: 'M7.8 11.9C10.1 11.2 12.8 11.4 15.4 12.4',
    }),
    svgEl(doc, 'circle', {
      class: 'novel-moyu-egg-zerg-eye',
      cx: '18.2',
      cy: '13.7',
      r: '0.8',
    }),
  )

  // 近侧标志性高拱大骨镰
  const wings = svgEl(doc, 'g', { class: 'novel-moyu-egg-zerg-wings' })
  wings.append(
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-bone-dark',
      d: 'M7.4 11.2C6.4 6.5 9.1 3.3 13.9 3.6C17.4 3.8 19.7 6.1 20.6 9.8C19.1 7.3 17.2 5.9 14.4 5.8C11.1 5.7 9.1 7.7 9 11.2Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-bone',
      d: 'M7.9 9.7C7.7 6.1 10.1 3.8 14.1 4C17 4.2 18.8 5.7 20 8.5C18.5 6.5 16.6 5.2 13.9 5.2C11 5.1 9.1 6.8 8.6 9.8Z',
    }),
    svgEl(doc, 'path', {
      class: 'novel-moyu-egg-zerg-body',
      d: 'M8.8 11.5L10.4 8.1L12.1 11.5Z',
    }),
  )
  svg.append(wings)

  return { svg, wings, frontLegs, hindLegs }
}

/** `zerg it`：4 只星际异虫跳虫从字母缝钻出，贴文字上下缘狂奔窜过又扎回行内。 */
function playZerg(
  el: HTMLTextAreaElement,
  win: Window,
  word: MeasuredWord,
  host: Element,
  activeByKind: Map<MoyuInputEggKind, () => void>,
): void {
  const doc = host.ownerDocument
  const handle = createBurstHost(doc, host, 'zerg', activeByKind)
  if (handle === null) return

  const spaceAt = word.text.search(/\s/)
  const firstWordEnd = spaceAt > 0 ? spaceAt - 1 : Math.max(0, word.letters.length - 2)
  const lastIndex = word.letters.length - 1
  const em = word.typo.fontSize
  let longestEnd = -1
  let anchorAnim: Animation | null = null

  for (const spec of ZERG_RUNNERS) {
    const letter = word.letters[spec.pick(firstWordEnd, lastIndex)]
    if (letter === undefined) continue
    const duration = Math.round(ZERG_DURATION_MS * (1 - spec.lag))
    const delay = Math.round(ZERG_DURATION_MS * spec.lag)
    const runPx = spec.runEm * em

    const shell = doc.createElement('span')
    shell.className = 'novel-moyu-egg-zerg'
    shell.style.left = `${Math.round(letter.cx)}px`
    shell.style.top = `${Math.round(letter.cy)}px`
    shell.style.transform = `translate(-50%, -50%) scaleX(${spec.flip})`

    const runner = doc.createElement('span')
    runner.className = 'novel-moyu-egg-zerg-runner'
    const { svg, wings, frontLegs, hindLegs } = buildZerglingSvg(doc)
    runner.append(svg)
    shell.append(runner)
    handle.node.append(shell)

    const edge = spec.edge
    const scuttleAnim = runner.animate(
      [
        { opacity: 0, transform: `translate(0px, ${edge * 0.14 * em}px) rotate(${edge * 42}deg)`, offset: 0 },
        {
          opacity: 1,
          transform: `translate(${runPx * 0.12}px, ${edge * 0.56 * em}px) rotate(${edge * 22}deg)`,
          offset: 0.14,
        },
        {
          opacity: 1,
          transform: `translate(${runPx * 0.32}px, ${edge * 0.92 * em}px) rotate(${edge * 8}deg)`,
          offset: 0.3,
        },
        {
          opacity: 1,
          transform: `translate(${runPx * 0.48}px, ${edge * 0.96 * em}px) rotate(${edge * 2}deg)`,
          offset: 0.45,
        },
        {
          opacity: 1,
          transform: `translate(${runPx * 0.78}px, ${edge * 0.95 * em}px) rotate(${edge * -10}deg)`,
          offset: 0.69,
        },
        {
          opacity: 1,
          transform: `translate(${runPx * 0.88}px, ${edge * 0.52 * em}px) rotate(${edge * -28}deg)`,
          offset: 0.82,
        },
        { opacity: 0, transform: `translate(${runPx}px, 0px) rotate(${edge * -52}deg)`, offset: 1 },
      ],
      { duration, delay, easing: 'linear', fill: 'both' },
    )
    const strideCycles = Math.max(2, Math.ceil(duration / 110))
    const frontStride = frontLegs.animate(
      [{ transform: 'rotate(-24deg)' }, { transform: 'rotate(22deg)' }, { transform: 'rotate(-24deg)' }],
      { duration: 110, delay, iterations: strideCycles, easing: 'steps(3, end)' },
    )
    const hindStride = hindLegs.animate(
      [{ transform: 'rotate(24deg)' }, { transform: 'rotate(-22deg)' }, { transform: 'rotate(24deg)' }],
      { duration: 110, delay, iterations: strideCycles, easing: 'steps(3, end)' },
    )
    const wingBob = wings.animate(
      [
        { transform: 'translateY(0px) rotate(0deg)' },
        { transform: 'translateY(-1.2px) rotate(6deg)' },
        { transform: 'translateY(0px) rotate(0deg)' },
      ],
      { duration: 110, delay, iterations: strideCycles, easing: 'ease-in-out' },
    )
    handle.animations.push(scuttleAnim, frontStride, hindStride, wingBob)
    if (delay + duration >= longestEnd) {
      longestEnd = delay + duration
      anchorAnim = scuttleAnim
    }
  }

  if (anchorAnim !== null) {
    watchWordAnchor(el, win, word, handle)
    finishWhenSettled(handle, anchorAnim)
  } else handle.cleanup()
}

/** 挂载摸鱼输入框彩蛋，返回卸载清理函数（含取消在途动画与摘除层）。 */
export function attachMoyuInputEggs(el: HTMLTextAreaElement): () => void {
  const doc = el.ownerDocument
  const win = doc.defaultView
  const activeByKind = new Map<MoyuInputEggKind, () => void>()
  let pending: number | null = null

  const cancelPending = (): void => {
    if (pending === null) return
    win?.cancelAnimationFrame(pending)
    pending = null
  }

  const clearAll = (): void => {
    for (const cleanup of [...activeByKind.values()]) cleanup()
    activeByKind.clear()
  }

  const check = (): void => {
    if (win === null) return
    cancelPending()
    pending = win.requestAnimationFrame(() => {
      pending = null
      if (!el.isConnected || el.disabled || el.readOnly || doc.hidden || prefersReducedMotion(win)) return
      const end = el.selectionEnd
      if (end !== el.selectionStart) return
      const match = matchMoyuInputEgg(el.value, end)
      if (match === null) return
      // 与 MoyuTooltip 同口径：测量镜像与动画层只挂舞台根内，不往宿主 body 越界注入。
      const host = el.closest('[data-novel-moyu]')
      if (host === null) return
      const word = measureWord(el, win, host, end - match.length, end)
      if (word === null) return
      if (match.kind === 'megacook') playMegacook(el, win, word, host, activeByKind)
      else if (match.kind === 'swarm') playSwarm(el, win, word, host, activeByKind)
      else playZerg(el, win, word, host, activeByKind)
    })
  }

  const onInput = (event: Event): void => {
    if (isInsertionInput(event)) check()
    else cancelPending()
  }

  const onCompositionEnd = (event: Event): void => {
    if ('data' in event && typeof event.data === 'string' && event.data === '') {
      cancelPending()
      return
    }
    check()
  }

  const onVisibilityChange = (): void => {
    if (doc.hidden) {
      cancelPending()
      clearAll()
    }
  }

  el.addEventListener('input', onInput)
  el.addEventListener('compositionstart', cancelPending)
  el.addEventListener('compositionend', onCompositionEnd)
  doc.addEventListener('visibilitychange', onVisibilityChange)

  return () => {
    cancelPending()
    el.removeEventListener('input', onInput)
    el.removeEventListener('compositionstart', cancelPending)
    el.removeEventListener('compositionend', onCompositionEnd)
    doc.removeEventListener('visibilitychange', onVisibilityChange)
    clearAll()
  }
}
