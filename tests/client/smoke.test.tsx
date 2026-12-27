import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'
import { NovelView } from '../../packages/client/src/app/views/NovelView.js'
import { SettingsSection } from '../../packages/client/src/sources/views/SettingsSection.js'
import { ImportPane } from '../../packages/client/src/sources/views/SettingsImportPane.js'
import { routeStore } from '../../packages/client/src/app/store.js'

describe('NovelView smoke（renderToString 不炸——数据获取在 effect，smoke 只锁渲染分支）', () => {
  it('首页 = 顶部搜索 + 封面网格（书架 tab）', () => {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="shelf"')
    expect(html).toContain('placeholder="搜书名 / 作者"') // 书架搜索框
  })
  it('书城 tab = 分类浏览页骨架（左栏一条源列表；内容随读面加载）', () => {
    routeStore.set({ route: { name: 'city' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="city"')
    expect(html).toContain('placeholder="搜索书源"') // 源筛选框常驻（按源清单未到也在场）
    // 分类筛选框不常驻是形状本身：它长在**展开的那个源**下面，一个源都没选中时它没有对象
    expect(html).not.toContain('placeholder="筛选分类"')
  })
  it('导入弹层：内容子面（ImportPane）自带拖放主入口 + 粘贴折叠区；壳层默认不挂载弹层', () => {
    const paneHtml = renderToString(
      createElement(ImportPane, {
        job: null,
        refresh: () => {},
        unverifiedCount: 0,
        onVerifyUnverified: () => {},
      }),
    )
    expect(paneHtml).toContain('data-novel-dropzone') // 拖放区是主入口
    expect(paneHtml).toContain('选择或拖入 legado 书源文件')
    expect(paneHtml).toContain('粘贴 legado 书源') // 粘贴降级折叠区仍在
    expect(paneHtml).toContain('type="file"')
    expect(paneHtml).not.toContain('data-novel-run-card')
    const html = renderToString(createElement(SettingsSection))
    expect(html).toContain('data-novel-import-open') // 弹层触发钮在列表头
    expect(html).not.toContain('data-novel-dropzone') // 弹层默认关闭（低频任务不常驻占版面）
    expect(html).not.toContain('data-novel-status-bar') // 空闲零占用：无条目时全局状态条整体不渲染
  })
  it('源列表：状态下拉 + 浏览态纯浏览（复选框/危险区不渲染）；待办箱数据未到不渲染', () => {
    const html = renderToString(createElement(SettingsSection, { withStyles: false }))
    expect(html).toContain('data-novel-source-list')
    expect(html).toContain('data-novel-source-filter')
    expect(html).toContain('data-novel-group-filter') // 分组下拉过滤
    expect(html).toContain('data-novel-status-filter') // 状态筛选是下拉
    expect(html).toContain('data-novel-edit-toggle') // 「编辑」显式切换
    expect(html).not.toContain('type="checkbox"') // 浏览态无复选框
    expect(html).not.toContain('危险操作（整库级）') // 无危险区：删除走统一模态二次确认
    expect(html).not.toContain('data-novel-inbox') // sources 未加载：待办不渲染（不拿未知当「全部良好」）
  })
  it('样式层恰一条：书源管理 tab 同树只注一条（SettingsSection 单飞时仍自带）', () => {
    const count = (s: string): number => (s.match(/data-novel-style/g) ?? []).length
    routeStore.set({ route: { name: 'sources' } })
    expect(count(renderToString(createElement(NovelView)))).toBe(1) // 宿主根注入，子组件让位
    routeStore.set({ route: { name: 'shelf' } })
    expect(count(renderToString(createElement(NovelView)))).toBe(1)
    expect(count(renderToString(createElement(SettingsSection)))).toBe(1) // 离开宿主仍自足
  })
  it('设置 tab：常驻入口；设置面缺席时页内报不可用，样式层仍只一条', () => {
    const count = (s: string): number => (s.match(/data-novel-style/g) ?? []).length
    routeStore.set({ route: { name: 'settings' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="settings"')
    expect(html).toContain('宿主没有提供设置服务')
    expect(count(html)).toBe(1)
  })
  it('阅读器：未载章节不进 DOM（渲染占位块会把 scrollHeight 撑成整本书高，预取判据随之失效）', () => {
    routeStore.set({ route: { name: 'reader', sourceId: 's', bookKey: 'k', title: 'T' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="reader"')
    expect(html).toContain('目录加载中…')
    expect(html).not.toContain('data-chapter=')
    expect(html).not.toContain('data-novel-sentinel')
  })
  it('搜索面渲染进度容器（分批进度条常驻）', () => {
    routeStore.set({ route: { name: 'search' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-search-progress')
  })
  it('未知 route 兜底 shelf', () => {
    // 域外的名字只可能是越域输入（store 是内存态，不落盘；这里模拟的就是这一枚越域值）：
    // ViewRoute 是闭合联合，故这一次断言必须越过类型面——兜底分支正是为它存在的。
    routeStore.set({ route: { name: 'nonexistent' } as never })
    expect(renderToString(createElement(NovelView))).toContain('data-novel-view="shelf"')
  })
})
