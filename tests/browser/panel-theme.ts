import type { Locator } from 'playwright'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'

/** DSH 0.4.0-alpha.1 的工作台色板。特意保留深色模式的浅蓝按钮与恒白 on-color，
 *  它们直接配对时浅色能读、深色不够清楚。 */
export function panelDocument(markup: string, theme: 'light' | 'dark'): string {
  const dark = theme === 'dark'
  const text = dark ? '#f9fafb' : '#0f1115'
  const blue = dark ? '#7aaaff' : '#4176e6'
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body { margin:0; height:100% }
    body {
      color-scheme: ${theme};
      --dsw-alias-bg-base: ${dark ? '#151517' : '#fff'};
      --dsw-alias-bg-layer-1: ${dark ? '#232324' : '#fff'};
      --dsw-alias-bg-layer-2: ${dark ? '#2c2c2e' : '#fff'};
      --dsw-alias-bg-layer-3: ${dark ? '#353638' : '#fff'};
      --dsw-alias-label-primary: ${text};
      --dsw-alias-label-secondary: ${dark ? '#cfd3d6' : '#61666b'};
      --dsw-alias-label-tertiary: ${dark ? '#adb2b8' : '#81858c'};
      --dsw-alias-label-primary-foreground: ${dark ? '#0f1115' : '#fff'};
      --dsw-alias-label-on-color: #fff;
      --dsw-alias-brand-primary: ${text};
      --dsw-alias-button-primary-fill: ${text};
      --dsw-alias-button-info-fill: ${blue};
      --dsw-alias-state-business-primary: ${blue};
      --dsw-alias-state-business-tertiary: ${dark ? '#34415b' : '#e4edfd'};
      background:var(--dsw-alias-bg-base);
    }
    ${NOVEL_CSS}</style></head>
    <body><div class="novel-root" data-novel-root data-novel-scope>${markup}</div></body></html>`
}

/** 浏览器负责将 color-mix 和半透明背景转成实际 sRGB。仅测纯色文字/图标与底色，图标在勾选框
 * 上方时传入实际衬底。先合成底色，再算前景与底色的相对亮度比。 */
export async function contrastRatio(
  label: Locator,
  surface: Locator = label,
  foreground: 'text' | 'thumb' | 'background' = 'text',
): Promise<number> {
  const ink = await label.evaluate((el, part) => {
    if (part === 'thumb') return getComputedStyle(el, '::after').backgroundColor
    const style = getComputedStyle(el)
    return part === 'background' ? style.backgroundColor : style.color
  }, foreground)
  return surface.evaluate((el, fg) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (ctx === null) throw new Error('2D canvas unavailable')
    const backgrounds: string[] = []
    for (let node: Element | null = el; node; node = node.parentElement) {
      backgrounds.unshift(getComputedStyle(node).backgroundColor)
    }
    const paint = (color: string): void => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
    }
    const linear = (v: number): number => {
      const c = v / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }
    const luminance = (): number => {
      const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }
    for (const bg of backgrounds) paint(bg)
    const base = luminance()
    paint(fg)
    const top = luminance()
    return (Math.max(base, top) + 0.05) / (Math.min(base, top) + 0.05)
  }, ink)
}
