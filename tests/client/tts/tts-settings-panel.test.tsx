// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { TtsSettingsPanel } from '../../../packages/client/src/tts/TtsSettings.js'

afterEach(cleanup)

/**
 * 设置卡顶栏的两颗钮不是同一种语义：← 只退一级（演员表 → 设置主视图），✕ 收整张卡；
 * Esc 跟 ← 同义（有二级视图先退，没有才收卡）。
 */
describe('TtsSettingsPanel：返回与关闭是两种语义', () => {
  it('演员表子视图：← 只退回，✕ 收整张卡', () => {
    const onBack = vi.fn()
    const onClose = vi.fn()
    render(
      createElement(TtsSettingsPanel, {
        label: '演员表和纠错',
        onBack,
        onClose,
        children: createElement('div', null, '内容'),
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: '返回听书设置' }))
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '关闭听书设置' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Esc 跟返回同义：有二级视图先退，没有才收卡', () => {
    const onBack = vi.fn()
    const onClose = vi.fn()
    const first = render(createElement(TtsSettingsPanel, { label: '演员表和纠错', onBack, onClose, children: null }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    first.unmount()

    const second = render(createElement(TtsSettingsPanel, { label: '听书设置', onClose, children: null }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    second.unmount()
  })
})
