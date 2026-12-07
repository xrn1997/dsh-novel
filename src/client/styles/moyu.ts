/** 摸鱼舞台的样式块：按宿主会话界面的真几何拼一遍「对话流 / 轨迹 + 输入座 + 文件坞」。
 *
 *  量值取自宿主的真样式表（会话头、正文列、输入卡、进程行 / 披露行、文件坞与标签条的
 *  具体像素口径见 `moyu/geometry.ts` 与本文对应块的注）。像素写成本地几何变量，色值只读
 *  `--novel-*` 语义层——宿主换主题 / 换品牌色时整台舞台跟着走，不需要第二套色表。
 *  视图也要读的那批像素（断点、坞宽、正文列、输入卡高度上限、会话头 / 标签条高、
 *  快速打开偏移、菜单最大宽）只住 `moyu/geometry.ts`，这里用模板插值取。
 *
 *  作用域纪律：舞台只盖插件主内容区（`.novel-moyu-stage` 由 `MoyuStage` 量
 *  `[data-novel-main]` 后写 left/top/width/height），不查询也不改宿主左栏；窄屏文件坞
 *  收成覆盖抽屉，但舞台本体的盒模型不变。
 *
 *  窄屏判据是**舞台内容宽**的容器查询（`.novel-moyu-shell` 上 `container-type: inline-size`），
 *  不再是视口媒体查询：宿主侧栏展开时舞台比视口窄，按视口宽切窄屏会让坞宽与正文 400 的账
 *  对不上。容器挂在 shell 而不是舞台根：舞台根下的菜单 / 气泡 / 快速打开都是 fixed 视口坐标，
 *  根上做布局包含会把它们改成相对舞台定位（`layout containment` 的副作用），整块错位。 */
import {
  MOYU_COMPOSER_MAX_HEIGHT,
  MOYU_COMPOSER_OVERHANG,
  MOYU_COLUMN_WIDTH_CSS,
  MOYU_DOCK_DEFAULT_RATIO,
  MOYU_DOCK_STRIP_HEIGHT,
  MOYU_MENU_MAX_WIDTH,
  MOYU_MENU_VIEWPORT_GUTTER,
  MOYU_NARROW_MAX_WIDTH,
  MOYU_SESSION_HEADER_HEIGHT,
} from '../moyu/geometry.js'

export const MOYU_CSS = `
/* ═══ 舞台骨架 ═══════════════════════════════════════════════════════════ */
.novel-moyu-stage {
  --novel-moyu-topbar-h: ${MOYU_SESSION_HEADER_HEIGHT}px;
  --novel-moyu-dock-w: ${MOYU_DOCK_DEFAULT_RATIO * 100}%;
  --novel-moyu-clearance: 16px;
  --novel-moyu-column-w: ${MOYU_COLUMN_WIDTH_CSS};
  --novel-moyu-tab-hit: 10px;
  --novel-moyu-side: calc(var(--novel-moyu-clearance) + var(--novel-moyu-clearance));
  position: fixed;
  left: 0;
  top: 0;
  z-index: calc(var(--novel-z-modal) - 1);
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  color: var(--novel-text);
  background: var(--novel-bg);
  font-family: var(--novel-font-text);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.6;
}
.novel-moyu-stage *, .novel-moyu-stage *::before, .novel-moyu-stage *::after { box-sizing: border-box; }
.novel-moyu-stage :where(button, input, textarea) { font: inherit; }
.novel-moyu-stage button { color: inherit; cursor: pointer; }
.novel-moyu-stage button:disabled { cursor: default; }
.novel-moyu-stage button:focus-visible,
.novel-moyu-stage input:focus-visible,
.novel-moyu-stage textarea:not(.novel-moyu-input):focus-visible {
  outline: 2px solid var(--novel-ring);
  outline-offset: 1px;
}
.novel-moyu-stage svg { fill: none; stroke: currentColor; stroke-width: 1; stroke-linecap: round; stroke-linejoin: round; }
.novel-moyu-stage svg.novel-moyu-svg-fill { fill: currentColor; stroke: none; }
.novel-moyu-shell {
  /* 窄屏判据的容器：内容宽＝舞台内容宽（视图读同一格实测值）。舞台根不做容器——根下的
     fixed 菜单 / 气泡 / 快速打开按视口坐标定位，布局包含会把它们改成相对舞台。 */
  container-type: inline-size;
  display: flex;
  flex: 1;
  min-height: 0;
}
.novel-moyu-main {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--novel-bg);
}

/* ═══ 会话头：两行，76px（宿主 ConversationHeader） ═════════════════════ */
.novel-moyu-header {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  flex: none;
  min-height: var(--novel-moyu-topbar-h);
  padding: 10px 28px 0 20px;
  border-bottom: 0.5px solid var(--novel-border-mid);
}
.novel-moyu-header-leading { grid-column: 1; grid-row: 1; display: flex; align-items: center; gap: var(--novel-sp-3); }
.novel-moyu-title-row {
  grid-column: 2;
  container-type: inline-size;
  display: flex;
  align-items: center;
  gap: 0;
  min-width: 0;
  min-height: 30px;
  padding-inline-start: max(0px, calc(var(--dsh-frame-leading-clearance, 0px) - 20px));
}
.novel-moyu-title-cluster {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 10px;
  min-width: 0;
  --title-cluster-fade: 20px;
  margin: -4px calc(-1 * var(--title-cluster-fade)) -4px -4px;
  padding: 4px var(--title-cluster-fade) 4px 4px;
  overflow: clip;
  mask-image: linear-gradient(to left, transparent calc(0.3 * var(--title-cluster-fade)), currentColor var(--title-cluster-fade));
}
.novel-moyu-crumbs {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-1);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.novel-moyu-crumb {
  display: inline-block;
  max-width: 220px;
  overflow: hidden;
  padding: var(--novel-sp-1) var(--novel-sp-3);
  border: 0;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-base);
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
@media (hover: hover) {
  button.novel-moyu-crumb:hover { background: var(--novel-hover); }
}
.novel-moyu-crumb.is-current { color: var(--novel-text); font-weight: 500; cursor: default; }
.novel-moyu-crumb.is-current:hover { background: transparent; }
.novel-moyu-crumb-sep { color: var(--novel-caption); font-size: var(--novel-fs-base); line-height: 20px; }
.novel-moyu-header-utilities { display: flex; flex: none; align-items: center; gap: var(--novel-sp-3); margin-left: 20px; }
.novel-moyu-header-corner { display: flex; flex: none; align-items: center; margin-left: 8px; margin-right: -16px; }
.novel-moyu-header-corner:empty { display: none; }
.novel-moyu-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
}
@media (hover: hover) {
  .novel-moyu-icon-btn:hover:not(:disabled) { background: var(--novel-hover); }
}
.novel-moyu-icon-btn:disabled { opacity: .4; }
.novel-moyu-icon-btn svg { width: 15px; height: 15px; flex: none; }
.novel-moyu-tool {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 6px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  line-height: 1;
}
@media (hover: hover) {
  .novel-moyu-tool:hover:not(:disabled) { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-tool[aria-pressed='true'],
.novel-moyu-tool[aria-expanded='true'] { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-tool:disabled { opacity: .4; }
.novel-moyu-tool svg { width: 15px; height: 15px; flex: none; }

.novel-moyu-tabs-row {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  grid-column: 1 / -1;
  align-items: flex-start;
  gap: 16px 20px;
  width: 100%;
  min-width: 0;
  margin-top: 10px;
  padding-left: 8px;
}
.novel-moyu-view-tabs { display: flex; flex-wrap: wrap; gap: 32px; min-width: 0; min-height: 25px; }
.novel-moyu-tab {
  position: relative;
  min-height: 35px;
  margin: -10px calc(-1 * var(--novel-moyu-tab-hit)) 0;
  padding: 10px var(--novel-moyu-tab-hit) 9px;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-md);
  font-weight: 500;
  line-height: 16px;
}
.novel-moyu-tab-label { display: block; max-width: 88px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-tab::after {
  position: absolute;
  right: var(--novel-moyu-tab-hit);
  bottom: -1px;
  left: var(--novel-moyu-tab-hit);
  height: 2px;
  border-radius: 2px;
  background: transparent;
  content: '';
}
.novel-moyu-tab.is-on { color: var(--novel-business); }
.novel-moyu-tab.is-on::after { background: var(--novel-business); }
.novel-moyu-tabs-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-top: -3px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
}
.novel-moyu-tabs-more:hover { background: var(--novel-hover); }
.novel-moyu-tabs-more[aria-expanded="true"] { background: var(--novel-hover); }
.novel-moyu-tabs-more svg { width: 13px; height: 13px; }

/* ═══ 会话体：滚动列 / 轨迹分栏 + 吸底输入座 ═══════════════════════════ */
.novel-moyu-body {
  --novel-moyu-column-w: ${MOYU_COLUMN_WIDTH_CSS};
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.novel-moyu-scroll {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  margin-right: 2px;
  overflow-x: clip;
  overflow-y: auto;
  overscroll-behavior-y: none;
  scrollbar-gutter: stable;
}
.novel-moyu-view-area { display: flex; flex: 1 0 auto; flex-direction: column; min-height: auto; }
.novel-moyu-flow-wrap { padding: 16px calc(var(--novel-moyu-clearance) + 16px) 16px; }
.novel-moyu-column {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: var(--novel-moyu-column-w);
  margin: 0 auto;
}

/* ═══ 一个对话轮：用户气泡 → 过程 → 正文 → 尾栏 ═══════════════════════ */
.novel-moyu-turn { display: flex; flex-direction: column; }
.novel-moyu-turn + .novel-moyu-turn { margin-top: 28px; }
.novel-moyu-user-row { display: flex; flex-direction: column; align-items: flex-end; gap: var(--novel-sp-2); }
.novel-moyu-user-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--novel-sp-3);
  min-width: 0;
  max-width: min(calc(var(--novel-moyu-column-w) * 0.702), 82%);
}
.novel-moyu-user-bubble {
  max-width: 100%;
  padding: 10px 16px;
  border-radius: var(--novel-r-xl);
  background: var(--novel-bubble);
  color: var(--novel-text);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(22px + var(--dsh-content-font-delta, 0px));
  white-space: pre-wrap;
  word-break: break-word;
}
.novel-moyu-user-actions {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-3);
  height: calc(28px + var(--dsh-content-font-delta, 0px));
}
.novel-moyu-user-time {
  padding-right: 12px;
  color: var(--novel-text-3);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap;
}
/* 早先轮次默认隐去用户行与轮尾动作，悬停或聚焦时渐显（宿主 MessageIconActions 口径）。 */
@media (hover: hover) {
  .novel-moyu-turn[data-actions-reveal="hover"] .novel-moyu-user-actions,
  .novel-moyu-turn[data-actions-reveal="hover"] .novel-moyu-tail-actions {
    opacity: 0;
    transition: opacity 80ms ease;
  }
  .novel-moyu-turn[data-actions-reveal="hover"]:hover .novel-moyu-user-actions,
  .novel-moyu-turn[data-actions-reveal="hover"]:focus-within .novel-moyu-user-actions,
  .novel-moyu-turn[data-actions-reveal="hover"]:hover .novel-moyu-tail-actions,
  .novel-moyu-turn[data-actions-reveal="hover"]:focus-within .novel-moyu-tail-actions {
    opacity: 1;
  }
}

.novel-moyu-process-hdr {
  display: flex;
  align-items: center;
  width: 100%;
  height: calc(33px + var(--dsh-content-font-delta, 0px));
  margin-top: 16px;
  padding: 0 0 8px;
  border: none;
  border-bottom: 0.5px solid var(--novel-border);
  background: none;
  color: var(--novel-text-3);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  text-align: left;
  transition: color 100ms ease;
}
.novel-moyu-process-hdr:hover { color: var(--novel-text-2); }
.novel-moyu-process-dur { font-family: var(--novel-font-mono); font-variant-numeric: tabular-nums; }
.novel-moyu-process-chevron {
  flex: none;
  width: calc(14px + var(--dsh-content-font-delta, 0px));
  height: calc(14px + var(--dsh-content-font-delta, 0px));
  margin-left: var(--novel-sp-1);
  transition: transform 100ms ease;
}
.novel-moyu-process-hdr[aria-expanded="true"] .novel-moyu-process-chevron { transform: rotate(180deg); }

.novel-moyu-process-group { display: flex; flex-direction: column; gap: var(--novel-sp-1); margin-top: var(--novel-sp-5); }
.novel-moyu-group-hdr {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: var(--novel-text-3);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  text-align: left;
  transition: color 100ms ease;
}
.novel-moyu-group-hdr[aria-expanded="true"] { padding-bottom: 8px; }
@media (hover: hover) {
  .novel-moyu-group-hdr:hover { color: var(--novel-text-2); }
  .novel-moyu-group-hdr[data-expandable="true"]:hover .novel-moyu-disclosure-icon { opacity: 0; }
  .novel-moyu-group-hdr[data-expandable="true"]:hover .novel-moyu-disclosure-chevron { opacity: 1; }
}
.novel-moyu-group-hdr[data-expanded="true"] .novel-moyu-disclosure-icon { opacity: 0; }
.novel-moyu-group-hdr[data-expanded="true"] .novel-moyu-disclosure-chevron { opacity: 1; }
.novel-moyu-group-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-group-body {
  display: flex;
  flex-direction: column;
  gap: var(--novel-sp-1);
  max-height: min(400px, 50vh);
  overflow-y: auto;
}

.novel-moyu-disclosure { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.novel-moyu-disclosure-line {
  display: flex;
  align-items: center;
  width: 100%;
  height: calc(24px + var(--dsh-content-font-delta, 0px));
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  text-align: left;
  transition: color 100ms ease;
}
.novel-moyu-disclosure-line:hover { color: var(--novel-text-2); }
.novel-moyu-disclosure-toggle {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.novel-moyu-disclosure-leading {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: calc(16px + var(--dsh-content-font-delta, 0px));
  height: calc(16px + var(--dsh-content-font-delta, 0px));
  margin-right: var(--novel-sp-2);
  color: inherit;
}
.novel-moyu-disclosure-leading svg {
  width: calc(14px + var(--dsh-content-font-delta, 0px));
  height: calc(14px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.novel-moyu-disclosure-icon { display: inline-flex; opacity: 1; transition: opacity 100ms ease; }
.novel-moyu-disclosure-chevron { position: absolute; inset: 0; margin: auto; display: inline-flex; align-items: center; justify-content: center; opacity: 0; transition: opacity 100ms ease; }
@media (hover: hover) {
  .novel-moyu-disclosure-line[data-expandable="true"]:hover .novel-moyu-disclosure-icon { opacity: 0; }
  .novel-moyu-disclosure-line[data-expandable="true"]:hover .novel-moyu-disclosure-chevron { opacity: 1; }
}
.novel-moyu-disclosure-line[data-expanded="true"] .novel-moyu-disclosure-icon { opacity: 0; }
.novel-moyu-disclosure-line[data-expanded="true"] .novel-moyu-disclosure-chevron { opacity: 1; }
.novel-moyu-disclosure[data-open] .novel-moyu-disclosure-line {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--novel-bg);
}
.novel-moyu-disclosure-title { flex: none; font-size: var(--dsh-content-font-size-secondary, 13px); font-weight: 400; line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: inherit; }
.novel-moyu-disclosure-sep {
  flex: none;
  width: 2px;
  height: 2px;
  margin: 0 var(--novel-sp-3);
  border-radius: 1px;
  background: var(--novel-caption);
}
.novel-moyu-disclosure-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: inherit;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-file-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
  cursor: pointer;
}
.novel-moyu-disclosure-summary.is-streaming {
  -webkit-mask-image: linear-gradient(to right, black calc(100% - 48px), transparent);
  mask-image: linear-gradient(to right, black calc(100% - 48px), transparent);
  text-overflow: clip;
}
.novel-moyu-think-body {
  padding: var(--novel-sp-1) 0 var(--novel-sp-1) 22px;
  color: var(--novel-text-3);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: pre-wrap;
}
.novel-moyu-shimmer { position: relative; display: inline-block; }
@supports ((-webkit-background-clip: text) or (background-clip: text)) {
  .novel-moyu-shimmer[data-active="true"] {
    color: transparent;
    background-image: linear-gradient(105deg, var(--novel-text-3) 0%, var(--novel-text-3) 38%,
      var(--novel-shimmer) 50%, var(--novel-text-3) 62%, var(--novel-text-3) 100%);
    background-clip: text;
    -webkit-background-clip: text;
    background-size: 220% 100%;
    animation: novel-moyu-text-shimmer 1.6s linear infinite;
  }
}
@keyframes novel-moyu-text-shimmer {
  from { background-position: 100% 0; }
  to { background-position: -100% 0; }
}

/* 助手正文（宿主 AssistantMarkdown / MarkdownText 真实排版原语） */
.novel-moyu-assistant-body {
  display: block;
  min-width: 0;
  margin-top: var(--novel-sp-4);
  overflow-wrap: anywhere;
  color: var(--novel-text);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}
.novel-moyu-assistant-body > :first-child { margin-top: 0; }
.novel-moyu-assistant-body > :last-child { margin-bottom: 0; }
.novel-moyu-assistant-body p { margin: 16px 0; overflow-wrap: break-word; white-space: pre-wrap; }
.novel-moyu-assistant-body strong { font-weight: 600; }
.novel-moyu-assistant-body ul { margin: 16px 0; padding-left: 18px; }
.novel-moyu-assistant-body li { margin: 0; overflow-wrap: break-word; white-space: pre-wrap; }
.novel-moyu-assistant-body li:not(:first-child) { margin-top: 6px; }
.novel-moyu-assistant-body li::marker { line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: var(--novel-text-2); }
.novel-moyu-assistant-body blockquote {
  margin: 16px 0;
  padding-left: 14px;
  border-left: 2px solid var(--novel-caption);
  color: var(--novel-text);
}
.novel-moyu-assistant-body blockquote > p { margin: 8px 0; }
.novel-moyu-assistant-body blockquote > :first-child { margin-top: 0; }
.novel-moyu-assistant-body blockquote > :last-child { margin-bottom: 0; }
.novel-moyu-assistant-body hr {
  display: block;
  height: 0.5px;
  margin: 32px 0;
  border: none;
  background: var(--novel-border);
}
.novel-moyu-p { margin: 0; overflow-wrap: break-word; white-space: pre-wrap; }
.novel-moyu-p.is-tts-live { padding-left: 10px; border-left: 2px solid var(--novel-business); }
.novel-moyu-link {
  padding: 0;
  border: 0;
  border-left: 3px solid transparent;
  border-right: 3px solid transparent;
  border-top: 2px solid transparent;
  border-bottom: 2px solid transparent;
  margin-left: -3px;
  margin-right: -3px;
  background: transparent;
  color: var(--novel-link);
  font-weight: 500;
  text-decoration: none;
}
@media (hover: hover) {
  .novel-moyu-link:hover {
    outline: none;
    text-decoration: underline dotted var(--novel-link);
    text-underline-offset: 3px;
  }
}
.novel-moyu-link:focus {
  outline: none;
  text-decoration: underline dotted var(--novel-link);
  text-underline-offset: 3px;
}

/* 折叠插图：宿主 FileCard 附件条 */
.novel-moyu-illust-wrap { display: flex; flex-direction: column; gap: var(--novel-sp-3); align-items: flex-start; margin: 16px 0; }
.novel-moyu-illust-card {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: 100%;
  padding: 7px 12px;
  border: 0.5px solid var(--novel-border);
  border-radius: var(--novel-r-md);
  background: var(--novel-layer-1);
  color: var(--novel-text-2);
  font-size: 12.5px;
  text-align: left;
}
.novel-moyu-illust-card:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-illust-name {
  overflow: hidden;
  color: var(--novel-text);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-illust-meta {
  color: var(--novel-text-3);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-xs);
  white-space: nowrap;
}
.novel-moyu-illust-preview {
  display: flex;
  flex-direction: column;
  gap: var(--novel-sp-3);
  width: min(360px, 100%);
  padding: 10px;
  border: 0.5px solid var(--novel-border);
  border-radius: var(--novel-r-md);
  background: var(--novel-code-bg);
}
.novel-moyu-illust-preview img { display: block; max-width: 100%; max-height: 420px; margin: 0 auto; object-fit: contain; }
.novel-moyu-illust-foot { display: flex; align-items: center; justify-content: space-between; color: var(--novel-text-3); font-size: 11.5px; }

/* 运行中：深度求索 + 鲸尾（宿主 RunningStatus） */
.novel-moyu-running {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-top: var(--novel-sp-4);
  color: var(--novel-deep-diving);
  font-size: calc(var(--dsh-content-font-size, 14px) - 2px);
  line-height: calc(22px + var(--dsh-content-font-delta, 0px));
}
.novel-moyu-running-divider {
  position: absolute;
  top: -4px;
  right: 0;
  left: 0;
  height: 0.5px;
  background: color-mix(in srgb, var(--novel-border-faint) 75%, var(--novel-border));
  opacity: 0;
  pointer-events: none;
}
.novel-moyu-running[data-has-output] .novel-moyu-running-divider { opacity: 1; }
@media (prefers-reduced-motion: no-preference) {
  .novel-moyu-running-divider { transition: opacity 160ms ease; }
}
.novel-moyu-running-content { display: inline-flex; align-items: center; gap: var(--novel-sp-2); height: 28px; margin-top: var(--novel-sp-1); }
.novel-moyu-running-icon { display: inline-flex; flex: none; width: 14px; height: 14px; }
.novel-moyu-running-icon svg { width: 14px; height: 14px; }
.novel-moyu-running-text { font-variant-numeric: tabular-nums; }
@supports ((-webkit-background-clip: text) or (background-clip: text)) {
  .novel-moyu-running-text.is-shimmer {
    color: transparent;
    background: linear-gradient(105deg, var(--novel-deep-diving) 0%, var(--novel-deep-diving) 38%,
      var(--novel-shimmer) 50%, var(--novel-deep-diving) 62%, var(--novel-deep-diving) 100%);
    background-clip: text;
    -webkit-background-clip: text;
    background-size: 220% 100%;
    animation: novel-moyu-text-shimmer 1.5s linear infinite;
  }
}

/* 错误行（宿主 MessageItem turnErrorRow） */
.novel-moyu-error-row {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) auto;
  gap: var(--novel-sp-3);
  align-items: start;
  margin-top: 5px;
  padding: 2px 0;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
}
.novel-moyu-error-dot { width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; corner-shape: round; background: var(--novel-err); }
.novel-moyu-error-copy { min-width: 0; overflow-wrap: anywhere; }
.novel-moyu-error-title { margin-right: var(--novel-sp-2); color: var(--novel-err); font-weight: 600; }
.novel-moyu-error-msg { color: var(--novel-text-2); }
.novel-moyu-error-code {
  color: var(--novel-text-3);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
  line-height: 18px;
}

/* 轮尾动作（宿主 TurnTailNodeView + MessageIconActions + TurnUsagePanel） */
.novel-moyu-tail-actions {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-3);
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  margin-top: var(--novel-sp-5);
  margin-left: -6px;
  color: var(--novel-text-3);
}
.novel-moyu-msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-3);
}
@media (hover: hover) {
  .novel-moyu-msg-action:hover:not(:disabled) { background: var(--novel-hover); color: var(--novel-text-2); }
}
.novel-moyu-msg-action:disabled { opacity: .4; }
.novel-moyu-msg-action svg { width: 15px; height: 15px; flex: none; }
.novel-moyu-tail-actions .novel-moyu-msg-action svg {
  width: calc(16px + var(--dsh-content-font-delta, 0px));
  height: calc(16px + var(--dsh-content-font-delta, 0px));
}
.novel-moyu-tail-info {
  display: inline-flex;
  align-items: center;
  gap: var(--novel-sp-3);
  min-width: 0;
  margin-left: var(--novel-sp-3);
  color: var(--novel-text-3);
  font-size: var(--novel-fs-sm);
  line-height: 24px;
  font-variant-numeric: tabular-nums;
}
.novel-moyu-tail-usage {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--novel-r-sm);
  color: var(--novel-text-3);
  font-size: var(--novel-fs-sm);
  white-space: nowrap;
}
.novel-moyu-tail-usage svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.novel-moyu-tail-time { white-space: nowrap; }
.novel-moyu-next-chapter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  margin-left: auto;
  padding: 0 10px;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
  line-height: 1;
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-next-chapter:hover:not(:disabled) {
    background: var(--novel-hover);
    color: var(--novel-text);
  }
}
.novel-moyu-next-chapter:disabled { opacity: .4; cursor: default; }
.novel-moyu-next-chapter svg { width: 13px; height: 13px; flex: none; }

/* 回到底部：吸底圆钮（宿主 ChatView） */
.novel-moyu-to-bottom-slot {
  position: sticky;
  bottom: calc(136px + 16px);
  z-index: 8;
  display: flex;
  justify-content: flex-end;
  height: 0;
  padding-right: max(
    calc(var(--novel-moyu-clearance) + 16px),
    calc((100% - var(--novel-moyu-column-w)) / 2)
  );
  pointer-events: none;
}
.novel-moyu-to-bottom {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  margin-top: -34px;
  padding: 0;
  border: 0;
  border-radius: 100px;
  corner-shape: round;
  background: var(--novel-float);
  color: var(--novel-text);
  --novel-elevation-stroke-color: var(--novel-border-mid);
  box-shadow: var(--novel-elevation-panel);
  pointer-events: auto;
}
@media (hover: hover) {
  .novel-moyu-to-bottom:hover { background: var(--novel-float-hover); }
}
.novel-moyu-to-bottom svg { width: 16px; height: 16px; }

/* ═══ 吸底输入座（宿主 InputBar + ComposerStack + StatsPills + ContextMeter） ═══ */
.novel-moyu-composer-seat {
  position: sticky;
  bottom: 0;
  z-index: 9;
  margin-top: auto;
  overflow-anchor: none;
  background: linear-gradient(180deg,
    color-mix(in srgb, var(--novel-bg) 0%, transparent) 0px,
    var(--novel-bg) 36px);
}
.novel-moyu-composer-seat.is-overlay {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  margin-top: 0;
}
.novel-moyu-composer-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.novel-moyu-composer-root {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 var(--novel-moyu-clearance) 4px;
}
/* 新建会话形态工作区选择行（位于输入卡上方、与卡左缘对齐，类似宿主 EmptyHero 的 heroWorkspaceRow）。 */
.novel-moyu-workspace-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 2px;
  width: 100%;
  max-width: calc(var(--novel-moyu-column-w) + ${MOYU_COMPOSER_OVERHANG}px);
  min-height: 28px;
  margin-bottom: 6px;
  /* 右缘内收一个输入卡圆角半径（28px）减进度线自身内衬（4px）：控制器右缘落在圆角切线内，
     进度线不会从圆角上方突出去；chip 左缘仍按宿主新会话形态留 8px。 */
  padding: 0 24px 0 8px;
}
.novel-moyu-composer-anchor {
  position: relative;
  width: 100%;
  max-width: calc(var(--novel-moyu-column-w) + ${MOYU_COMPOSER_OVERHANG}px);
}
.novel-moyu-composer-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  padding-top: 8px;
  border: 0;
  border-radius: var(--novel-r-panel);
  background: var(--novel-input-fill);
  --novel-elevation-stroke-color: var(--novel-border);
  box-shadow: var(--novel-elevation-soft);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  --novel-scrollbar: var(--novel-scrollbar-elevated);
  --novel-scrollbar-hover: var(--novel-scrollbar-elevated-hover);
}
@media (pointer: coarse) {
  .novel-moyu-composer-card { font-size: max(16px, var(--dsh-content-font-size, 14px)); }
}
.novel-moyu-composer-scroll { max-height: ${MOYU_COMPOSER_MAX_HEIGHT}px; margin-right: 4px; overflow-y: auto; }
.novel-moyu-composer-scroll::-webkit-scrollbar-track { margin-top: 8px; }
.novel-moyu-composer-grow { position: relative; }
.novel-moyu-input {
  display: block;
  width: 100%;
  min-height: 36px;
  padding: 4px 8px 0 14px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--novel-text);
  caret-color: var(--novel-business);
  font-family: var(--novel-font-text);
  font-size: inherit;
  line-height: inherit;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  resize: none;
}
.novel-moyu-input:focus-visible { outline: none; }
.novel-moyu-input:disabled { opacity: .6; cursor: default; }
.novel-moyu-placeholder {
  position: absolute;
  inset: 4px 8px auto 14px;
  color: var(--novel-caption);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  user-select: none;
}
/* 附件横向轨道（宿主 AttachmentRail + FileCard + ComposerAttachments 口径）。 */
.novel-moyu-composer-attachments {
  display: flex;
  align-items: stretch;
  gap: 10px;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 4px 10px 6px 14px;
  scrollbar-width: none;
}
.novel-moyu-composer-attachments::-webkit-scrollbar { display: none; }
.novel-moyu-att-item {
  position: relative;
  flex: none;
  height: 64px;
  box-sizing: border-box;
}
.novel-moyu-att-image { width: 64px; }
.novel-moyu-att-thumb {
  position: relative;
  display: block;
  width: 64px;
  height: 64px;
  padding: 0;
  overflow: hidden;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: var(--novel-r-lg);
  background: var(--novel-hover);
}
button.novel-moyu-att-thumb { cursor: pointer; }
.novel-moyu-att-thumb.is-failed { border-color: var(--novel-err); }
.novel-moyu-att-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
.novel-moyu-att-fail-badge {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, var(--novel-layer-1) 65%, transparent);
  color: var(--novel-err);
}
.novel-moyu-att-fail-badge svg { width: 16px; height: 16px; }
.novel-moyu-att-file {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  width: 224px;
  padding: 0 12px;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: var(--novel-r-lg);
  background: var(--novel-layer-1);
}
.novel-moyu-att-file.is-failed { border-color: var(--novel-err); }
.novel-moyu-att-file-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: var(--novel-text-2);
}
.novel-moyu-att-file-icon svg { width: 20px; height: 20px; }
.novel-moyu-att-spinner {
  width: 18px;
  height: 18px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: novel-att-spin 0.8s linear infinite;
}
@keyframes novel-att-spin { to { transform: rotate(360deg); } }
.novel-moyu-att-file-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  padding: 6px 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}
.novel-moyu-att-file-body.is-retry { cursor: pointer; }
.novel-moyu-att-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--novel-text);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
}
.novel-moyu-att-meta {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-xs);
  line-height: 15px;
}
.novel-moyu-att-meta.is-failed { color: var(--novel-err); }
.novel-moyu-att-remove {
  position: absolute;
  top: 4px;
  right: 4px;
  z-index: 2;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--novel-text);
  color: var(--novel-on-solid);
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.16s ease;
}
.novel-moyu-att-remove svg { width: 10px; height: 10px; }
.novel-moyu-att-remove:focus-visible,
.novel-moyu-att-remove.is-failed { opacity: 1; }
.novel-moyu-att-remove.is-failed { background: var(--novel-err); }
@media (hover: hover) {
  .novel-moyu-att-item:hover .novel-moyu-att-remove { opacity: 1; }
}
@media (hover: none), (pointer: coarse) {
  .novel-moyu-att-remove { opacity: 1; }
}
.novel-moyu-att-progress {
  position: absolute;
  right: 10px;
  bottom: 5px;
  left: 10px;
  height: 2px;
  overflow: hidden;
  border-radius: 1px;
  background: var(--novel-border-faint);
}
.novel-moyu-att-progress-bar {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--novel-business);
}
/* 镜面层（宿主 composer 的 token 着色）：textarea 不能分段染色，所以让与它同字体、同内边距、
   同换行规则的这一层去画 token 的颜色——宿主那枚命令 chip 与纯文本引用共用 business 色
   （ReferenceChip.module.css 的 chip/label 口径，两边都不加粗）。
   textarea 自己的字随之透明，只留光标与选区；输入法组合期间退回普通 textarea 那一条。 */
.novel-moyu-input-mirror {
  position: absolute;
  inset: 0;
  overflow: hidden;
  padding: 4px 8px 0 14px;
  color: var(--novel-text);
  font-family: var(--novel-font-text);
  font-size: inherit;
  line-height: inherit;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  pointer-events: none;
  user-select: none;
}
.novel-moyu-input-token { color: var(--novel-business); }
.novel-moyu-input-hint { color: var(--novel-caption); }
/* 透明字方案要两条次序保证：textarea 抬到镜面层之上（否则光标与选区被镜面层的字盖住），
   以及它不画自己的滚动条（否则内滚时内容盒比镜面层窄，折行点对不上；滚动仍可用）。 */
.novel-moyu-input.is-mirrored {
  position: relative;
  z-index: 1;
  color: transparent;
  scrollbar-width: none;
}
.novel-moyu-input.is-mirrored::-webkit-scrollbar { display: none; }
.novel-moyu-input.is-mirrored::selection { background: var(--novel-active); }

.novel-moyu-draft-recovery,
.novel-moyu-draft-conflict {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 12px;
  font-size: var(--novel-fs-xs);
}
.novel-moyu-draft-recovery { color: var(--novel-text-2); }
.novel-moyu-draft-conflict { color: var(--novel-warn); }
.novel-moyu-draft-open-host {
  flex: none;
  padding: 2px 6px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-business);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.novel-moyu-draft-open-host:hover { background: var(--novel-active); }

.novel-moyu-composer-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
  padding: 2px 8px 6px;
  container-type: inline-size;
}
.novel-moyu-composer-tools,
.novel-moyu-composer-trailing {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.novel-moyu-composer-trailing { flex: none; margin-left: auto; }
@container (max-width: 460px) {
  .novel-moyu-launch-select .novel-moyu-select-label { display: none; }
}
.novel-moyu-composer-add {
  display: grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  cursor: pointer;
}
.novel-moyu-composer-add[aria-expanded="true"] { background: var(--novel-hover); color: var(--novel-text); }
@media (hover: hover) {
  .novel-moyu-composer-add:hover:not(:disabled) { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-composer-add:disabled { opacity: .45; cursor: default; }
.novel-moyu-composer-add svg { width: 16px; height: 16px; }
/* 宿主新会话工作区 / 访问模式 / 预设 / 模型触发器 chip。 */
.novel-moyu-select {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 240px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--novel-r-sm);
  background-color: transparent;
  color: var(--novel-text-2);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.novel-moyu-workspace-btn.is-bound { color: var(--novel-text); }
.novel-moyu-select-icon { display: inline-flex; flex: none; color: var(--novel-caption); }
.novel-moyu-select-icon svg { width: 16px; height: 16px; }
.novel-moyu-select-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.novel-moyu-select-chevron {
  display: inline-flex;
  flex: none;
  color: var(--novel-caption);
  transition: transform 120ms ease;
}
.novel-moyu-select-chevron svg { width: 12px; height: 12px; }
.novel-moyu-select[aria-expanded="true"] .novel-moyu-select-chevron { transform: rotate(180deg); }
.novel-moyu-select[aria-expanded="true"] { background-color: var(--novel-hover); }
@media (hover: hover) {
  .novel-moyu-select:hover:not(:disabled) { background-color: var(--novel-hover); }
}
.novel-moyu-select:disabled { opacity: .5; cursor: default; }
.novel-moyu-launch-select { max-width: 200px; }
.novel-moyu-launch-select .novel-moyu-select-icon { color: var(--novel-text-2); }
/* 计划模式激活 chip（宿主 PlanModeControl.module.css 口径：淡蓝底 + 悬浮换关图标）。 */
.novel-moyu-plan-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: var(--novel-active);
  color: var(--novel-business);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.novel-moyu-plan-chip:disabled { opacity: .5; cursor: default; }
.novel-moyu-plan-chip-icon { display: inline-flex; width: 14px; height: 14px; flex: none; }
.novel-moyu-plan-chip-icon svg { width: 14px; height: 14px; }
.novel-moyu-plan-chip .is-hover { display: none; }
@media (hover: hover) {
  .novel-moyu-plan-chip:hover:not(:disabled) .is-rest { display: none; }
  .novel-moyu-plan-chip:hover:not(:disabled) .is-hover { display: inline-flex; }
}
/* 模型触发器与二层菜单（宿主 ModelSelect.module.css 口径）。 */
.novel-moyu-model-wrap { position: relative; display: inline-flex; align-items: center; min-width: 0; }
.novel-moyu-model-trigger { max-width: 220px; gap: 4px; color: var(--novel-text); }
.novel-moyu-model-trigger-icon { display: none; flex: none; color: var(--novel-text-2); }
.novel-moyu-model-trigger-icon svg { width: 16px; height: 16px; }
.novel-moyu-model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.novel-moyu-model-effort {
  flex: 0 1000 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--novel-caption);
  font-weight: 400;
}
@container (max-width: 340px) {
  .novel-moyu-model-trigger-icon { display: inline-flex; }
  .novel-moyu-model-name,
  .novel-moyu-model-effort { display: none; }
}
/* 一枚菜单面两个身份：.novel-moyu-menu-surface 是给 JS 定位的 fixed 菜单
   （moyu-menu.tsx 的 moyuMenuPlacementOf 写 left/top），模型菜单却要贴着输入卡里的
   触发器 absolute 上翻。两条规则同优先级（都是单类），共享面又排在文件更后面，
   于是 fixed 会盖掉这里的 absolute——bottom: calc(100% + 6px) 随之按视口算，
   整块菜单落到视口上方外侧，被舞台的 overflow 裁掉，点下去「什么都出不来」。
   复合选择器抬一级：与共享面的先后顺序无关，定位恒归这里。 */
.novel-moyu-menu-surface.novel-moyu-model-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 1120;
  display: flex;
  flex-direction: column;
  min-width: 240px;
  max-width: min(420px, calc(100vw - 24px));
  max-height: 360px;
  overflow: hidden;
  padding: 6px;
  border-radius: var(--novel-r-lg);
}
.novel-moyu-model-cell { min-height: 34px; gap: 8px; padding: 6px 8px; }
.novel-moyu-model-cell-label { flex: 1 1 auto; color: var(--novel-text); font-weight: 500; }
.novel-moyu-model-cell-value {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--novel-text-3);
  font-size: 12px;
}
.novel-moyu-model-cell-chevron { display: inline-flex; flex: none; color: var(--novel-caption); }
.novel-moyu-model-cell-chevron svg { width: 12px; height: 12px; }
.novel-moyu-model-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  height: 28px;
  padding: 0 6px;
  margin-bottom: 4px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}
.novel-moyu-model-back:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-model-back svg { width: 12px; height: 12px; flex: none; }
.novel-moyu-model-search-row { position: relative; display: flex; align-items: center; margin-bottom: 6px; }
.novel-moyu-model-search {
  width: 100%;
  height: 30px;
  padding: 4px 8px;
  border: 1px solid var(--novel-border-faint);
  border-radius: var(--novel-r-md);
  outline: none;
  background: var(--novel-input-fill);
  color: var(--novel-text);
  font: inherit;
  font-size: 13px;
}
.novel-moyu-model-search.has-query { padding-right: 26px; }
.novel-moyu-model-search:focus { border-color: var(--novel-business); }
.novel-moyu-model-search-clear {
  position: absolute;
  right: 4px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  cursor: pointer;
}
.novel-moyu-model-search-clear:hover { color: var(--novel-text); }
.novel-moyu-model-search-clear svg { width: 12px; height: 12px; }
.novel-moyu-model-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.novel-moyu-model-empty { padding: 12px 10px; color: var(--novel-text-3); font-size: 13px; text-align: center; }

.novel-moyu-send {
  display: grid;
  flex: none;
  place-items: center;
  width: 34px;
  height: 34px;
  transform: translateY(-2px);
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: var(--novel-info-fill);
  color: var(--novel-on-solid);
  transition: background-color 100ms ease;
}
@media (hover: hover) {
  .novel-moyu-send:hover:not(:disabled) { background: var(--novel-info-hover); }
}
.novel-moyu-send:disabled { opacity: .4; }
.novel-moyu-send svg { width: 16px; height: 16px; }

/* 输入卡外下方的状态坞（宿主 InputBar .dock 的排面）：四格都是读者真读数，
   图标沿用宿主统计坞那三枚（仪表 / 数据库 / 环），只换含义。 */
.novel-moyu-composer-dock {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 18px;
  min-height: calc(22px + var(--dsh-content-font-delta-secondary, 0px));
  max-width: 100%;
  padding-top: 4px;
}
/* 坞面上的字色要压过舞台那条「button { color: inherit }」通用复位：
   多一层坞格作用域就够，别去改那条通用的特异度——一改，舞台里所有单类按钮色都跟着换档。
   在听提亮（is-live）与悬停 / 展开态写在本条之后，同特异度按顺序生效。 */
.novel-moyu-composer-dock .novel-moyu-stat-pill { color: var(--novel-text-3); }
.novel-moyu-stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.novel-moyu-stat-pill svg { width: 14px; height: 14px; flex: none; }
.novel-moyu-stat-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* 双段读数：两段同字色（宿主统计坞就是单一字色），只把中点滴一档，不造第二套色阶。 */
.novel-moyu-stat-secondary { color: inherit; }
.novel-moyu-stat-sep { color: var(--novel-caption); }
/* 四格都是按钮：悬停 / 展开态与宿主统计坞一致；听书在播时整格提亮。 */
.novel-moyu-stat-pill.is-btn {
  cursor: pointer;
  transition: background-color var(--novel-dur-fast) ease, color var(--novel-dur-fast) ease;
}
.novel-moyu-stat-pill.is-btn:focus-visible { outline: 2px solid var(--novel-ring); outline-offset: -2px; }
.novel-moyu-stat-pill.is-btn[aria-expanded="true"] { background: var(--novel-hover); color: var(--novel-text-2); }
@media (hover: hover) {
  .novel-moyu-stat-pill.is-btn:hover { background: var(--novel-hover); color: var(--novel-text-2); }
}
.novel-moyu-stat-pill.is-live { color: var(--novel-text-2); }
.novel-moyu-stat-pill.is-live svg { color: inherit; }
.novel-moyu-dock-listen { margin-left: 2px; }
/* 听书图标是 24 网格，按 15px 渲染以匹配前三格 14px 16-grid 视觉重量。 */
.novel-moyu-dock-listen svg { width: 15px; height: 15px; }
@container (width < ${MOYU_NARROW_MAX_WIDTH}px) {
  .novel-moyu-composer-dock { gap: 8px; }
  .novel-moyu-stat-pill { padding: 1px 6px; gap: 4px; }
  .novel-moyu-stat-secondary,
  .novel-moyu-stat-sep { display: none; }
}
.novel-moyu-progress-track { fill: none; stroke: var(--novel-border-mid); stroke-width: 2; }
.novel-moyu-progress-fill { fill: none; stroke: var(--novel-text-3); stroke-width: 2; stroke-linecap: round; }

/* 听书格的弹层：控制卡与原地设置视图共用容器（头行 + 主动作/传输区 + 2×2 配置格；无多余进度条与底栏）。 */
.novel-moyu-listen {
  position: relative;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(312px, calc(100vw - 24px));
  max-width: 100%;
  min-width: 0;
  padding: 14px;
}
.novel-moyu-listen.is-settings {
  width: min(352px, calc(100vw - 24px));
  padding: 12px 14px 14px;
}
.novel-moyu-listen.is-settings.is-cast {
  width: min(440px, calc(100vw - 24px));
}
.novel-moyu-listen .novel-tts-panel {
  position: static;
  right: auto;
  bottom: auto;
  z-index: auto;
  width: 100%;
  max-height: none;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  box-shadow: none;
  animation: none;
}
.novel-moyu-listen .novel-tts-panel[data-scroll="inner"] {
  /* 通用 [data-scroll="inner"] 规则带宽度与内边距，会撑破 352px 的听书坞；这里复位成嵌入面。 */
  width: 100%;
  padding: 0;
  max-height: min(72vh, calc(100vh - 120px));
}
.novel-moyu-listen-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.novel-moyu-listen-title {
  color: var(--novel-text);
  font-size: var(--novel-fs-md);
  font-weight: 500;
}
.novel-moyu-listen-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.novel-moyu-listen-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--novel-caption);
}
.novel-moyu-listen-dot.is-playing {
  background: var(--novel-ok);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--novel-ok) 20%, transparent);
}
/* 连败暂停：坞面听书格留一枚错误点（原因文案在弹层头行，ADR-0129 收窄 ADR-0125 决定 4）。 */
.novel-moyu-listen-dot.is-halted {
  background: var(--novel-err);
}
.novel-moyu-listen-cast {
  display: flex;
  align-items: center;
  min-width: 0;
}
/* 异常态（空章 / 连败暂停） */
.novel-moyu-listen-hint {
  max-width: 100%;
  padding: 6px 8px;
  border-radius: var(--novel-r-sm);
  background: var(--novel-hover);
  color: var(--novel-text-3);
  font-size: var(--novel-fs-xs);
  line-height: 16px;
  text-align: left;
  overflow-wrap: anywhere;
}
.novel-moyu-listen-hint.is-error {
  background: var(--novel-err-weak);
  color: var(--novel-err);
}
.novel-moyu-listen-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--novel-dur-fast) ease, color var(--novel-dur-fast) ease, border-color var(--novel-dur-fast) ease;
}
.novel-moyu-listen-btn:focus-visible { outline: 2px solid var(--novel-ring); outline-offset: -2px; }
.novel-moyu-listen-btn svg { width: 14px; height: 14px; flex: none; }
/* 主动作区：待机是一整枚醒目的「开始朗读」，在听是 上一段 / 暂停或继续(2/3) / 停止(1/3) / 下一段。 */
.novel-moyu-listen-hero { display: flex; flex-direction: column; }
.novel-moyu-listen-start {
  width: 100%;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--novel-r-md);
  background: var(--novel-info-fill);
  color: var(--novel-on-solid);
  font-size: var(--novel-fs-md);
  font-weight: 500;
}
@media (hover: hover) {
  .novel-moyu-listen-start:hover { background: var(--novel-info-hover); }
}
.novel-moyu-listen-start svg { width: 13px; height: 13px; }
.novel-moyu-listen-transport {
  display: grid;
  grid-template-columns: 34px minmax(0, 2fr) minmax(0, 1fr) 34px;
  gap: 6px;
  align-items: center;
}
.novel-moyu-listen-step {
  width: 34px;
  height: 36px;
  padding: 0;
  border-radius: var(--novel-r-md);
  background: var(--novel-hover);
  color: var(--novel-text-2);
}
.novel-moyu-listen-toggle {
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--novel-r-md);
  background: var(--novel-active);
  color: var(--novel-text);
  font-size: var(--novel-fs-md);
  font-weight: 500;
}
.novel-moyu-listen-toggle.is-paused {
  background: var(--novel-info-fill);
  color: var(--novel-on-solid);
}
.novel-moyu-listen-stop {
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 0 8px;
  gap: 4px;
  border-radius: var(--novel-r-md);
  background: var(--novel-hover);
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
  font-weight: 500;
}
.novel-moyu-listen-stop svg { width: 11px; height: 11px; }
.novel-moyu-listen-toggle > span,
.novel-moyu-listen-stop > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (hover: hover) {
  .novel-moyu-listen-step:hover { background: var(--novel-active); color: var(--novel-text); }
  .novel-moyu-listen-toggle:hover { background: var(--novel-hover-solid); color: var(--novel-text); }
  .novel-moyu-listen-toggle.is-paused:hover { background: var(--novel-info-hover); color: var(--novel-on-solid); }
  .novel-moyu-listen-stop:hover { background: var(--novel-err-weak); color: var(--novel-err); }
}
/* 2×2 配置格：两行信息层级（标签+图标 / 当前值），待机与在听全程可调，防长文本溢出。 */
.novel-moyu-listen-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.novel-moyu-listen-tile {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 4px;
  min-width: 0;
  width: 100%;
  padding: 8px 10px;
  border: 0.5px solid var(--novel-border-faint);
  border-radius: var(--novel-r-md);
  background: var(--novel-hover);
  color: var(--novel-text-2);
  text-align: left;
}
.novel-moyu-listen-tile.is-on {
  border-color: var(--novel-accent-line);
  background: var(--novel-brand-soft);
}
@media (hover: hover) {
  .novel-moyu-listen-tile:hover {
    border-color: var(--novel-border-mid);
    background: var(--novel-active);
  }
  .novel-moyu-listen-tile.is-on:hover {
    border-color: var(--novel-accent);
    background: var(--novel-brand-soft);
  }
}
.novel-moyu-listen-tile-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-xs);
  line-height: 14px;
}
.novel-moyu-listen-tile-label svg { width: 12px; height: 12px; flex: none; }
.novel-moyu-listen-tile-val {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
  min-width: 0;
  color: var(--novel-text);
  font-size: var(--novel-fs-sm);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
}
.novel-moyu-listen-tile.is-on .novel-moyu-listen-tile-val { color: var(--novel-business); }
.novel-moyu-listen-tile-val > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-listen-tile-val svg { width: 12px; height: 12px; flex: none; color: var(--novel-text-3); }
/* 设置内嵌动作：待机时主按钮直启，保留芯片风格的阅读器次级动作。 */
.novel-moyu-listen-inline-start {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--novel-info-fill);
  color: var(--novel-on-solid);
  font-size: var(--novel-fs-xs);
  font-weight: 500;
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-listen-inline-start:hover { background: var(--novel-info-hover); }
}
.novel-moyu-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
}
.novel-moyu-mini-btn:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-mini-btn svg { width: 14px; height: 14px; }

/* ═══ 轨迹三段式（宿主 TrajectoryView：32px 工具栏 + 50px 三泳道时间线 + 满幅双列表 + 右侧分栏检视器） ═══ */
.novel-moyu-traj {
  isolation: isolate;
  display: flex;
  flex: 1;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--novel-layer-1);
  color: var(--novel-text);
}
.novel-moyu-traj-toolbar {
  flex: none;
  min-height: 32px;
  border-bottom: 0.5px solid var(--novel-border);
  background: var(--novel-layer-1);
}
.novel-moyu-traj-toolbar-inner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  min-height: 32px;
  padding: 4px 6px;
  gap: 4px 8px;
}
.novel-moyu-traj-actions {
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
}
.novel-moyu-traj-toggle,
.novel-moyu-traj-action {
  display: inline-flex;
  flex: none;
  align-items: center;
  height: 20px;
  gap: 4px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-sm);
  line-height: 16px;
  cursor: pointer;
}
.novel-moyu-traj-toggle svg { width: 12px; height: 12px; flex: none; }
.novel-moyu-traj-toggle[aria-pressed='true'] { color: var(--novel-text); background: var(--novel-hover); }
@media (hover: hover) {
  .novel-moyu-traj-toggle:hover,
  .novel-moyu-traj-action:hover { color: var(--novel-text); background: var(--novel-hover); }
}
.novel-moyu-traj-action-icon { font: 14px/14px var(--novel-font-mono); color: var(--novel-text-3); }
.novel-moyu-traj-search {
  display: flex;
  flex: 0 1 164px;
  align-items: center;
  min-width: 84px;
  height: 22px;
  margin-left: auto;
  padding: 0 6px;
  gap: 4px;
  border: 0.5px solid var(--novel-border-strong);
  border-radius: var(--novel-r-sm);
  background: var(--novel-layer-2);
  color: var(--novel-caption);
}
.novel-moyu-traj-search:focus-within { border-color: var(--novel-business); background: var(--novel-layer-1); }
.novel-moyu-traj-search-icon { display: inline-flex; width: 11px; height: 11px; color: inherit; }
.novel-moyu-traj-search-icon svg { width: 11px; height: 11px; flex: none; }
.novel-moyu-traj-search-input {
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--novel-text);
  font-size: var(--novel-fs-sm);
}
.novel-moyu-traj-search-input::placeholder { color: var(--novel-caption); }
.novel-moyu-traj-search-input::-webkit-search-cancel-button { display: none; }

/* Band 2: 50px 3-Lane Timeline */
.novel-moyu-traj-timeline {
  flex: none;
  border-bottom: 0.5px solid var(--novel-border);
  user-select: none;
}
.novel-moyu-traj-plot {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  height: 50px;
  overflow: hidden;
  background: var(--novel-layer-2);
}
.novel-moyu-traj-lanes-labels {
  position: relative;
  border-right: 0.5px solid var(--novel-border-faint);
  color: var(--novel-caption);
  font-size: 10px;
  line-height: 1;
}
.novel-moyu-traj-lanes-labels span {
  position: absolute;
  right: 3px;
  height: 8px;
  display: flex;
  align-items: center;
}
.novel-moyu-traj-lanes-labels span:nth-child(1) { top: 7px; }
.novel-moyu-traj-lanes-labels span:nth-child(2) { top: 21px; }
.novel-moyu-traj-lanes-labels span:nth-child(3) { top: 35px; }
.novel-moyu-traj-track {
  position: relative;
  overflow: hidden;
  cursor: crosshair;
  touch-action: none;
}
.novel-moyu-traj-turn-tick {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 0.5px;
  background: var(--novel-border);
  pointer-events: none;
}
.novel-moyu-traj-range-band {
  position: absolute;
  top: 0;
  bottom: 0;
  background: color-mix(in srgb, var(--novel-business) 12%, transparent);
  border-left: 1px solid var(--novel-business);
  border-right: 1px solid var(--novel-business);
  pointer-events: none;
}
.novel-moyu-traj-hover-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--novel-border-mid);
  pointer-events: none;
}
.novel-moyu-traj-span {
  position: absolute;
  top: calc(var(--novel-traj-lane) * 14px + 7px);
  height: 8px;
  min-width: 2px;
  padding: 0;
  border: 0;
  border-radius: 1px;
  cursor: pointer;
}
.novel-moyu-traj-span[data-kind='user'] { background: var(--novel-business); opacity: .78; }
.novel-moyu-traj-span[data-kind='message'] { background: var(--novel-tag-msg-fg); }
.novel-moyu-traj-span[data-kind='tool'] { background: var(--novel-tag-tool-fg); }
.novel-moyu-traj-span[data-current='true'] {
  z-index: 1;
  opacity: 1;
  box-shadow: 0 0 0 1px var(--novel-layer-2), 0 0 0 2px var(--novel-business);
}
.novel-moyu-traj-span[data-selected='false'] { opacity: .2; }
.novel-moyu-traj-span[data-search-match='false'] { opacity: .14; }

/* Band 3: Split Ledger Table + Inline Inspector */
.novel-moyu-traj-split {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  container-type: inline-size;
}
.novel-moyu-traj-pane {
  flex: 1;
  min-width: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding-bottom: 168px;
  container: trajectory-table / inline-size;
}
.novel-moyu-traj-table {
  width: 100%;
  border-spacing: 0;
  table-layout: fixed;
  background: var(--novel-layer-1);
  color: var(--novel-text);
  font-size: var(--novel-fs-sm);
}
.novel-moyu-traj-col-event { width: 84px; }
.novel-moyu-traj-col-content { width: auto; }
.novel-moyu-traj-table tbody tr { cursor: pointer; }
@media (hover: hover) {
  .novel-moyu-traj-table tbody tr:hover { background: var(--novel-hover); }
}
.novel-moyu-traj-table tbody tr:focus-visible { outline: none; box-shadow: inset 0 0 0 1px var(--novel-ring); }
.novel-moyu-traj-table td {
  height: 30px;
  padding: 0 8px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  border-bottom: 0.5px solid var(--novel-border-faint);
}
.novel-moyu-traj-table tr[data-turn-start='true']:not(:first-child) td { position: relative; overflow: visible; }
.novel-moyu-traj-table tr[data-turn-start='true']:not(:first-child) td::before {
  content: '';
  position: absolute;
  z-index: 1;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--novel-border-faint);
  transform: translateY(-50%);
  pointer-events: none;
}
.novel-moyu-traj-table tr[data-selected='true'] { background: var(--novel-active); }
.novel-moyu-traj-table tr[data-timeline-focus='outside'] { opacity: .24; }
.novel-moyu-traj-table tr[data-collapsed-summary] td { height: 20px; }
.novel-moyu-traj-summary-btn {
  display: inline-flex;
  align-items: center;
  width: 100%;
  height: 20px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-sm);
  text-align: left;
}
.novel-moyu-traj-table td.novel-moyu-traj-event-cell {
  position: relative;
  overflow: visible;
  padding: 0 4px 0 36px;
}
.novel-moyu-traj-req-dot {
  position: absolute;
  z-index: 6;
  top: -3px;
  left: 12px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--novel-caption);
  pointer-events: none;
}
.novel-moyu-traj-turn-rail {
  position: absolute;
  z-index: 4;
  top: -1px;
  bottom: -1px;
  left: 0;
  width: 2px;
  background: var(--novel-traj-turn-accent);
  pointer-events: none;
}
.novel-moyu-traj-sel-rail {
  position: absolute;
  z-index: 5;
  top: 0;
  bottom: 0;
  left: 0;
  width: 3px;
  background: var(--novel-brand-new);
  pointer-events: none;
}
.novel-moyu-traj-turn-badge {
  position: absolute;
  z-index: 3;
  top: 0;
  left: 0;
  padding: 1px 5px;
  border-radius: 0 0 2px;
  background: var(--novel-platform-bg);
  color: var(--novel-text-3);
  font: 8px/10px var(--novel-font-mono);
  font-variant-numeric: tabular-nums;
}
.novel-moyu-traj-turn-badge.is-active { background: var(--novel-traj-turn-accent); color: var(--novel-business); }
.novel-moyu-traj-turn-compact { display: none; }
.novel-moyu-traj-event-inner { display: flex; align-items: center; }
.novel-moyu-traj-kind-slot { display: flex; justify-content: flex-end; width: 44px; }
.novel-moyu-traj-tag {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 5px;
  border-radius: var(--novel-r-xs);
  font-size: 10px;
  line-height: 16px;
  font-weight: 650;
  letter-spacing: 0.035em;
  white-space: nowrap;
}
.novel-moyu-traj-tag.is-user { color: var(--novel-tag-user-fg); background: var(--novel-tag-user-bg); }
.novel-moyu-traj-tag.is-message { color: var(--novel-tag-msg-fg); background: var(--novel-tag-msg-bg); justify-content: center; }
.novel-moyu-traj-tag.is-tool { color: var(--novel-tag-tool-fg); background: var(--novel-tag-tool-bg); }
.novel-moyu-traj-tag-icon { display: none; }
.novel-moyu-traj-table td.novel-moyu-traj-content-cell { padding-left: 4px; }
.novel-moyu-traj-content-text {
  display: block;
  overflow: hidden;
  color: var(--novel-text);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-traj-table tr[data-kind='tool'] .novel-moyu-traj-result-preview {
  display: grid;
  grid-template-columns: clamp(180px, calc(36cqw - 56px), 480px) minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
}
.novel-moyu-traj-result-req { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-traj-tool-name { color: var(--novel-text); font-weight: 500; }
.novel-moyu-traj-tool-args { margin-left: 7px; color: var(--novel-text-2); }
.novel-moyu-traj-inline-res { display: flex; align-items: center; min-width: 0; color: var(--novel-text-2); }
.novel-moyu-traj-arrow { flex: none; margin-right: 8px; color: var(--novel-caption); }
.novel-moyu-traj-inline-res-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@container trajectory-table (max-width: 620px) {
  .novel-moyu-traj-col-event { width: 50px; }
  .novel-moyu-traj-table td.novel-moyu-traj-event-cell { padding: 0 3px 0 28px; }
  .novel-moyu-traj-kind-slot, .novel-moyu-traj-tag { width: 19px; padding: 0; justify-content: center; }
  .novel-moyu-traj-tag-icon { display: inline-flex; width: 13px; height: 13px; }
  .novel-moyu-traj-tag-icon svg { width: 13px; height: 13px; }
  .novel-moyu-traj-tag-label, .novel-moyu-traj-turn-full { display: none; }
  .novel-moyu-traj-turn-compact { display: inline; }
}

/* Inline Right Split Inspector */
.novel-moyu-traj-details {
  position: relative;
  display: flex;
  flex: none;
  flex-direction: column;
  width: clamp(320px, 38%, 440px);
  max-width: calc(100% - 280px);
  min-height: 0;
  border-left: 0.5px solid var(--novel-border);
  background: var(--novel-layer-1);
}
.novel-moyu-traj-details-resize {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  z-index: 6;
  width: 8px;
  cursor: col-resize;
  touch-action: none;
}
.novel-moyu-traj-details-head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  height: 42px;
  padding: 0 8px 0 12px;
  border-bottom: 0.5px solid var(--novel-border);
}
.novel-moyu-traj-details-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.novel-moyu-traj-details-loc { color: var(--novel-text-2); font-size: var(--novel-fs-sm); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.novel-moyu-traj-detail-close {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-traj-detail-close:hover { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-traj-detail-close svg { width: 14px; height: 14px; }
.novel-moyu-traj-detail-tabs {
  display: flex;
  flex: none;
  height: 34px;
  padding: 0 8px;
  gap: 1px;
  border-bottom: 0.5px solid var(--novel-border);
  overflow-x: auto;
  scrollbar-width: none;
}
.novel-moyu-traj-detail-tab {
  position: relative;
  flex: none;
  padding: 0 9px;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-md);
}
.novel-moyu-traj-detail-tab.is-on { color: var(--novel-business); }
.novel-moyu-traj-detail-tab.is-on::after {
  content: '';
  position: absolute;
  left: 9px;
  right: 9px;
  bottom: 0;
  height: 2px;
  border-radius: 1px 1px 0 0;
  background: var(--novel-business);
}
.novel-moyu-traj-detail-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: 168px;
}
.novel-moyu-traj-detail-rows {
  margin: 0;
  padding: 8px 0;
  font-size: var(--novel-fs-md);
}
.novel-moyu-traj-detail-rows > div {
  display: grid;
  grid-template-columns: 94px minmax(0, 1fr);
  align-items: center;
  min-height: 22px;
  padding: 0 14px;
}
.novel-moyu-traj-detail-rows dt { color: var(--novel-text-3); }
.novel-moyu-traj-detail-rows dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--novel-text);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-traj-detail-preview { padding: 8px 14px; }
.novel-moyu-traj-detail-pre {
  margin: 0;
  padding: 10px 12px;
  border: 0.5px solid var(--novel-border-faint);
  border-radius: var(--novel-r-md);
  background: var(--novel-code-bg);
  color: var(--novel-text-2);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-word;
}
.novel-moyu-traj-detail-open {
  flex: none;
  box-sizing: border-box;
  height: 28px;
  margin: 8px 14px;
  padding: 0 10px;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-traj-detail-open:hover { background: var(--novel-hover); color: var(--novel-text); }
}
@media (max-width: 760px) {
  .novel-moyu-traj-details {
    position: absolute;
    z-index: 5;
    inset: 0 0 0 auto;
    width: min(92%, 420px);
    max-width: 92%;
    box-shadow: var(--novel-shadow-2);
  }
}

/* ═══ 文件坞：宽可拖（38px 标签条 + 38px 文件头 + 树 / CodeBlock 预览） ═══════ */
.novel-moyu-dock {
  position: relative;
  display: flex;
  flex: none;
  flex-direction: column;
  width: var(--novel-moyu-dock-w);
  height: 100%;
  border-left: 0.5px solid var(--novel-border-strong);
  background: var(--novel-bg);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.5;
  --novel-scrollbar: var(--novel-scrollbar-elevated);
  --novel-scrollbar-hover: var(--novel-scrollbar-elevated-hover);
  user-select: none;
}
.novel-moyu-dock-sep {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  z-index: 11;
  width: 8px;
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}
.novel-moyu-dock-sep:focus-visible { outline: 2px solid var(--novel-ring); outline-offset: -2px; }
.novel-moyu-dock-strip {
  display: flex;
  flex: none;
  gap: 4px;
  align-items: center;
  height: ${MOYU_DOCK_STRIP_HEIGHT}px;
  padding: 10px 6px 0 10px;
}
.novel-moyu-dock-strip-tabs {
  display: flex;
  flex: 0 1 auto;
  align-items: center;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scroll-behavior: smooth;
  scrollbar-width: none;
}
.novel-moyu-dock-strip-tabs::-webkit-scrollbar { display: none; }
.novel-moyu-dock-strip-tabs[data-strip-scroll='end'] { mask-image: linear-gradient(to right, black calc(100% - 24px), transparent); }
.novel-moyu-dock-strip-tabs[data-strip-scroll='start'] { mask-image: linear-gradient(to right, transparent, black 24px); }
.novel-moyu-dock-strip-tabs[data-strip-scroll='start end'] { mask-image: linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent); }
.novel-moyu-dock-slot {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 10px;
  height: 28px;
}
.novel-moyu-dock-slot::before { content: ''; width: 0.5px; height: 14px; background: var(--novel-border-strong); }
.novel-moyu-dock-tab.is-on + .novel-moyu-dock-slot::before,
.novel-moyu-dock-slot:has(+ .novel-moyu-dock-tab.is-on)::before { background: transparent; }
.novel-moyu-dock-tab {
  position: relative;
  display: flex;
  flex: 0 1 auto;
  align-items: center;
  min-width: 80px;
  max-width: 170px;
  height: 28px;
  border-radius: var(--novel-r-sm);
  background: transparent;
}
@media (hover: hover) {
  .novel-moyu-dock-tab:hover { background: var(--novel-hover); }
}
.novel-moyu-dock-tab.is-on { background: var(--novel-tab-active); }
.novel-moyu-dock-tab-main {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 5px;
  min-width: 0;
  height: 100%;
  padding: 0 4px 0 10px;
  border: 0;
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  font-weight: 400;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-main { color: var(--novel-text); }
.novel-moyu-dock-tab-title {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-dock-tab-main svg { width: 16px; height: 16px; flex: none; }
.novel-moyu-dock-tab-icon { flex: none; width: 16px; height: 16px; display: inline-flex; }
.novel-moyu-dock-tab-icon.is-folder { color: var(--novel-file-folder); }
.novel-moyu-dock-tab-icon.is-md { color: var(--novel-accent); }
.novel-moyu-dock-tab-icon.is-ts { color: var(--novel-file-ts); }
.novel-moyu-dock-tab-icon.is-json { color: var(--novel-file-folder); }
.novel-moyu-dock-tab-icon.is-git { color: var(--novel-warn); }
.novel-moyu-dock-tab-icon svg { width: 16px; height: 16px; }
.novel-moyu-dock-tab-close {
  position: static;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-right: 4px;
  padding: 0;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-3);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
}
.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-close,
.novel-moyu-dock-tab:focus-within .novel-moyu-dock-tab-close {
  opacity: 1;
  pointer-events: auto;
}
@media (hover: hover) {
  .novel-moyu-dock-tab:hover .novel-moyu-dock-tab-close { opacity: 1; pointer-events: auto; }
  .novel-moyu-dock-tab-close:hover { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-dock-tab-close svg { width: 14px; height: 14px; }
.novel-moyu-dock-strip-fill { flex: 1 1 0; min-width: 0; }
.novel-moyu-dock-strip-chrome { display: flex; flex: none; gap: 4px; align-items: center; height: 28px; margin-left: 0; }
.novel-moyu-dock-addtab {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-dock-addtab:hover { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-dock-addtab[aria-expanded='true'] { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-dock-addtab svg { width: 14px; height: 14px; stroke-width: 1.3; }
.novel-moyu-files-header {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: ${MOYU_DOCK_STRIP_HEIGHT}px;
  padding: 0 6px 0 16px;
  border-bottom: 0.5px solid var(--novel-border-mid);
  color: var(--novel-text-2);
  font-size: var(--dsh-content-font-size-secondary, 13px);
}
/* PathLabel：12px UI 字体，仅溢出时左缘 28px 渐隐。 */
.novel-moyu-path {
  display: flex;
  flex: 1 1 auto;
  justify-content: flex-end;
  min-width: 0;
  margin-right: 12px;
  overflow: hidden;
  font-size: var(--novel-fs-sm);
  white-space: nowrap;
}
.novel-moyu-path[data-path-clipped] { mask-image: linear-gradient(to right, transparent 0, black 28px); }
.novel-moyu-path-text { flex: none; margin-right: auto; }
.novel-moyu-path-dir { color: var(--novel-text-3); }
.novel-moyu-path-name { color: var(--novel-text); }
.novel-moyu-files-actions { display: flex; flex: none; align-items: center; gap: 4px; }
.novel-moyu-files-search {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  height: 42px;
  padding: 8px 8px 4px;
}
.novel-moyu-files-search-field {
  display: flex;
  flex: 1 1 auto;
  gap: 2px;
  align-items: center;
  box-sizing: border-box;
  min-width: 0;
  height: 100%;
  padding: 0 2px;
  border: 0.5px solid var(--novel-border-strong);
  border-radius: var(--novel-r-md);
  background: var(--novel-layer-1);
}
.novel-moyu-files-search-field:focus-within { border-color: var(--novel-business); }
.novel-moyu-search-tool { width: 24px; height: 24px; padding: 4px; }
.novel-moyu-search-tool svg { width: 14px; height: 14px; }
.novel-moyu-files-search input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0 4px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--novel-text);
  font: inherit;
}
.novel-moyu-files-search input::placeholder { color: var(--novel-dimmed); }
.novel-moyu-files-search input::-webkit-search-cancel-button { display: none; }
.novel-moyu-search-status {
  display: flex;
  flex: none;
  gap: 6px;
  align-items: center;
  min-height: 18px;
  margin: 0;
  padding: 2px 18px 0;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-sm);
}
.novel-moyu-search-status:empty { min-height: 0; padding: 0; }
/* 已打开分区：宿主 explorer 的 Open Editors 形态（区块头 + 26px 行，× 悬停才显） */
.novel-moyu-open-editors {
  flex: none;
  padding: 2px 0 4px;
  border-bottom: 0.5px solid var(--novel-border-faint);
}
.novel-moyu-open-editors-head {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-1);
  width: 100%;
  height: 26px;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: var(--novel-text-3);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  letter-spacing: .05em;
  text-align: left;
  cursor: pointer;
}
.novel-moyu-open-editors-head:hover { color: var(--novel-text-2); }
.novel-moyu-open-editors-chevron { display: inline-flex; width: 12px; height: 12px; transition: transform 100ms ease; }
.novel-moyu-open-editors-chevron svg { width: 12px; height: 12px; }
.novel-moyu-open-editors[data-open='false'] .novel-moyu-open-editors-chevron { transform: rotate(-90deg); }
.novel-moyu-open-editors[data-open='false'] .novel-moyu-open-row { display: none; }
.novel-moyu-open-row {
  display: flex;
  align-items: center;
  height: 26px;
  margin: 0 4px;
  border-radius: var(--novel-r-md);
  color: var(--novel-text-2);
}
.novel-moyu-open-row:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-open-row.is-on { background: var(--novel-active); color: var(--novel-text); }
.novel-moyu-open-row-main {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: var(--novel-sp-2);
  min-width: 0;
  height: 100%;
  padding: 0 4px 0 14px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  font-size: var(--novel-fs-md);
  text-align: left;
  cursor: pointer;
}
.novel-moyu-open-row-icon { display: inline-flex; flex: none; width: 16px; height: 16px; }
.novel-moyu-open-row-icon svg { width: 16px; height: 16px; }
.novel-moyu-open-row-icon.is-md { color: var(--novel-accent); }
.novel-moyu-open-row-icon.is-ts { color: var(--novel-file-ts); }
.novel-moyu-open-row-icon.is-json { color: var(--novel-file-folder); }
.novel-moyu-open-row-icon.is-git { color: var(--novel-warn); }
.novel-moyu-open-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-open-row-close {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-right: 4px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-3);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
}
.novel-moyu-open-row:hover .novel-moyu-open-row-close,
.novel-moyu-open-row:focus-within .novel-moyu-open-row-close { opacity: 1; pointer-events: auto; }
.novel-moyu-open-row-close:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-open-row-close svg { width: 14px; height: 14px; }
.novel-moyu-search-status-line { display: block; min-width: 0; }
.novel-moyu-stage.is-dock-fullscreen .novel-moyu-dock {
  position: absolute;
  inset: 0;
  z-index: calc(var(--novel-z-modal) - 2);
  width: auto;
  border-left: 0;
}
.novel-moyu-stage.is-dock-fullscreen .novel-moyu-dock-sep { display: none; }
.novel-moyu-files-tree {
  flex: 1 1 auto;
  min-height: 0;
  margin-right: 2px;
  padding: 8px 0 8px 8px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.5;
}
.novel-moyu-files-tree::-webkit-scrollbar-track { margin: 2px; }
.novel-moyu-tree-level { margin: 0; padding: 0; list-style: none; }
.novel-moyu-tree-level .novel-moyu-tree-level { position: relative; padding-left: calc(16px + 6px); }
.novel-moyu-tree-level .novel-moyu-tree-level::before {
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 9px;
  width: 1px;
  background: var(--novel-border-faint);
  content: '';
  pointer-events: none;
}
.novel-moyu-tree-item { margin: 0; padding: 0; }
.novel-moyu-tree-row {
  display: flex;
  align-items: center;
  min-width: 0;
  width: 100%;
  border-radius: var(--novel-r-md);
}
@media (hover: hover) {
  .novel-moyu-tree-row:hover { background: var(--novel-hover); }
  .novel-moyu-tree-row.is-current:hover { background: var(--novel-active); }
}
.novel-moyu-tree-row.is-current { background: var(--novel-active); }
.novel-moyu-tree-action {
  display: flex;
  flex: 1;
  align-items: center;
  gap: var(--novel-sp-2);
  min-width: 0;
  padding: 5px 10px;
  border: 0;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  text-align: left;
}
.novel-moyu-tree-folder, .novel-moyu-tree-file { flex: none; width: 16px; height: 16px; display: inline-flex; }
.novel-moyu-tree-folder svg, .novel-moyu-tree-file svg { width: 16px; height: 16px; }
.novel-moyu-tree-folder { color: var(--novel-text-3); }
.novel-moyu-tree-file.md { color: var(--novel-accent); }
.novel-moyu-tree-file.ts { color: var(--novel-file-ts); }
.novel-moyu-tree-file.json { color: var(--novel-file-folder); }
.novel-moyu-tree-file.git { color: var(--novel-warn); }
.novel-moyu-tree-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-tree-name mark { color: var(--novel-business); background: transparent; }
.novel-moyu-tree-dot {
  flex: none;
  width: 4px;
  height: 4px;
  margin-right: 10px;
  border-radius: 50%;
  corner-shape: round;
  background: color-mix(in srgb, var(--novel-text-2) 45%, transparent);
}

/* ═══ 菜单面（宿主菜单面口径）══ */
.novel-moyu-menu-wrap { position: relative; display: inline-flex; }
.novel-moyu-menu-surface {
  position: fixed;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: min(144px, calc(100vw - 24px));
  max-width: min(${MOYU_MENU_MAX_WIDTH}px, calc(100vw - ${MOYU_MENU_VIEWPORT_GUTTER}px));
  /* 长目录（模型 / 预设）在菜单面内滚动，菜单不出窗口。 */
  max-height: min(60vh, 480px);
  overflow-y: auto;
  padding: 4px;
  border: 0;
  background: var(--novel-menu-fill);
  backdrop-filter: var(--novel-menu-blur);
  --novel-elevation-stroke-color: var(--novel-border-faint);
  box-shadow: var(--novel-elevation-prominent);
  --novel-scrollbar: var(--novel-scrollbar-elevated);
  --novel-scrollbar-hover: var(--novel-scrollbar-elevated-hover);
}
.novel-moyu-menu-surface.is-dialog {
  padding: 0;
  border-radius: var(--novel-r-lg);
}
.novel-moyu-menu-surface.is-dialog:focus { outline: none; }
.novel-moyu-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-height: 34px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text);
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-menu-item:hover { background: var(--novel-hover); }
}
.novel-moyu-menu-item:focus-visible { outline: none; background: var(--novel-hover); }
.novel-moyu-menu-item-left { display: inline-flex; align-items: center; gap: var(--novel-sp-2); min-width: 0; }
.novel-moyu-menu-item-left svg { flex: none; width: 14px; height: 14px; color: var(--novel-text-2); }
.novel-moyu-menu-section { display: flex; flex-direction: column; }
.novel-moyu-menu-item-desc { color: var(--novel-text-3); font-size: var(--novel-fs-xs); line-height: 16px; }
.novel-moyu-menu-item.is-active { background: var(--novel-hover); }
/* ＋ 触发菜单与宿主命令 popup（贴输入卡全宽向上浮出，不抢焦点）。 */
.novel-moyu-cmd-surface,
.novel-moyu-popup-surface {
  position: absolute;
  right: 0;
  bottom: calc(100% + 4px);
  left: 0;
  z-index: 1120;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 6px;
  border: 0;
  border-radius: var(--novel-r-lg);
  background: var(--novel-menu-fill);
  backdrop-filter: var(--novel-menu-blur);
  --novel-elevation-stroke-color: var(--novel-border-faint);
  box-shadow: var(--novel-elevation-prominent);
  --novel-scrollbar: var(--novel-scrollbar-elevated);
  --novel-scrollbar-hover: var(--novel-scrollbar-elevated-hover);
}
.novel-moyu-cmd-surface { max-height: min(400px, 55vh); }
.novel-moyu-popup-surface { max-height: min(320px, 50vh); outline: none; }
.novel-moyu-cmd-section-title {
  padding: 6px 10px 4px;
  color: var(--novel-text-3);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  user-select: none;
}
.novel-moyu-cmd-row-wrap {
  display: flex;
  align-items: center;
  border-radius: var(--novel-r-md);
}
.novel-moyu-cmd-row-wrap.is-active { background: var(--novel-hover); }
.novel-moyu-cmd-row-wrap > .novel-moyu-cmd-row { flex: 1 1 auto; min-width: 0; }
.novel-moyu-cmd-row { gap: 8px; }
.novel-moyu-cmd-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  color: var(--novel-text-2);
}
.novel-moyu-cmd-icon svg { width: 16px; height: 16px; }
.novel-moyu-cmd-title { color: var(--novel-text); font-weight: 500; }
.novel-moyu-cmd-alias { color: var(--novel-text-3); font-size: 12px; font-weight: 400; }
.novel-moyu-cmd-desc {
  flex: 0 1 auto;
  max-width: 48%;
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--novel-text-3);
  font-size: 12px;
  line-height: 16px;
}
.novel-moyu-cmd-drill {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-3);
  font-size: 11px;
  cursor: pointer;
}
.novel-moyu-cmd-drill:hover { background: var(--novel-active); color: var(--novel-text); }
.novel-moyu-cmd-drill svg { width: 12px; height: 12px; }
.novel-moyu-cmd-tab-hint {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--novel-hover);
  font-family: var(--novel-font-mono);
  font-size: 10px;
}
.novel-moyu-cmd-crumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 4px 10px 6px;
  border-bottom: 0.5px solid var(--novel-border-faint);
  margin-bottom: 4px;
  font-size: 12px;
}
.novel-moyu-cmd-crumb {
  padding: 1px 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--novel-text-3);
  font: inherit;
  cursor: pointer;
}
button.novel-moyu-cmd-crumb:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-cmd-crumb.is-current { color: var(--novel-text); font-weight: 500; cursor: default; }
.novel-moyu-cmd-crumb-sep { color: var(--novel-caption); }
.novel-moyu-cmd-status { padding: 8px 10px; color: var(--novel-text-3); font-size: 13px; line-height: 18px; }
.novel-moyu-popup-search-wrap { padding-bottom: 4px; }
.novel-moyu-popup-list { display: flex; flex-direction: column; overflow-y: auto; }
.novel-moyu-popup-option { gap: 8px; }
.novel-moyu-popup-option-main { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.novel-moyu-popup-option-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-popup-check { display: inline-flex; flex: none; margin-left: auto; color: var(--novel-text); }
.novel-moyu-popup-check svg { width: 14px; height: 14px; }
.novel-moyu-popup-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  color: var(--novel-err);
  font-size: 13px;
}
.novel-moyu-popup-retry {
  flex: none;
  height: 24px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: var(--novel-hover);
  color: var(--novel-text);
  font-size: 12px;
  cursor: pointer;
}
.novel-moyu-popup-retry:hover { background: var(--novel-hover-solid); }

.novel-moyu-menu-search {
  width: 100%;
  box-sizing: border-box;
  min-height: 32px;
  padding: 4px 8px;
  border: 1px solid var(--novel-border-faint);
  border-radius: var(--novel-r-md);
  outline: none;
  background: var(--novel-input-fill);
  color: var(--novel-text);
  font: inherit;
}
.novel-moyu-menu-search:focus { border-color: var(--novel-business); }
.novel-moyu-menu-confirm { display: flex; flex-direction: column; gap: 10px; padding: 12px; color: var(--novel-text); font-size: 13px; }
.novel-moyu-menu-confirm p { margin: 0; color: var(--novel-text-2); line-height: 18px; }
.novel-moyu-confirm-ack { display: flex; align-items: center; gap: 8px; margin-top: 10px; color: var(--novel-text-2); font-size: 13px; cursor: pointer; }
.novel-moyu-menu-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
.novel-moyu-menu-confirm-actions .novel-btn { border: 0; border-radius: var(--novel-r-md); padding: 6px 12px; background: var(--novel-hover); color: var(--novel-text); font: inherit; cursor: pointer; }
.novel-moyu-menu-confirm-actions .novel-btn.primary { background: var(--novel-info-fill); color: var(--novel-on-solid); }
.novel-moyu-menu-confirm-actions button:disabled { opacity: .5; cursor: default; }
/* 菜单项文字：长文件名（章节 .ts / README）按宿主 itemLabel 的口径省略，不撑破菜单面。 */
.novel-moyu-menu-item-left > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 两行菜单项（发射台的预设 / 访问模式）：名称一行、说明换行折行，长说明不被省略号吞掉。 */
.novel-moyu-menu-item-stack { flex-direction: column; align-items: flex-start; gap: 2px; }
.novel-moyu-menu-item-left.novel-moyu-menu-item-stack > .novel-moyu-menu-item-desc {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  color: var(--novel-text-3);
  font-size: var(--novel-fs-xs);
  line-height: 16px;
}
.novel-moyu-menu-item-title .novel-moyu-menu-badge { margin-left: 6px; }
/* 选中项那枚对号（菜单项右端的直接子元素）：宿主菜单 check 的口径是 14×14、不参与压缩、
   label-primary 色。SVG 自己有视框没有固有宽高，不在这里给尺寸就退回替换元素的默认盒子
   （≈300px），一行会被一枚巨大的对号撑开。 */
.novel-moyu-menu-item > svg { flex: none; width: 14px; height: 14px; color: var(--novel-text); }
.novel-moyu-menu-badge { color: var(--novel-text-3); font-family: var(--novel-font-mono); font-size: var(--novel-fs-xs); }
/* 危险访问模式的确认说明（复用全局 Dialog 的模态壳）。 */
.novel-moyu-confirm-note {
  margin: 0;
  color: var(--novel-text-2);
  font-size: 13px;
  line-height: 20px;
}
.novel-moyu-menu-sep { height: 0.5px; margin: 3px 8px; background: var(--novel-border); }
.novel-moyu-menu-shortcut { display: none; }
.novel-moyu-menu-group {
  padding: 4px 8px 2px;
  color: var(--novel-text-3);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
}

/* ═══ 快速打开面板（宿主 menu 材质 + 30px 结果行）══════════════════════════ */
.novel-moyu-quick {
  position: fixed;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  max-height: min(440px, calc(100vh - 96px));
  padding: var(--novel-sp-1);
  border: 0;
  background: var(--novel-menu-fill);
  backdrop-filter: var(--novel-menu-blur);
  --novel-elevation-stroke-color: var(--novel-border-faint);
  box-shadow: var(--novel-elevation-prominent);
  --novel-scrollbar: var(--novel-scrollbar-elevated);
  --novel-scrollbar-hover: var(--novel-scrollbar-elevated-hover);
}
.novel-moyu-quick-head {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-2);
  padding: var(--novel-sp-1) var(--novel-sp-2) var(--novel-sp-3);
  border-bottom: 0.5px solid var(--novel-border);
}
.novel-moyu-quick-icon { display: inline-flex; flex: none; width: 14px; height: 14px; color: var(--novel-text-3); }
.novel-moyu-quick-icon svg { width: 14px; height: 14px; }
.novel-moyu-quick-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--novel-text);
  font: inherit;
  font-size: var(--novel-fs-md);
}
.novel-moyu-quick-input::placeholder { color: var(--novel-dimmed); }
.novel-moyu-quick-list {
  flex: 1 1 auto;
  min-height: 0;
  max-height: 320px;
  padding: var(--novel-sp-1) 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.novel-moyu-quick-row {
  display: flex;
  align-items: center;
  gap: var(--novel-sp-2);
  width: 100%;
  height: 30px;
  padding: 0 var(--novel-sp-3);
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-md);
  text-align: left;
  cursor: pointer;
}
.novel-moyu-quick-row.is-active { background: var(--novel-hover); color: var(--novel-text); }
.novel-moyu-quick-row-icon { display: inline-flex; flex: none; width: 16px; height: 16px; }
.novel-moyu-quick-row-icon svg { width: 16px; height: 16px; }
.novel-moyu-quick-row-icon.is-md { color: var(--novel-accent); }
.novel-moyu-quick-row-icon.is-ts { color: var(--novel-file-ts); }
.novel-moyu-quick-row-icon.is-json { color: var(--novel-file-folder); }
.novel-moyu-quick-row-icon.is-git { color: var(--novel-warn); }
.novel-moyu-quick-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-quick-row-name mark { color: var(--novel-business); background: transparent; }
.novel-moyu-quick-row-path {
  margin-left: auto;
  overflow: hidden;
  color: var(--novel-dimmed);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-quick-empty { padding: var(--novel-sp-4) var(--novel-sp-3); color: var(--novel-text-3); font-size: var(--novel-fs-md); }
.novel-moyu-quick-foot {
  display: flex;
  justify-content: space-between;
  gap: var(--novel-sp-4);
  padding: var(--novel-sp-2) var(--novel-sp-3) var(--novel-sp-1);
  border-top: 0.5px solid var(--novel-border-faint);
  color: var(--novel-dimmed);
  font-size: var(--novel-fs-xs);
}

/* ═══ 文档预览 tab（PreviewFrame + CodeBlock / MarkdownBody） ═══ */
.novel-moyu-preview { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; }
.novel-moyu-preview-head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  box-sizing: border-box;
  height: ${MOYU_DOCK_STRIP_HEIGHT}px;
  padding: 0 6px 0 16px;
  border-bottom: 0.5px solid var(--novel-border-mid);
}
.novel-moyu-viewer-tool {
  width: auto;
  max-width: 160px;
  padding: 0 6px;
  font-size: var(--novel-fs-sm);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.novel-moyu-nav-toggle svg { width: 16px; height: 16px; }
.novel-moyu-preview-body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 10px 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.novel-moyu-preview-body.is-code {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.novel-moyu-preview-empty {
  margin: 0;
  padding: 18px 22px;
  color: var(--novel-text-3);
  font-size: 12.5px;
  line-height: 1.7;
}
.novel-moyu-code-toolbar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px 8px 22px;
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-xs);
  line-height: 18px;
}
.novel-moyu-code-lang { color: var(--novel-text-3); font-family: var(--novel-font-mono); }
.novel-moyu-code-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  cursor: pointer;
}
@media (hover: hover) {
  .novel-moyu-code-action:hover { background: var(--novel-hover); }
}
.novel-moyu-code-action svg { width: 14px; height: 14px; }
.novel-moyu-code-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.novel-moyu-code-pre {
  box-sizing: border-box;
  min-width: 100%;
  margin: 0;
  padding: 16px;
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
  line-height: 18px;
  color: var(--novel-text);
  background: transparent;
  user-select: text;
}
.novel-moyu-code-pre code { display: block; counter-reset: source-line; }
.novel-moyu-code-pre .line {
  position: relative;
  display: block;
  min-height: 18px;
  padding-inline-start: calc(var(--novel-line-num-w, 2ch) + 12px);
  counter-increment: source-line;
  white-space: pre;
}
.novel-moyu-code-pre[data-wrap='true'] .line {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.novel-moyu-code-pre .line::before {
  position: absolute;
  inset-inline-start: 0;
  width: var(--novel-line-num-w, 2ch);
  color: var(--novel-text-3);
  text-align: end;
  content: counter(source-line);
  user-select: none;
}
.novel-moyu-preview-text {
  margin: 0;
  color: var(--novel-text);
  font-family: var(--novel-font-text);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
.novel-moyu-md {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--novel-text);
  font-family: var(--novel-font-text);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}
.novel-moyu-md-h1 { margin: 32px 0 16px; font-size: calc(21px + var(--dsh-content-font-delta, 0px)); line-height: calc(30px + var(--dsh-content-font-delta, 0px)); font-weight: 700; }
.novel-moyu-md-h2 { margin: 32px 0 16px; font-size: calc(19px + var(--dsh-content-font-delta, 0px)); line-height: calc(28px + var(--dsh-content-font-delta, 0px)); font-weight: 700; }
.novel-moyu-md-h3 { margin: 32px 0 16px; font-size: calc(18px + var(--dsh-content-font-delta, 0px)); line-height: calc(26px + var(--dsh-content-font-delta, 0px)); font-weight: 700; }
.novel-moyu-md-h4 { margin: 16px 0; font-size: inherit; line-height: calc(24px + var(--dsh-content-font-delta, 0px)); font-weight: 600; }
.novel-moyu-md-p { margin: 16px 0; }
.novel-moyu-md > :first-child { margin-top: 0; }
.novel-moyu-md > :last-child { margin-bottom: 0; }
.novel-moyu-md strong { font-weight: 600; }
.novel-moyu-md code {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  padding: 0 5px;
  border: 0.5px solid var(--novel-border-faint);
  border-radius: var(--novel-r-sm);
  background: var(--novel-inline-code);
  font-family: var(--novel-font-mono);
  font-size: .875em;
}
.novel-moyu-md-list { margin: 16px 0; padding-left: 18px; }
.novel-moyu-md-list li:not(:first-child) { margin-top: 6px; }
.novel-moyu-md-list li::marker { line-height: 24px; color: var(--novel-text-2); }
.novel-moyu-md-hr { display: block; height: 0.5px; margin: 32px 0; border: none; background: var(--novel-border); }
.novel-moyu-md-quote { margin: 16px 0 0; padding-left: 14px; border-left: 2px solid var(--novel-caption); }
.novel-moyu-md-pre {
  margin: 16px 0;
  padding: 16px;
  overflow: auto;
  border-radius: var(--novel-r-md);
  background: var(--novel-code-bg);
  font-family: var(--novel-font-mono);
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  word-break: break-all;
}

/* ═══ 浮层：舞台内的遮罩与面板层 ════════════════════════════════════════ */
.novel-moyu-overlay-layer { position: absolute; inset: 0; pointer-events: none; }
.novel-moyu-overlay-layer > * { pointer-events: auto; }
.novel-moyu-overlay-mask { position: absolute; inset: 0; z-index: var(--novel-z-mask); background: var(--novel-mask); }

/* ═══ 摸鱼模式下的宿主色浮层（设置 / 导出 / 导入说明） ══════════════════ */
.novel-prefs.novel-prefs-host {
  position: absolute;
  top: 64px;
  right: 20px;
  z-index: var(--novel-z-modal);
  display: flex;
  flex-direction: column;
  gap: var(--novel-sp-4);
  width: 316px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 96px);
  padding: 14px 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--novel-text);
  background: var(--novel-layer-2);
  border: 0.5px solid var(--novel-border-mid);
  border-radius: var(--novel-r-lg);
  box-shadow: var(--novel-shadow-pop);
  backdrop-filter: none;
  animation: none;
}
.novel-prefs.novel-prefs-host > .novel-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 0 8px;
  border-bottom: 0.5px solid var(--novel-border);
  font-size: var(--novel-fs-md);
  font-weight: 600;
}
.novel-prefs-host .novel-panel-head-title { display: flex; align-items: baseline; gap: var(--novel-sp-2); font-size: var(--novel-fs-md); font-weight: 600; }
.novel-prefs-host .novel-panel-head-sub { color: var(--novel-text-3); font-size: var(--novel-fs-sm); font-weight: 400; }
.novel-prefs-host .novel-panel-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text-2);
}
.novel-prefs-host .novel-panel-close:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-prefs-host .novel-panel-close svg { width: 14px; height: 14px; }
.novel-prefs-host .novel-prefs-body { display: flex; flex-direction: column; gap: var(--novel-sp-4); padding: 0; }
.novel-prefs-host .novel-setting-section { display: flex; flex-direction: column; gap: 7px; padding: 0; border-top: 0; }
.novel-prefs-host .novel-setting-title { margin: 0; color: var(--novel-text-3); font-size: 11.5px; font-weight: 500; line-height: 1.4; }
.novel-prefs-host .novel-setting-sublabel { margin: 0; color: var(--novel-text-3); font-size: 11.5px; }
.novel-prefs-host .novel-rdr-seg {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 2px;
  padding: 3px;
  border: 0.5px solid var(--novel-border);
  border-radius: var(--novel-r-md);
  background: var(--novel-layer-1);
}
.novel-prefs-host .novel-rdr-seg-thumb, .novel-prefs-host .novel-rdr-seg-thumb::after { display: none; }
.novel-prefs-host .novel-rdr-seg button {
  padding: 5px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
  line-height: 1.5;
  white-space: nowrap;
}
.novel-prefs-host .novel-rdr-seg button:hover:not(.on) { color: var(--novel-text); }
.novel-prefs-host .novel-rdr-seg button.on {
  background: var(--novel-active);
  color: var(--novel-business);
  font-weight: 600;
}
.novel-prefs-host .novel-rdr-pills { display: flex; gap: var(--novel-sp-2); flex-wrap: wrap; }
.novel-prefs-host .novel-rdr-pill {
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--novel-border);
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text-2);
  font-size: var(--novel-fs-sm);
}
.novel-prefs-host .novel-rdr-pill.on { border-color: var(--novel-business); color: var(--novel-business); background: var(--novel-active); }
.novel-prefs-host .novel-note-sm { color: var(--novel-text-3); font-size: 11.5px; line-height: 1.5; }
.novel-prefs-host .novel-export-body { display: flex; flex-direction: column; gap: var(--novel-sp-4); padding: 0; }
.novel-prefs-host .novel-range-pair { gap: var(--novel-sp-3); }
.novel-prefs-host .novel-export-field > span { color: var(--novel-text-2); font-size: var(--novel-fs-sm); }
.novel-prefs-host .novel-export-field input {
  height: 28px;
  padding: 0 8px;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: 6px;
  background: var(--novel-layer-1);
  color: var(--novel-text);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
}
.novel-prefs-host .novel-export-actions { display: flex; justify-content: flex-end; gap: var(--novel-sp-2); }
.novel-prefs-host .novel-btn {
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--novel-r-md);
  background: transparent;
  color: var(--novel-text-2);
  font-size: 12.5px;
  font-weight: 500;
}
.novel-prefs-host .novel-btn:hover { background: var(--novel-hover); }
.novel-prefs-host .novel-btn.primary { background: var(--novel-info-fill); color: var(--novel-on-solid); }
.novel-prefs-host .novel-btn.primary:hover { background: var(--novel-info-hover); }
.novel-prefs-host .novel-export-meta { color: var(--novel-text-3); font-size: var(--novel-fs-sm); }
.novel-prefs-host .novel-export-bar { background: var(--novel-code-bg); }
.novel-prefs-host .novel-export-bar i { background: var(--novel-business); }
.novel-prefs-host.novel-notes-slot {
  position: absolute;
  top: 50%;
  left: 50%;
  right: auto;
  width: auto;
  height: auto;
  transform: translate(-50%, -50%);
  z-index: var(--novel-z-modal);
  padding: 0;
  background: transparent;
  border: 0;
  box-shadow: none;
  backdrop-filter: none;
  animation: none;
}
.novel-prefs-host .novel-notes {
  width: min(520px, calc(100vw - 32px));
  max-height: calc(100vh - 96px);
  overflow: auto;
  border: 0.5px solid var(--novel-border-mid);
  border-radius: var(--novel-r-lg);
  background: var(--novel-layer-2);
  box-shadow: var(--novel-shadow-pop);
}
.novel-prefs-host .novel-notes-head { padding: 12px 16px; border-bottom: 0.5px solid var(--novel-border); }
.novel-prefs-host .novel-notes-title { color: var(--novel-text); font-size: var(--novel-fs-md); font-weight: 600; }
.novel-prefs-host .novel-notes-body { padding: 12px 16px; }

/* ═══ 窄屏（舞台内容宽 < ${MOYU_NARROW_MAX_WIDTH}px）：坞整栏全屏覆盖；藏外边界拖手 ═══
   容器查询与视图的 isNarrowMoyuStageOf 用同一条范围判据（width < N，不是 max-width: N-0.02）：
   容器查询支持范围语法，别用 0.02px 兜底——那会留一条 (N−0.02, N) 的带子，CSS 判宽、JS 判窄。 */
@container (width < ${MOYU_NARROW_MAX_WIDTH}px) {
  .novel-moyu-tabs-row { padding-left: 0; }
  .novel-moyu-flow-wrap { padding: 16px 16px 16px; }
  .novel-moyu-composer-root { padding: 0 8px 4px; }
  .novel-moyu-dock {
    position: absolute;
    inset: 0;
    z-index: calc(var(--novel-z-modal) - 2);
    width: auto;
    border-left: 0;
  }
  .novel-moyu-dock-sep { display: none; }
  .novel-moyu-to-bottom-slot { padding-right: 16px; }
}

/* ═══ Tooltip 气泡（宿主 Tooltip 形态）══════════ */
.novel-moyu-tooltip {
  position: fixed;
  z-index: 100;
  display: inline-flex;
  align-items: safe center;
  gap: 8px;
  width: max-content;
  box-sizing: border-box;
  max-width: min(50vw, calc(100vw - 24px));
  padding: 3px 7px;
  border-radius: var(--novel-r-sm);
  background: var(--novel-tooltip-bg);
  color: var(--novel-tooltip-label);
  font-size: 13px;
  line-height: 20px;
  white-space: pre-line;
  overflow-wrap: break-word;
  pointer-events: none;
}
.novel-moyu-tooltip-label { color: inherit; }
.novel-moyu-tooltip-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 2px;
  border: 0;
  border-radius: 4px;
  background: var(--novel-tooltip-key-bg);
  color: inherit;
  font-size: 11px;
  line-height: 14px;
}

/* ═══ 输入面功能件：状态坞读数弹层、工具结果卡、notice/Toast ═════════════ */
/* 状态坞三枚读数弹层（章节目录 / 本章明细 / 阅读统计）：直接置于 MoyuMenu 内，无二次 fixed 嵌套 */
.novel-moyu-dock-panel {
  box-sizing: border-box;
  width: min(276px, calc(100vw - 24px));
  max-width: 100%;
  padding: 12px 14px 14px;
  color: var(--novel-text-2);
  font-size: 12px;
  line-height: 18px;
}
.novel-moyu-dock-panel.novel-moyu-dock-chapters {
  width: min(296px, calc(100vw - 24px));
}
.novel-moyu-dock-panel-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.novel-moyu-dock-panel-title { flex: none; color: var(--novel-text); font-size: var(--novel-fs-md); font-weight: 500; }
.novel-moyu-dock-panel-sub {
  min-width: 0;
  overflow: hidden;
  color: var(--novel-text-3);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.novel-moyu-dock-panel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--novel-border-faint);
  color: var(--novel-caption);
  font-size: var(--novel-fs-xs);
}
.novel-moyu-dock-foot-link {
  flex: none;
  padding: 2px 6px;
  border: none;
  border-radius: var(--novel-r-xs);
  background: transparent;
  color: var(--novel-text-2);
  font: inherit;
  cursor: pointer;
}
.novel-moyu-dock-foot-link:focus-visible { outline: 2px solid var(--novel-ring); outline-offset: -1px; }
@media (hover: hover) {
  .novel-moyu-dock-foot-link:hover { background: var(--novel-hover); color: var(--novel-text); }
}
.novel-moyu-dock-search {
  box-sizing: border-box;
  width: 100%;
  margin: 10px 0 6px;
  padding: 5px 8px;
  border: 0.5px solid var(--novel-border-faint);
  border-radius: var(--novel-r-sm);
  outline: none;
  background: var(--novel-hover);
  color: var(--novel-text);
  font: inherit;
  transition: border-color var(--novel-dur-fast) ease;
}
.novel-moyu-dock-search:focus-visible { border-color: var(--novel-business); }
.novel-moyu-dock-search::placeholder { color: var(--novel-caption); }
.novel-moyu-dock-search::-webkit-search-cancel-button { display: none; }
.novel-moyu-dock-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 232px;
  overflow: auto;
  overscroll-behavior: contain;
}
.novel-moyu-dock-empty { padding: 14px 6px; color: var(--novel-text-3); text-align: center; }
.novel-moyu-dock-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 4px 6px;
  border: none;
  border-radius: var(--novel-r-sm);
  background: transparent;
  color: var(--novel-text-2);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.novel-moyu-dock-item:focus-visible { outline: 2px solid var(--novel-ring); outline-offset: -2px; }
.novel-moyu-dock-item.is-active { background: var(--novel-hover); }
@media (hover: hover) {
  .novel-moyu-dock-item:hover { background: var(--novel-hover); }
}
.novel-moyu-dock-item.is-current { color: var(--novel-business); }
.novel-moyu-dock-item-no {
  flex: none;
  min-width: 3.4ch;
  color: var(--novel-caption);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.novel-moyu-dock-item.is-current .novel-moyu-dock-item-no { color: var(--novel-business); }
.novel-moyu-dock-item-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-moyu-dock-item-name mark { background: transparent; color: var(--novel-business); font-weight: 500; }
.novel-moyu-dock-rows { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }
.novel-moyu-dock-row { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
.novel-moyu-dock-row span { flex: none; color: var(--novel-text-3); }
.novel-moyu-dock-row b {
  color: var(--novel-text-2);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.novel-moyu-dock-bar {
  height: 4px;
  margin: 10px 0 2px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--novel-hover);
}
.novel-moyu-dock-bar i { display: block; height: 100%; border-radius: inherit; background: var(--novel-business); }
.novel-moyu-dock-note {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--novel-border-faint);
  color: var(--novel-caption);
  font-size: var(--novel-fs-xs);
  line-height: 16px;
}
/* 工具结果卡（宿主 ToolRow .ioCard：IN / OUT 两行网格、16px 圆角、l1 发丝、code-block 底） */
.novel-moyu-result-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 4px 0 4px 4px;
  padding: 12px 16px;
  border: 0.5px solid var(--novel-border-faint);
  border-radius: var(--novel-r-lg);
  background: var(--novel-code-bg);
  color: var(--novel-text-2);
  font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-sm);
  line-height: 18px;
}
.novel-moyu-io-row {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 12px;
  align-items: baseline;
}
.novel-moyu-io-key { color: var(--novel-caption); font-size: var(--novel-fs-xs); font-weight: 500; }
.novel-moyu-io-val {
  min-width: 0;
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 6;
}
.novel-moyu-notice-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  max-width: calc(var(--novel-moyu-column-w) + ${MOYU_COMPOSER_OVERHANG}px);
  margin: 0 0 6px;
  padding: 4px 8px;
  border-radius: var(--novel-r-md);
  background: var(--novel-hover);
  color: var(--novel-text-2);
  font-size: 12px;
  line-height: 18px;
}
.novel-moyu-toast {
  position: fixed;
  top: 40px;
  left: 50%;
  z-index: 1100;
  display: flex;
  align-items: center;
  gap: 10px;
  width: max-content;
  max-width: min(640px, calc(100vw - 48px));
  padding: 12px 16px;
  border-radius: var(--novel-r-lg);
  background: var(--novel-toast-bg);
  color: var(--novel-text);
  font-size: 14px;
  line-height: 22px;
  box-shadow: var(--novel-shadow-pop);
  transform: translateX(-50%);
}

@media (prefers-reduced-motion: reduce) {
  .novel-moyu-shimmer[data-active="true"],
  .novel-moyu-running-text.is-shimmer { animation: none; }
  .novel-moyu-process-chevron,
  .novel-moyu-select-chevron { transition: none; }
}
`
