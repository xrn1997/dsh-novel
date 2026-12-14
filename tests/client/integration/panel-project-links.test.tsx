// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CopyProvider, enTranslate } from '../../../packages/client/src/copy/index.js'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetSettingsSurfaceForTests } from '../../../packages/client/src/app/settings-surface.js'

/**
 * 面板级集成：顶部 tab 行的「问题反馈」入口。用户可见后果——它排在书架 / 书城 / 书源管理 / 设置
 * 那一行的最右，点开新建 issue 页且新标签页打开；它不属于设置页，宿主设置面缺席也不影响它。
 */

const ISSUE_URL = 'https://github.com/xrn1997/dsh-novel/issues/new/choose'

beforeEach(() => {
  resetSettingsSurfaceForTests()
  routeStore.set({ route: { name: 'shelf' } })
})

afterEach(() => {
  cleanup()
  resetSettingsSurfaceForTests()
  navigate({ name: 'shelf' })
})

describe('顶部 tab 行的问题反馈入口', () => {
  it('排在 tab 行最右，新标签页打开新建 issue', () => {
    render(createElement(NovelView))

    const group = screen.getByRole('group', { name: '小说视图导航' })
    const issue = within(group).getByRole('link', { name: '问题反馈' })
    expect(group.lastElementChild).toBe(issue)
    expect(issue.getAttribute('href')).toBe(ISSUE_URL)
    expect(issue.getAttribute('target')).toBe('_blank')
    expect(issue.getAttribute('rel')).toContain('noopener')
    expect(issue.getAttribute('rel')).toContain('noreferrer')
  })

  it('英文渲染：入口走 en 字典', () => {
    // 放在设置路由下：旧 Star 页脚只在这里渲染，反向断言才不是恒真
    routeStore.set({ route: { name: 'settings' } })
    render(createElement(CopyProvider, { value: enTranslate, children: createElement(NovelView) }))
    const group = screen.getByRole('group', { name: 'Novel view navigation' })
    expect(within(group).getByRole('link', { name: 'Report an issue' }).getAttribute('href')).toBe(ISSUE_URL)
    expect(screen.queryByRole('link', { name: 'Star on GitHub' })).toBeNull()
  })

  it('宿主设置面缺席也不影响这个入口', () => {
    routeStore.set({ route: { name: 'settings' } })
    render(createElement(NovelView))
    expect(screen.getByText(/宿主没有提供设置服务/)).toBeTruthy()
    expect(screen.getByRole('link', { name: '问题反馈' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: '去 GitHub 点个 Star' })).toBeNull()
  })
})
