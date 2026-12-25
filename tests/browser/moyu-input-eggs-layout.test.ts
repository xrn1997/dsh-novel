// @vitest-environment node
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import type { Browser } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NOVEL_CSS } from '../../packages/client/src/styles.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'

const ENABLED = BROWSER_GATE_ENABLED
const ENTRY = fileURLToPath(new URL('../../packages/client/src/moyu/input-eggs.ts', import.meta.url))

describe.skipIf(!ENABLED)('浏览器几何：摸鱼输入彩蛋', () => {
  let browser: Browser
  let script = ''

  beforeAll(async () => {
    const built = await build({
      entryPoints: [ENTRY],
      bundle: true,
      format: 'iife',
      globalName: 'DshNovelInputEggs',
      write: false,
      target: 'chrome120',
    })
    script = built.outputFiles[0]?.text ?? ''
    if (script === '') throw new Error('missing input egg bundle')
    browser = await launchBrowser()
  }, 90_000)

  afterAll(async () => {
    await browser.close()
  }, 90_000)

  it('滚动草稿里的 megacook 烤红叠层对齐原文，三类动画收尾后自动撤层', async () => {
    const context = await browser.newContext({ viewport: { width: 900, height: 600 } })
    try {
      const page = await context.newPage()
      await page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>${NOVEL_CSS}</style></head>
        <body style="margin:0"><div data-novel-scope data-novel-moyu class="novel-moyu-stage">
          <div class="novel-moyu-composer-card" style="position:absolute;left:60px;top:80px;width:620px">
            <div class="novel-moyu-composer-grow">
              <textarea class="novel-moyu-input" style="height:96px;overflow-y:auto"></textarea>
            </div>
          </div>
        </div></body></html>`,
      )
      await page.addScriptTag({ content: script })

      const read = await page.evaluate(async () => {
        const textarea = document.querySelector<HTMLTextAreaElement>('.novel-moyu-input')
        if (textarea === null) throw new Error('missing textarea')
        const api = (
          window as unknown as {
            DshNovelInputEggs: { attachMoyuInputEggs: (el: HTMLTextAreaElement) => () => void }
          }
        ).DshNovelInputEggs
        ;(window as unknown as { detachEggs: () => void }).detachEggs = api.attachMoyuInputEggs(textarea)

        const lines = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`)
        textarea.value = `${lines.join('\n')}\nmegacook`
        textarea.focus()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
        textarea.scrollTop = textarea.scrollHeight
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve())
        })
        textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        })

        const rect = (el: Element | null) => {
          if (el === null) return null
          const box = el.getBoundingClientRect()
          return { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
        }
        const style = getComputedStyle(textarea)
        return {
          ta: rect(textarea),
          clip: rect(document.querySelector('.novel-moyu-egg-sear-clip')),
          glyphs: [...document.querySelectorAll('.novel-moyu-egg-sear')].map(rect),
          scrollTop: textarea.scrollTop,
          scrollHeight: textarea.scrollHeight,
          clientHeight: textarea.clientHeight,
          paddingLeft: Number.parseFloat(style.paddingLeft),
          paddingTop: Number.parseFloat(style.paddingTop),
          lineHeight: Number.parseFloat(style.lineHeight),
          layerCount: document.querySelectorAll('.novel-moyu-egg-layer').length,
          priorLines: lines.length,
        }
      })

      if (read.ta === null || read.clip === null) throw new Error('missing megacook geometry')
      expect(read.scrollTop).toBeGreaterThan(0)
      expect(read.scrollHeight).toBeGreaterThan(read.clientHeight)
      expect(read.layerCount).toBe(1)
      expect(read.glyphs).toHaveLength(8)
      for (const side of ['left', 'top', 'right', 'bottom'] as const) {
        expect(Math.abs(read.clip[side] - read.ta[side]), `叠层 ${side} 与 textarea 盒重合`).toBeLessThanOrEqual(1)
      }
      const first = read.glyphs[0]
      if (first === undefined || first === null) throw new Error('missing megacook glyph')
      expect(Math.abs(first.left - (read.ta.left + read.paddingLeft))).toBeLessThanOrEqual(1)
      const lineTop = read.ta.top + read.paddingTop + read.priorLines * read.lineHeight - read.scrollTop
      expect(first.top).toBeGreaterThanOrEqual(lineTop - 0.5)
      expect(first.bottom).toBeLessThanOrEqual(lineTop + read.lineHeight + 0.5)

      await page.waitForTimeout(700)
      expect(await page.locator('.novel-moyu-egg-layer').count()).toBe(0)

      for (const text of ['swarm it', 'zerg it']) {
        await page.evaluate(async (value) => {
          const textarea = document.querySelector<HTMLTextAreaElement>('.novel-moyu-input')
          if (textarea === null) throw new Error('missing textarea')
          textarea.value = value
          textarea.setSelectionRange(value.length, value.length)
          textarea.scrollTop = 0
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve())
          })
          textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
        }, text)
        await page.waitForTimeout(120)
        expect(await page.locator('.novel-moyu-egg-layer').count()).toBe(1)
        await page.waitForTimeout(650)
        expect(await page.locator('.novel-moyu-egg-layer').count()).toBe(0)
      }
    } finally {
      await context.close()
    }
  })
})
