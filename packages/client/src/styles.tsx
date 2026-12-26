import type { ReactNode } from 'react'
import {
  MOYU_COLUMN_WIDTH_CSS,
  MOYU_COMPOSER_MAX_HEIGHT,
  MOYU_COMPOSER_OVERHANG,
  MOYU_DOCK_DEFAULT_RATIO,
  MOYU_DOCK_STRIP_HEIGHT,
  MOYU_MENU_MAX_WIDTH,
  MOYU_MENU_VIEWPORT_GUTTER,
  MOYU_NARROW_MAX_WIDTH,
  MOYU_SESSION_HEADER_HEIGHT,
} from './moyu/geometry.js'
import cityCss from './styles/city.css?inline'
import configPageCss from './styles/config-page.css?inline'
import controlsCss from './styles/controls.css?inline'
import moyuComposerCss from './styles/moyu-composer.css?inline'
import moyuOverlaysCss from './styles/moyu-overlays.css?inline'
import moyuStageCss from './styles/moyu-stage.css?inline'
import moyuTrajectoryCss from './styles/moyu-trajectory.css?inline'
import overlaysCss from './styles/overlays.css?inline'
import readerCss from './styles/reader.css?inline'
import documentCss from './styles/document.css?inline'
import pdfCss from './styles/pdf.css?inline'
import searchCss from './styles/search.css?inline'
import shelfCss from './styles/shelf.css?inline'
import shellCss from './styles/shell.css?inline'
import sourcesCss from './styles/sources.css?inline'
import tokensCss from './styles/tokens.css?inline'
import ttsCss from './styles/tts.css?inline'

/**
 * 视觉 token 与全部样式规则的单一拼装点（`NovelStyles` 注入的那一份串）：样式本体是
 * `styles/*.css` 资产（可被格式化器与编辑器识别），这里只负责次序与几何量代入，
 * interface 仍是 `NOVEL_CSS` 一个串。
 * **次序即原单串的字符次序**——CSS 在同等特异度下由先后定胜负，按视图重排就是行为变化；
 * 块间只许有换行与空行，不许增删规则。
 *
 * 摸鱼四段里有 9 个像素/比例量来自 `moyu/geometry.ts`（视图也读同一份），构建产物里没有
 * 运行时 CSS 变量通道，故在 `.css` 里留 `__MOYU_*__` 占位、拼装时替换。占位只在
 * `styles/moyu-*.css` 内使用，新增占位必须同时改这里，否则会以原文进 DOM。
 */
const moyuFill = (css: string): string =>
  css
    .replaceAll('__MOYU_SESSION_HEADER_HEIGHT__', String(MOYU_SESSION_HEADER_HEIGHT))
    .replaceAll('__MOYU_DOCK_RATIO_PCT__', `${MOYU_DOCK_DEFAULT_RATIO * 100}%`)
    .replaceAll('__MOYU_COLUMN_WIDTH__', MOYU_COLUMN_WIDTH_CSS)
    .replaceAll('__MOYU_COMPOSER_MAX_HEIGHT__', String(MOYU_COMPOSER_MAX_HEIGHT))
    .replaceAll('__MOYU_COMPOSER_OVERHANG__', String(MOYU_COMPOSER_OVERHANG))
    .replaceAll('__MOYU_DOCK_STRIP_HEIGHT__', String(MOYU_DOCK_STRIP_HEIGHT))
    .replaceAll('__MOYU_MENU_MAX_WIDTH__', String(MOYU_MENU_MAX_WIDTH))
    .replaceAll('__MOYU_MENU_VIEWPORT_GUTTER__', String(MOYU_MENU_VIEWPORT_GUTTER))
    .replaceAll('__MOYU_NARROW_MAX_WIDTH__', String(MOYU_NARROW_MAX_WIDTH))

export const TOKENS_CSS = tokensCss
export const SHELL_CSS = shellCss
export const CONTROLS_CSS = controlsCss
export const MOYU_CSS =
  moyuFill(moyuStageCss) + moyuFill(moyuComposerCss) + moyuFill(moyuTrajectoryCss) + moyuFill(moyuOverlaysCss)
export const SOURCES_CSS = sourcesCss
export const SEARCH_CSS = searchCss
export const READER_CSS = readerCss + documentCss + pdfCss
export const SHELF_CSS = shelfCss
export const OVERLAYS_CSS = overlaysCss
export const CITY_CSS = cityCss
export const CONFIG_PAGE_CSS = configPageCss
export const TTS_CSS = ttsCss

export const NOVEL_CSS = [
  TOKENS_CSS,
  SHELL_CSS,
  CONTROLS_CSS,
  MOYU_CSS,
  SOURCES_CSS,
  SEARCH_CSS,
  READER_CSS,
  SHELF_CSS,
  OVERLAYS_CSS,
  CITY_CSS,
  CONFIG_PAGE_CSS,
  TTS_CSS,
].join('\n')

/** 常驻状态层（`shell.overlay`）自带的最小样式层：token、外壳状态条、控件、搜索泳道、浮层与迷你条。
 *  面板未开时不必把阅读器 / 书架 / 摸鱼 / 书源等重样式整份塞进宿主页面；次序与 `NOVEL_CSS` 一致，
 *  同一子树里 `NovelView` 仍注全量 `NOVEL_CSS`（等同名规则前后一致）。 */
export const STATUS_CSS = [TOKENS_CSS, SHELL_CSS, CONTROLS_CSS, SEARCH_CSS, OVERLAYS_CSS, TTS_CSS].join('\n')

/** 样式注入组件。`NovelView` 在根上注入一次；`SettingsSection` 单飞渲染时自带（`withStyles`
 *  缺省 true），被 NovelView 挂载时让位——同一棵树里注两遍等于同一份 CSS 进 DOM 两次。
 *  `status` 早挂但面板未开的常驻态传 `css={STATUS_CSS}`，只背自己用得到的那几层。
 *  以 <style data-novel-style> 注入；HMR 重载随 bundle 整体替换。
 *  走 dangerouslySetInnerHTML 而不是文本子节点：ReactDOMServer 会把文本子节点里的引号 escape
 *  成 `&#x27;`，而 <style> 是 raw text 元素、浏览器不解码实体——`content: ''` 这类带引号的
 *  声明会在 SSR 产物里整条失效（客户端 React DOM 走 textContent 才碰巧没事）。CSS 是仓内
 *  可信常量（NOVEL_CSS），不含任何外部输入，这里没有注入面。 */
export function NovelStyles({ css = NOVEL_CSS }: { css?: string } = {}): ReactNode {
  return <style data-novel-style dangerouslySetInnerHTML={{ __html: css }} />
}
