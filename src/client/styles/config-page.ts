/** 设置页「运行参数」块（`NOVEL_CSS` 的第 10 块）：极简两层平铺工作台，左导航独立滚动、右内容限宽阅读、底边常驻保存条。
 *  版式理由住 `config-page.tsx` 的 `NovelConfigPageView` 与分区表 `config-groups.ts`：
 *  外框、左栏、右区与保存条共用宿主底色 --novel-bg，只用发丝线分隔，仅输入控件轻抬一层到 --novel-layer-2。 */
export const CONFIG_PAGE_CSS = `
/* ── 设置页「运行参数」（config-page）─────────────────────────────────────
   两层平铺口径：
     · 进驻小说主面板时（[data-novel-view="settings"]）撑满视口高度，左导航与右内容各自独立
       滚动，保存条稳稳锚在底边——外框、左栏、右区与保存条统一落回宿主底色（transparent /
       --novel-bg），只以发丝线切分，消除深色模式下右侧面板像「凸起一块」的厚重层板感。
     · 字段行两条轴：左「标签 + 常显说明」，右「控件区（一条框 + 一行预设分段）」。
       右侧正文列限宽 860px，超宽屏下标签与输入框之间不拉出大空沟。
     · 仅输入控件 / 筛选框轻抬一层到 --novel-layer-2 + 细描边，强调色走 --novel-business*。 */
[data-novel-view="settings"] {
  height: 100%; min-height: 0;
  padding: var(--novel-sp-4) var(--novel-sp-5) 0;
}
[data-novel-view="settings"] > .novel-cfg {
  flex: 1 1 auto; min-height: 0;
}
[data-novel-view="settings"] > .novel-cfg > .novel-cfg-card {
  flex: 1 1 auto; min-height: 0;
  grid-template-rows: minmax(0, 1fr) auto;
}
[data-novel-view="settings"] > .novel-cfg > .novel-cfg-card > .novel-cfg-nav {
  overflow-y: auto; overscroll-behavior: contain;
}
[data-novel-view="settings"] > .novel-cfg > .novel-cfg-card > .novel-cfg-main {
  overflow-y: auto; overscroll-behavior: contain;
}
.novel-cfg { container-type: inline-size; display: flex; flex-direction: column; gap: 0; }
.novel-cfg-head {
  flex: none; display: flex; align-items: center; justify-content: space-between; gap: var(--novel-sp-4);
  padding-bottom: var(--novel-sp-4); border-bottom: 1px solid var(--novel-border-faint);
}
.novel-cfg-title { flex: 1 1 auto; min-width: 0; }
.novel-cfg-title h3 {
  margin: 0; font-size: var(--novel-fs-xl); font-weight: 600;
  letter-spacing: -0.01em; line-height: 1.3; color: var(--novel-text);
}
.novel-cfg-title p { margin: var(--novel-sp-1) 0 0; font-size: var(--novel-fs-sm); color: var(--novel-text-3); }
.novel-cfg-tools {
  display: flex; align-items: center; gap: var(--novel-sp-2); flex: 0 1 auto; min-width: 0;
}
.novel-cfg-filter {
  position: relative; flex: 0 1 300px; min-width: 200px;
  display: flex; align-items: center; gap: var(--novel-sp-2); height: 34px;
  padding: 0 var(--novel-sp-2) 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border-mid); border-radius: var(--novel-r-sm);
  background: var(--novel-layer-2); color: var(--novel-text-3);
  transition: border-color var(--novel-dur) var(--novel-ease), box-shadow var(--novel-dur) var(--novel-ease);
}
.novel-cfg-filter:focus-within {
  border-color: var(--novel-business);
  box-shadow: 0 0 0 3px var(--novel-business-ring);
}
.novel-cfg-search {
  width: 14px; height: 14px; flex: none;
  fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
}
.novel-cfg-searchinput {
  flex: 1 1 auto; min-width: 0; padding: 0; border: none; outline: none; background: none;
  font: inherit; font-size: var(--novel-fs-sm); color: var(--novel-text);
}
.novel-cfg-searchinput::placeholder { color: var(--novel-text-3); }
.novel-cfg-clear {
  flex: none; width: 20px; height: 20px; padding: 0; border: none; border-radius: 50%;
  background: none; color: var(--novel-text-3); font: inherit; font-size: var(--novel-fs-sm); cursor: pointer;
}
.novel-cfg-clear:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-cfg-kbd {
  flex: none; padding: 1px 6px; border: 1px solid var(--novel-border); border-radius: var(--novel-r-xs);
  background: none; font-family: var(--novel-font-mono);
  font-size: var(--novel-fs-xs); line-height: 16px; color: var(--novel-text-3);
}
.novel-cfg-hits {
  flex: none; padding: 2px 8px; border-radius: 999px;
  background: var(--novel-business-soft); color: var(--novel-business);
  font-size: var(--novel-fs-xs); font-weight: 500; white-space: nowrap;
}
.novel-cfg-only {
  flex: none; height: 34px; padding: 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border-mid); border-radius: var(--novel-r-sm);
  background: var(--novel-layer-2); color: var(--novel-text-2);
  font: inherit; font-size: var(--novel-fs-xs); font-weight: 500; cursor: pointer; white-space: nowrap;
  transition: background var(--novel-dur) var(--novel-ease), border-color var(--novel-dur) var(--novel-ease),
    color var(--novel-dur) var(--novel-ease);
}
.novel-cfg-only:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-cfg-only.on {
  color: var(--novel-business); border-color: var(--novel-business-line); background: var(--novel-business-soft);
}
.novel-cfg-grow { flex: 1 1 auto; }
/* 卡片 = 左导航 | 右内容，保存条横跨两列贴底；直接平铺在宿主底色上，去掉外框与投影。 */
.novel-cfg-card {
  display: grid; grid-template-columns: 236px minmax(0, 1fr);
  grid-template-areas: 'nav main' 'bar bar';
  background: transparent;
}
.novel-cfg-nav {
  grid-area: nav; display: flex; flex-direction: column; gap: var(--novel-sp-1);
  padding: var(--novel-sp-4) var(--novel-sp-4) var(--novel-sp-4) 0;
  background: transparent; border-right: 1px solid var(--novel-border-faint); border-radius: 0;
}
.novel-cfg-navitem {
  position: relative; display: flex; align-items: center; gap: var(--novel-sp-2); width: 100%;
  padding: var(--novel-sp-2) var(--novel-sp-3); border: none; border-radius: var(--novel-r-sm);
  background: none; color: var(--novel-text-2); font: inherit; font-size: var(--novel-fs-md);
  text-align: left; cursor: pointer;
  transition: background var(--novel-dur) var(--novel-ease), color var(--novel-dur) var(--novel-ease);
}
.novel-cfg-navitem:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-cfg-navitem.on {
  background: var(--novel-business-soft); color: var(--novel-business); font-weight: 600;
}
/* 含子页的分组上方留出细分割线，视觉上把基础参数与听书能力组切开。 */
.novel-cfg-navitem.has-group-sep { margin-top: var(--novel-sp-3); }
.novel-cfg-navitem.has-group-sep::before {
  content: ''; position: absolute; left: var(--novel-sp-2); right: var(--novel-sp-2);
  top: calc(-1 * var(--novel-sp-2)); height: 1px; background: var(--novel-border-faint); pointer-events: none;
}
/* 子页（章节导演 / 朗读引擎与订阅）挂在所属分区下面：缩进一档、字号降一档，左侧加一条树状导引线。 */
.novel-cfg-navitem.is-child {
  width: auto; margin-left: var(--novel-sp-4); padding-left: var(--novel-sp-3); font-size: var(--novel-fs-sm);
}
.novel-cfg-navitem.is-child::before {
  content: ''; position: absolute; left: calc(-1 * var(--novel-sp-2)); top: 3px; bottom: 3px;
  width: 1px; background: var(--novel-border); pointer-events: none;
}
.novel-cfg-navicon {
  width: 15px; height: 15px; flex: none; opacity: .82;
  fill: none; stroke: currentColor; stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round;
}
.novel-cfg-navitem.on .novel-cfg-navicon { opacity: 1; }
.novel-cfg-navname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-cfg-navmeta { flex: none; display: inline-flex; align-items: center; gap: 5px; }
.novel-cfg-navcount {
  background: none; padding: 0; min-width: 0; height: auto;
  color: var(--novel-text-3); font-size: var(--novel-fs-xs); font-variant-numeric: tabular-nums;
}
.novel-cfg-navitem.on .novel-cfg-navcount {
  color: var(--novel-business); opacity: .85;
}
/* 未保存圆点：找改动不用再开一个筛选面，导航自己报。 */
.novel-cfg-navdot { width: 7px; height: 7px; border-radius: 50%; background: var(--novel-business); }
.novel-cfg-navitem:focus-visible, .novel-cfg-reset:focus-visible,
.novel-cfg-clear:focus-visible, .novel-cfg-only:focus-visible, .novel-cfg-retry:focus-visible {
  outline: 2px solid var(--novel-ring); outline-offset: 2px;
}
.novel-cfg-navitem:focus-visible { outline-offset: -2px; }
.novel-cfg-main {
  grid-area: main; min-width: 0; display: flex; flex-direction: column; gap: var(--novel-sp-5);
  padding: var(--novel-sp-5) var(--novel-sp-6) var(--novel-sp-5) var(--novel-sp-7);
  background: transparent; border-radius: 0;
}
/* 超宽屏阅读护栏：右栏再宽也把内容列收在 860px 内，标签与控件保持一眼可扫的间距。 */
.novel-cfg-main > .novel-cfg-group,
.novel-cfg-main > .novel-cfg-empty,
.novel-cfg-main > .novel-cfg-foot,
.novel-cfg-main > .novel-cfg-note {
  width: 100%; max-width: 860px;
}
.novel-cfg-group { display: flex; flex-direction: column; gap: var(--novel-sp-2); }
.novel-cfg-grouphead {
  margin: 0; padding-bottom: var(--novel-sp-3); border-bottom: 1px solid var(--novel-border-faint);
  font-size: var(--novel-fs-lg); font-weight: 600; color: var(--novel-text);
}
.novel-cfg-rows { display: flex; flex-direction: column; }
/* 一行：左「标签 + 说明」/ 右「控件区」。标签列吃掉富余横向空间，控件列给够用就行的下限与上限。 */
.novel-cfg-row {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(260px, 380px);
  column-gap: var(--novel-sp-7); row-gap: var(--novel-sp-2); align-items: start;
  padding: var(--novel-sp-5) 0; border-bottom: 1px solid var(--novel-border-faint);
}
.novel-cfg-row:last-child { border-bottom: none; }
.novel-cfg-label { display: flex; flex-direction: column; gap: var(--novel-sp-1); min-width: 0; }
.novel-cfg-label-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.novel-cfg-label-text {
  font-size: var(--novel-fs-base); font-weight: 500; line-height: 1.4;
  color: var(--novel-text); cursor: pointer;
}
/* 说明常显：这一格管什么、调到哪会坏，看一眼就知道，不必先知道要去看。 */
.novel-cfg-meaning { margin: 0; font-size: var(--novel-fs-sm); line-height: 1.65; color: var(--novel-text-3); }
/* 已覆盖 = 空心点（盘上的用户层）；有未保存草稿 = 实心点。两者都只占一个点，不挤标签。 */
.novel-cfg-od { flex: none; width: 7px; height: 7px; border-radius: 50%; border: 1.5px solid var(--novel-business); }
.novel-cfg-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--novel-business); }
.novel-cfg-reset {
  flex: none; height: 22px; padding: 0 var(--novel-sp-2);
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-xs);
  background: none; color: var(--novel-text-2);
  font: inherit; font-size: var(--novel-fs-xs); cursor: pointer;
  transition: border-color var(--novel-dur) var(--novel-ease), color var(--novel-dur) var(--novel-ease),
    background var(--novel-dur) var(--novel-ease);
}
.novel-cfg-reset:hover { color: var(--novel-text); border-color: var(--novel-border-strong); background: var(--novel-hover); }
.novel-cfg-reset:disabled { cursor: default; opacity: .5; }
.novel-cfg-control { display: flex; flex-direction: column; gap: var(--novel-sp-2); min-width: 0; }
.novel-cfg-field {
  position: relative; display: flex; align-items: center; gap: var(--novel-sp-2); height: 36px; min-width: 0;
  padding: 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border-mid); border-radius: var(--novel-r-sm); background: var(--novel-layer-2);
  transition: border-color var(--novel-dur) var(--novel-ease), box-shadow var(--novel-dur) var(--novel-ease);
}
.novel-cfg-field:focus-within {
  border-color: var(--novel-business);
  box-shadow: 0 0 0 3px var(--novel-business-ring);
}
.novel-cfg-field:has([aria-invalid='true']) { border-color: var(--novel-err); }
.novel-cfg-input {
  flex: 1 1 auto; min-width: 0; padding: 0; border: none; outline: none; background: none;
  font: inherit; font-size: var(--novel-fs-md); font-variant-numeric: tabular-nums; color: var(--novel-text);
}
.novel-cfg-input::placeholder { color: var(--novel-text-3); }
.novel-cfg-input[aria-invalid='true'] { color: var(--novel-err); }
/* 目录驱动的下拉（章节导演的服务商 / 模型）与静态枚举位（AI 工具暴露档）：与文本框共用
   .novel-cfg-field 的框，option/optgroup 显式绑定不透明层板色与文字色，防止深色模式原生弹层出现白底浅字。 */
.novel-cfg-field.is-select { padding-right: var(--novel-sp-2); background-color: var(--novel-layer-2); }
.novel-cfg-select {
  appearance: none; -webkit-appearance: none;
  flex: 1 1 auto; min-width: 0; height: 100%; padding: 0 22px 0 0; border: none; outline: none; background: transparent;
  font: inherit; font-size: var(--novel-fs-md); color: var(--novel-text); cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.novel-cfg-select[aria-invalid='true'] { color: var(--novel-err); }
.novel-cfg-select:disabled { color: var(--novel-text-3); cursor: default; }
.novel-cfg-select option, .novel-cfg-select optgroup {
  background-color: var(--novel-layer-2); color: var(--novel-text);
}
.novel-cfg-chevron {
  position: absolute; right: 10px; top: 50%; transform: translateY(-50%);
  width: 14px; height: 14px; color: var(--novel-text-3); pointer-events: none;
  fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
}
/* 目录读取中 / 读失败 / 服务缺席：与字段说明同一档小字，常显在控件下方。 */
.novel-cfg-selectnote { margin: 0; font-size: var(--novel-fs-xs); line-height: 1.5; color: var(--novel-text-3); }
.novel-cfg-retry {
  padding: 0; border: none; background: none; color: var(--novel-business);
  font: inherit; font-size: var(--novel-fs-xs); cursor: pointer; text-decoration: underline;
}
.novel-cfg-retry:disabled { cursor: default; opacity: .5; }
.novel-cfg-blocked { font-size: var(--novel-fs-xs); color: var(--novel-err); }
/* 开关不是文本输入：不要输入框的边框/底色/内边距，整格只留「状态字 + 开关」。
   点击面仍是绝对定位的透明 checkbox，铺满这一格（label 的 htmlFor 也指向它）。 */
.novel-cfg-field.is-bool {
  position: relative; display: flex; align-items: center; justify-content: flex-start;
  gap: var(--novel-sp-3); cursor: pointer;
  border: none; background: transparent; padding: 0; box-shadow: none;
}
.novel-cfg-field.is-bool:focus-within { border-color: transparent; box-shadow: none; }
.novel-cfg-field.is-bool .novel-switch {
  width: 36px; height: 20px; background: var(--novel-border-mid); border-color: var(--novel-border-strong);
}
.novel-cfg-field.is-bool .novel-switch > i {
  top: 1px; left: 1px; width: 16px; height: 16px;
  background: var(--novel-on-solid); box-shadow: var(--novel-shadow-1);
}
.novel-cfg-field.is-bool .novel-switch[data-checked="true"] {
  background: var(--novel-ok); border-color: var(--novel-ok);
}
.novel-cfg-field.is-bool .novel-switch[data-checked="true"] > i {
  transform: translateX(16px);
}
.novel-cfg-bool-input {
  position: absolute; inset: 0; width: 100%; height: 100%;
  margin: 0; opacity: 0; cursor: pointer; z-index: 1;
}
.novel-cfg-bool-state {
  font-size: var(--novel-fs-sm); color: var(--novel-text-2); pointer-events: none;
}
.novel-cfg-field.is-bool:has(.novel-cfg-bool-input:checked) .novel-cfg-bool-state {
  color: var(--novel-ok); font-weight: 500;
}
.novel-cfg-field.is-bool:has(.novel-cfg-bool-input:disabled) {
  opacity: .55; cursor: default;
}
.novel-cfg-field.is-bool:has(.novel-cfg-bool-input:disabled) .novel-cfg-bool-input {
  cursor: default;
}
.novel-cfg-field.is-bool:has(.novel-cfg-bool-input:focus-visible) .novel-switch {
  outline: 2px solid var(--novel-ring); outline-offset: 2px;
}
.novel-cfg-unit { flex: none; font-size: var(--novel-fs-xs); color: var(--novel-text-3); }
.novel-cfg-hint {
  flex: none; display: inline-flex; align-items: center;
  padding: 2px 6px; border-radius: var(--novel-r-xs);
  background: var(--novel-business-soft); color: var(--novel-business);
  font-size: var(--novel-fs-xs); font-weight: 500; font-variant-numeric: tabular-nums; white-space: nowrap;
}
.novel-cfg-read { flex: none; font-size: var(--novel-fs-xs); color: inherit; white-space: nowrap; }
/* 预设档铺成一行分段：去掉底板灰条，用细描边收住边界，选中档用 business 软底。 */
.novel-cfg-presets {
  flex-wrap: wrap; align-self: flex-start; max-width: 100%;
  background: transparent; border: 1px solid var(--novel-border);
  border-radius: var(--novel-r-sm); padding: 2px; gap: 2px;
}
.novel-cfg-presets button {
  padding: 3px var(--novel-sp-3); font-size: var(--novel-fs-xs); font-variant-numeric: tabular-nums;
  border-radius: var(--novel-r-xs); color: var(--novel-text-2);
}
.novel-cfg-presets button:hover { color: var(--novel-text); background: var(--novel-hover); }
.novel-cfg-presets button.on {
  background: var(--novel-business-soft); color: var(--novel-business); font-weight: 600;
  box-shadow: none;
}
.novel-cfg-err { margin: 0; font-size: var(--novel-fs-sm); color: var(--novel-err); }
/* 保存条：贴卡片底边常驻，直接用 --novel-bg 保持与宿主底同色而不透字，不另建深灰底条。 */
.novel-cfg-savebar {
  grid-area: bar; position: sticky; bottom: var(--novel-cfg-pin, 0px); z-index: var(--novel-z-status);
  display: flex; align-items: center; gap: var(--novel-sp-3);
  padding: var(--novel-sp-3) var(--novel-sp-2);
  border-top: 1px solid var(--novel-border-faint); background: var(--novel-bg);
  border-radius: 0;
}
.novel-cfg-savebar.is-dirty { border-top-color: var(--novel-business-line); }
.novel-cfg-savedot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--novel-border-strong); }
.novel-cfg-savebar.is-dirty .novel-cfg-savedot { background: var(--novel-business); }
.novel-cfg-savedirty { font-size: var(--novel-fs-sm); color: var(--novel-text-3); white-space: nowrap; }
.novel-cfg-savedirty.on { color: var(--novel-business); font-weight: 500; }
.novel-cfg-savebar .novel-btn.primary {
  background: var(--novel-info-fill); border-color: var(--novel-info-fill);
  color: var(--novel-on-solid); font-weight: 500;
}
.novel-cfg-savebar .novel-btn.primary:hover:not(:disabled) {
  background: var(--novel-info-hover); border-color: var(--novel-info-hover);
}
.novel-cfg-foot {
  margin: auto 0 0; padding: var(--novel-sp-4) 0 0;
  border-top: 1px solid var(--novel-border-faint); background: none; border-radius: 0;
  font-size: var(--novel-fs-xs); line-height: 1.65; color: var(--novel-text-3);
}
.novel-cfg-foot code {
  padding: 1px 5px; border-radius: var(--novel-r-xs);
  background: var(--novel-inline-code); color: var(--novel-text-2);
  font-family: var(--novel-font-mono); font-size: var(--novel-fs-xs);
}
.novel-cfg-empty { padding: var(--novel-sp-5) 0; }
.novel-cfg-note { margin: 0; font-size: var(--novel-fs-sm); line-height: 1.6; color: var(--novel-text-3); }
.novel-cfg-note[role='alert'] { color: var(--novel-err); }
.novel-cfg-mono { margin-left: var(--novel-sp-2); font-family: var(--novel-font-mono); font-size: var(--novel-fs-xs); }
/* 窄档（卡片自身不足 760px）：导航折成顶部横向一排，行内「标签在上、控件在下」。 */
@container (max-width: 760px) {
  .novel-cfg-head { flex-wrap: wrap; align-items: stretch; }
  .novel-cfg-tools { flex: 1 1 100%; }
  .novel-cfg-filter { flex: 1 1 auto; min-width: 0; }
  .novel-cfg-card { grid-template-columns: minmax(0, 1fr); grid-template-areas: 'nav' 'main' 'bar'; }
  [data-novel-view="settings"] > .novel-cfg > .novel-cfg-card {
    grid-template-rows: auto minmax(0, 1fr) auto;
  }
  .novel-cfg-nav {
    flex-direction: row; overflow-x: auto; overflow-y: hidden; gap: var(--novel-sp-2);
    border-right: none; border-bottom: 1px solid var(--novel-border-faint);
    border-radius: 0; padding: var(--novel-sp-3) 0;
  }
  .novel-cfg-navitem { width: auto; flex: none; }
  .novel-cfg-navitem.has-group-sep { margin-top: 0; }
  .novel-cfg-navitem.has-group-sep::before, .novel-cfg-navitem.is-child::before { display: none; }
  .novel-cfg-navitem.is-child { margin-left: 0; padding-left: var(--novel-sp-3); }
  .novel-cfg-row { grid-template-columns: minmax(0, 1fr); padding: var(--novel-sp-4) 0; }
  .novel-cfg-main { padding: var(--novel-sp-4) 0; }
  .novel-cfg-savebar { flex-wrap: wrap; padding: var(--novel-sp-3) 0; }
}
@media (prefers-reduced-motion: reduce) {
  .novel-cfg-navitem, .novel-cfg-field, .novel-cfg-filter, .novel-cfg-only, .novel-cfg-reset {
    transition: none;
  }
}
`
