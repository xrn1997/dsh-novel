// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CopyProvider, enTranslate } from '../../../packages/client/src/copy/index.js'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetSettingsSurfaceForTests } from '../../../packages/client/src/app/settings-surface.js'

/**
 * 面板级集成：设置 tab 页脚的项目入口。两条用户可见后果——问题反馈跳新建 issue、
 * Star 跳仓库，均在新标签页打开；宿主设置面缺席时入口仍在（它属于插件，不依赖宿主能力）。
 */

const REPO = 'https://github.com/xrn1997/dsh-novel'

beforeEach(() => {
  resetSettingsSurfaceForTests()
  routeStore.set({ route: { name: 'settings' } })
})

afterEach(() => {
  cleanup()
  resetSettingsSurfaceForTests()
  navigate({ name: 'shelf' })
})

describe('设置 tab 的项目入口', () => {
  it('问题反馈跳新建 issue、Star 跳仓库，均在新标签页打开且不带来源信息', async () => {
    render(createElement(NovelView))

    // 不挂设置面：页内报「宿主没有设置服务」，入口照常在场
    expect(await screen.findByText(/宿主没有提供设置服务/)).toBeTruthy()

    const issue = screen.getByRole('link', { name: '问题反馈' })
    const star = screen.getByRole('link', { name: '去 GitHub 点个 Star' })
    expect(issue.getAttribute('href')).toBe(`${REPO}/issues/new/choose`)
    expect(star.getAttribute('href')).toBe(REPO)
    for (const link of [issue, star]) {
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toContain('noopener')
      expect(link.getAttribute('rel')).toContain('noreferrer')
    }
  })

  it('英文渲染：两个入口走 en 字典，图标不参与可访问名', () => {
    render(createElement(CopyProvider, { value: enTranslate, children: createElement(NovelView) }))

    expect(screen.getByRole('link', { name: 'Report an issue' }).getAttribute('href')).toBe(`${REPO}/issues/new/choose`)
    expect(screen.getByRole('link', { name: 'Star on GitHub' }).getAttribute('href')).toBe(REPO)
  })
})
