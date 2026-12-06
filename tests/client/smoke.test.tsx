import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'
import { NovelView } from '../../src/client/app/views/NovelView.js'
import { SettingsSection } from '../../src/client/sources/views/SettingsSection.js'
import { ImportPane } from '../../src/client/sources/views/SettingsImportPane.js'
import { NOVEL_CSS } from '../../src/client/styles.js'
import { routeStore } from '../../src/client/app/store.js'
import type { ViewRoute } from '../../src/client/app/store.js'

/** 五个成员各来一条：路由表的域就是这条用例的输入面（未知名另有用例单钉兜底） */
const ROUTES: Array<[string, ViewRoute]> = [
  ['shelf', { name: 'shelf' }],
  ['city', { name: 'city' }],
  ['sources', { name: 'sources' }],
  ['reader', { name: 'reader', sourceId: 's', bookKey: 'k', title: 'T' }],
  ['search', { name: 'search' }],
]

describe('NovelView smoke（renderToString 不炸——数据获取在 effect，smoke 只锁渲染分支）', () => {
  it.each(ROUTES)('route=%s 可渲染', (_n, route) => {
    routeStore.set({ route })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel')             // 根容器标记
  })
  it('首页 = 顶部搜索 + 封面网格（书架 tab）', () => {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="shelf"')
    expect(html).toContain('placeholder="搜书名 / 作者"')   // 书架搜索框
  })
  it('书城 tab = 分类浏览页骨架（左栏一条源列表；内容随读面加载）', () => {
    routeStore.set({ route: { name: 'city' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="city"')
    expect(html).toContain('placeholder="搜索书源"')     // 源筛选框常驻（按源清单未到也在场）
    // 分类筛选框不常驻是形状本身：它长在**展开的那个源**下面，一个源都没选中时它没有对象
    expect(html).not.toContain('placeholder="筛选分类"')
  })
  it('导入弹层：内容子面（ImportPane）自带拖放主入口 + 粘贴折叠区；壳层默认不挂载弹层', () => {
    const paneHtml = renderToString(createElement(ImportPane, {
      job: null, refresh: () => {}, unverifiedCount: 0, onVerifyUnverified: () => {},
    }))
    expect(paneHtml).toContain('data-novel-dropzone')                // 拖放区是主入口
    expect(paneHtml).toContain('选择或拖入 legado 书源文件')
    expect(paneHtml).toContain('粘贴 legado 书源')                   // 粘贴降级折叠区仍在
    expect(paneHtml).not.toContain('data-novel-run-card')            // 无任务不渲染运行卡
    const html = renderToString(createElement(SettingsSection))
    expect(html).toContain('data-novel-import-open')                 // 弹层触发钮在列表头
    expect(html).not.toContain('data-novel-dropzone')                // 弹层默认关闭（低频任务不常驻占版面）
    expect(html).not.toContain('data-novel-status-bar')              // 空闲零占用：无条目时全局状态条整体不渲染
  })
  it('风格统一：原生 file input 隐藏（拖放区点击触发，不裸露原生控件）', () => {
    const paneHtml = renderToString(createElement(ImportPane, {
      job: null, refresh: () => {}, unverifiedCount: 0, onVerifyUnverified: () => {},
    }))
    expect(paneHtml).toContain('type="file"')
    expect(NOVEL_CSS).toMatch(/\.novel-file-hidden\s*\{[^}]*display:\s*none/)   // 隐藏规则住样式层
  })
  it('源列表：状态下拉 + 浏览态纯浏览（复选框/危险区不渲染）；待办箱数据未到不渲染', () => {
    const html = renderToString(createElement(SettingsSection))
    expect(html).toContain('data-novel-source-list')
    expect(html).toContain('data-novel-source-filter')
    expect(html).toContain('data-novel-group-filter')            // 分组下拉过滤
    expect(html).toContain('data-novel-status-filter')           // 状态筛选是下拉
    expect(html).not.toContain('data-novel-chip=')               // 状态 chips 不在树上（读数归列表头状态带）
    expect(html).toContain('data-novel-edit-toggle')             // 「编辑」显式切换
    expect(html).not.toContain('type="checkbox"')                // 浏览态无复选框
    expect(html).not.toContain('危险操作（整库级）')              // 无危险区：删除走统一模态二次确认
    expect(html).not.toContain('data-novel-inbox')               // sources 未加载：待办不渲染（不拿未知当「全部良好」）
    expect(html).not.toContain('data-novel-section-toggle')      // 无手风琴：区块不做折叠开关
  })
  it('IA：列表级操作在表格之前——长列表下表格之下摸不着（操作收进列表头）', () => {
    const html = renderToString(createElement(SettingsSection))
    const atTable = html.indexOf('class="novel-table"')
    expect(atTable).toBeGreaterThan(-1)
    expect(html.indexOf('data-novel-source-filter')).toBeLessThan(atTable)   // 过滤工具在表前
    expect(html.indexOf('data-novel-import-open')).toBeLessThan(atTable)     // 导入入口在表前
  })
  it('设置「小说」区块自带样式层（挂载点无关的自足性：组件在哪棵树渲染 novel-* 类都不裸奔）', () => {
    const html = renderToString(createElement(SettingsSection))
    expect(html).toContain('data-novel-style')
    expect(html).toContain('.novel-btn')
  })
  it('状态条不吃布局：条身 absolute、锚是铺满视口的常驻层（默认 click-through）', () => {
    // 状态条不许吃布局：条身 absolute，锚是铺满视口的常驻层——启停不得顶动区块。
    expect(NOVEL_CSS).toMatch(/\.novel-status-bar\s*\{[^}]*position:\s*absolute/)
    expect(NOVEL_CSS).toMatch(/\.novel-shell-status\s*\{[^}]*pointer-events:\s*none/)
    expect(NOVEL_CSS).toMatch(/\.novel-shell-status \.novel-status-bar\s*\{[^}]*pointer-events:\s*auto/)
  })
  it('样式层注入：渲染含 <style data-novel-style> 与基础类', () => {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-style')
    expect(html).toContain('.novel-btn')
  })
  it('样式层恰一条：书源管理 tab 同树只注一条（SettingsSection 单飞时仍自带）', () => {
    const count = (s: string): number => (s.match(/data-novel-style/g) ?? []).length
    routeStore.set({ route: { name: 'sources' } })
    expect(count(renderToString(createElement(NovelView)))).toBe(1)   // 宿主根注入，子组件让位
    routeStore.set({ route: { name: 'shelf' } })
    expect(count(renderToString(createElement(NovelView)))).toBe(1)
    expect(count(renderToString(createElement(SettingsSection)))).toBe(1)  // 离开宿主仍自足
  })
  it('设置 tab：常驻入口；设置面缺席时页内报不可用，样式层仍只一条', () => {
    const count = (s: string): number => (s.match(/data-novel-style/g) ?? []).length
    routeStore.set({ route: { name: 'settings' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="settings"')
    expect(html).toContain('宿主没有提供设置服务')
    expect(count(html)).toBe(1)
  })
  it('根容器是 flex 列布局（视图区 flex:1——height:100% 会把视图挤出视口）', () => {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-root')
    expect(html).toContain('data-novel-main')
    const css = html.slice(html.indexOf('data-novel-style'))
    expect(css).toContain('.novel-root')                  // 样式串含 flex 列定义
    expect(css).toContain('flex-direction: column')
  })
  it('阅读器：不放开 overflow——.novel-main 自己是 scrollport（放开就没有滚的容器）', () => {
    routeStore.set({ route: { name: 'reader', sourceId: 's', bookKey: 'k', title: 'T' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('data-novel-view="reader"')
    // 回归钉子：宿主链上的层都不滚（overflow 收着），链里没有 scrollport，
    // `.novel-main` 自己是唯一的滚动容器；放开 :has 规则即滚轮无效。
    expect(NOVEL_CSS).not.toContain('.novel-root:has([data-novel-view="reader"])')
    expect(NOVEL_CSS).not.toContain('.novel-main:has([data-novel-view="reader"])')
  })
  it('阅读器：未载章节不进 DOM（渲染占位块会把 scrollHeight 撑成整本书高，预取判据随之失效）', () => {
    routeStore.set({ route: { name: 'reader', sourceId: 's', bookKey: 'k', title: 'T' } })
    const html = renderToString(createElement(NovelView))
    expect(html).toContain('目录加载中…')                    // 目录未到：不渲染任何章块，也不渲染哨兵
    expect(html).not.toContain('data-chapter=')
    expect(html).not.toContain('data-novel-sentinel')
  })
  it('样式层不碰宿主 DOM：composer 与列宽把手都不由本插件藏（面板与 Conversation 互斥）', () => {
    // 直接断言样式串本身：renderToString 会把文本节点里的 " 转义成 &quot;，选择器断言走原串更可靠。
    // 宿主私有属性一个都不许出现——宿主改名时它不报错、只静默失效（守卫见 tests/client/host-dom-guard.test.ts）。
    for (const hostOwned of ['data-conversation-scroll', 'data-chain-overlay-fallback', 'data-width-handle', 'data-composer-seat']) {
      expect(NOVEL_CSS).not.toContain(hostOwned)
    }
    // 作用域仍在自己的两棵树：token 层与 reset 都钉在 .novel-root / [data-novel-scope] 上
    expect(NOVEL_CSS).toContain('.novel-root, [data-novel-scope]')
    routeStore.set({ route: { name: 'reader', sourceId: 's', bookKey: 'k', title: 'T' } })
    expect(renderToString(createElement(NovelView))).toContain('data-novel-style')   // 样式层确实随视图注入
  })
  it('没有独立的 tab 栏（导航只有顶部三 tab）', () => {
    routeStore.set({ route: { name: 'shelf' } })
    const html = renderToString(createElement(NovelView))
    expect(html).not.toContain('data-novel="tabbar"')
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
