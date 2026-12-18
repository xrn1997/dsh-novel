// @vitest-environment node
import type { Browser } from 'playwright'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { draftOf, validRangeOf } from '../../packages/client/src/app/export-run.js'
import { prefsStore } from '../../packages/client/src/app/store.js'
import { ExportPanel } from '../../packages/client/src/app/views/ExportPanel.js'
import { PrefsPanel } from '../../packages/client/src/reader/views/PrefsPanel.js'
import { TtsBar } from '../../packages/client/src/tts/TtsBar.js'
import { ttsPlayer } from '../../packages/client/src/tts/player.js'
import { BROWSER_GATE_ENABLED } from '../support/browser-gate.js'
import { launchBrowser } from './epub-host.js'
import { contrastRatio, panelDocument } from './panel-theme.js'

/** 宿主主题、独立深色控制器和阅读纸色可以互相不同。量最终前景对实际底色的对比度，
 *  避免把主题变量名当作可读性的证据。 */
describe.skipIf(!BROWSER_GATE_ENABLED)('阅读控制器可读性', () => {
  let browser: Browser
  const noop = (): void => {}
  beforeAll(async () => {
    browser = await launchBrowser()
  }, 90_000)
  afterAll(async () => {
    await browser.close()
  }, 90_000)

  for (const theme of ['light', 'dark'] as const) {
    it.each([false, true])(`${theme} 宿主，强制深色 %s 时下载、开关和听书角色均可辨`, async (darkController) => {
      const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, reducedMotion: 'reduce' })
      page.setDefaultTimeout(3000)
      const prefs = prefsStore.get()
      const player = ttsPlayer.get()
      try {
        const draft = draftOf(3)
        const markup = renderToStaticMarkup(
          <ExportPanel
            draft={draft}
            activePreset="all"
            valid={validRangeOf(draft, 3)}
            total={3}
            running={false}
            kb={0}
            totalChapters="3"
            onFrom={noop}
            onTo={noop}
            onPreset={noop}
            onConfirm={noop}
            onClose={noop}
            onCancel={noop}
            darkController={darkController}
            zIndex={12}
          />,
        )
        await page.setContent(panelDocument(markup, theme))
        const download = page.getByRole('button', { name: '确认下载' })
        expect(await contrastRatio(download)).toBeGreaterThanOrEqual(4.5)
        await download.hover()
        expect(await contrastRatio(download)).toBeGreaterThanOrEqual(4.5)

        prefsStore.set({ ...prefs, darkController })
        await page.setContent(panelDocument(renderToStaticMarkup(<PrefsPanel zIndex={12} />), theme))
        const checkbox = page.getByRole('checkbox', { name: /控制器层跟随深色/ })
        expect(await checkbox.isChecked()).toBe(darkController)
        await checkbox.check()
        const track = page.locator('[data-novel-switch-track]')
        expect(await contrastRatio(track, track, 'thumb')).toBeGreaterThanOrEqual(3)

        ttsPlayer.set({
          active: true,
          bookKey: 'b1',
          sourceId: 's1',
          title: '样书',
          chapterIndex: 0,
          paragraphCount: 1,
          paragraphIndex: 0,
          paragraphText: '他推开窗。',
          playing: true,
          engineId: 'http:cast',
          mode: 'bytes',
          chapterNames: ['第一章'],
          effectiveTier: 'T2',
          activeSpeakerName: '守塔人',
          activeFragmentId: 'ch0:p0:f0',
          activeSpeakerId: 's',
          activeEmotionTag: 'neutral',
        })
        const bar = renderToStaticMarkup(
          <TtsBar
            darkController={darkController}
            apiGet={async () => [] as never}
            pushError={noop}
            onLocate={noop}
            onStartFromReading={noop}
          />,
        )
        await page.setContent(panelDocument(bar, theme))
        expect(await contrastRatio(page.getByText(/守塔人/))).toBeGreaterThanOrEqual(4.5)
      } finally {
        prefsStore.set(prefs)
        ttsPlayer.set(player)
        await page.close()
      }
    })
  }
})
