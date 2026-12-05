/** 插件页「运行参数」块（`NOVEL_CSS` 的第 10 块）：左导航 + 右内容，页头一行筛选，保存条贴卡片底边。
 *  版式理由住 `config-page.tsx` 的 `NovelConfigPageView` 与分区表 `config-groups.ts`：
 *  一次只看一个分区，换来每个字段整行横向空间与常显说明。 */
export const CONFIG_PAGE_CSS = `
/* ── 插件页「运行参数」（config-page）─────────────────────────────────────
   形状就是这一页的可读性本身，所以钉在样式层而不是视图行内：
     · 左导航是分区（字段数 + 未保存圆点），右侧只放当前分区：五个分区等权铺成一条纵列时，
       最常调的两个与最不敢调的两个长得一模一样。
     · 字段行两条轴：左「标签 + 常显说明」，右「控件区（一条框 + 一行预设分段）」。
       说明不再挂在问号上——不点就看不到这个数管什么。
     · 页头只有筛选框、命中计数与「仅看已改」；改动计数只在保存条出现一次。 */
.novel-cfg { container-type: inline-size; display: flex; flex-direction: column; gap: var(--novel-sp-4); }
.novel-cfg-head { display: flex; align-items: flex-end; gap: var(--novel-sp-3); }
.novel-cfg-title { flex: 1 1 auto; min-width: 0; }
.novel-cfg-title h3 { margin: 0; font-size: var(--novel-fs-lg); font-weight: 600; }
.novel-cfg-title p { margin: var(--novel-sp-1) 0 0; font-size: var(--novel-fs-sm); color: var(--novel-text-3); }
.novel-cfg-filter {
  position: relative; flex: 0 1 320px; min-width: 0;
  display: flex; align-items: center; gap: var(--novel-sp-2); height: 30px;
  padding: 0 4px 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-sm); background: var(--novel-layer-1);
  color: var(--novel-text-3);
}
.novel-cfg-filter:focus-within { border-color: var(--novel-brand); }
.novel-cfg-search { font-size: var(--novel-fs-sm); }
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
  flex: none; padding: 0 5px; border: 1px solid var(--novel-border); border-radius: var(--novel-r-xs);
  font-size: var(--novel-fs-xs); line-height: 16px; color: var(--novel-text-3);
}
.novel-cfg-hits { flex: none; font-size: var(--novel-fs-xs); color: var(--novel-text-3); white-space: nowrap; }
.novel-cfg-only {
  flex: none; height: 30px; padding: 0 var(--novel-sp-3); border: 1px solid var(--novel-border);
  border-radius: var(--novel-r-sm); background: none; color: var(--novel-text-3);
  font: inherit; font-size: var(--novel-fs-xs); cursor: pointer; white-space: nowrap;
}
.novel-cfg-only:hover { color: var(--novel-text-2); }
.novel-cfg-only.on {
  color: var(--novel-brand-strong); border-color: var(--novel-brand-line); background: var(--novel-brand-tint);
}
.novel-cfg-grow { flex: 1 1 auto; }
/* 卡片 = 左导航 | 右内容，保存条横跨两列贴底。 */
.novel-cfg-card {
  display: grid; grid-template-columns: 200px minmax(0, 1fr);
  grid-template-areas: 'nav main' 'bar bar';
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-md);
  background: var(--novel-layer-2);
}
.novel-cfg-nav {
  grid-area: nav; display: flex; flex-direction: column; gap: 2px;
  padding: var(--novel-sp-3); border-right: 1px solid var(--novel-border-faint);
}
.novel-cfg-navitem {
  display: flex; align-items: center; gap: var(--novel-sp-2); width: 100%;
  padding: var(--novel-sp-2) var(--novel-sp-3); border: none; border-radius: var(--novel-r-sm);
  background: none; color: var(--novel-text-2); font: inherit; font-size: var(--novel-fs-md);
  text-align: left; cursor: pointer;
}
.novel-cfg-navitem:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-cfg-navitem.on { background: var(--novel-brand-tint); color: var(--novel-brand-strong); font-weight: 500; }
/* 子页（章节导演 / 朗读引擎与订阅）挂在所属分区下面：缩进一档、字号降一档，仍是同一排按钮。 */
.novel-cfg-navitem.is-child { padding-left: var(--novel-sp-6); font-size: var(--novel-fs-sm); }
.novel-cfg-navname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-cfg-navmeta { flex: none; display: inline-flex; align-items: center; gap: 5px; }
.novel-cfg-navcount { font-size: var(--novel-fs-xs); color: var(--novel-text-3); }
/* 未保存圆点：找改动不用再开一个筛选面，导航自己报。 */
.novel-cfg-navdot { width: 6px; height: 6px; border-radius: 50%; background: var(--novel-brand-strong); }
.novel-cfg-navitem:focus-visible, .novel-cfg-reset:focus-visible,
.novel-cfg-clear:focus-visible, .novel-cfg-only:focus-visible {
  outline: 2px solid var(--novel-ring); outline-offset: 2px;
}
.novel-cfg-main {
  grid-area: main; min-width: 0; display: flex; flex-direction: column; gap: var(--novel-sp-4);
  padding: var(--novel-sp-5) var(--novel-sp-6) var(--novel-sp-4);
}
.novel-cfg-group { display: flex; flex-direction: column; gap: var(--novel-sp-2); }
.novel-cfg-grouphead { margin: 0; font-size: var(--novel-fs-base); font-weight: 600; color: var(--novel-text); }
.novel-cfg-rows { display: flex; flex-direction: column; }
/* 一行：左「标签 + 说明」/ 右「控件区」。标签列吃掉富余横向空间，控件列给够用就行的下限与上限。 */
.novel-cfg-row {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 380px);
  column-gap: var(--novel-sp-6); row-gap: var(--novel-sp-2); align-items: start;
  padding: var(--novel-sp-4) 0; border-bottom: 1px solid var(--novel-border-faint);
}
.novel-cfg-row:last-child { border-bottom: none; }
.novel-cfg-label { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.novel-cfg-label-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.novel-cfg-label-text { font-size: var(--novel-fs-md); font-weight: 500; color: var(--novel-text); cursor: pointer; }
/* 说明常显：这一格管什么、调到哪会坏，看一眼就知道，不必先知道要去看。 */
.novel-cfg-meaning { margin: 0; font-size: var(--novel-fs-sm); line-height: 1.6; color: var(--novel-text-3); }
/* 已覆盖 = 空心点（盘上的用户层）；有未保存草稿 = 实心点。两者都只占一个点，不挤标签。 */
.novel-cfg-od { flex: none; width: 6px; height: 6px; border-radius: 50%; border: 1px solid var(--novel-brand-strong); }
.novel-cfg-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--novel-brand-strong); }
.novel-cfg-reset {
  flex: none; height: 20px; padding: 0 var(--novel-sp-2);
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-xs); background: none;
  color: var(--novel-text-3); font: inherit; font-size: var(--novel-fs-xs); cursor: pointer;
}
.novel-cfg-reset:hover { color: var(--novel-text); border-color: var(--novel-border-strong); }
.novel-cfg-reset:disabled { cursor: default; opacity: .5; }
.novel-cfg-control { display: flex; flex-direction: column; gap: var(--novel-sp-2); min-width: 0; }
.novel-cfg-field {
  position: relative; display: flex; align-items: center; gap: var(--novel-sp-2); height: 32px; min-width: 0;
  padding: 0 var(--novel-sp-2) 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-sm); background: var(--novel-layer-1);
}
.novel-cfg-field:focus-within { border-color: var(--novel-brand); }
.novel-cfg-input {
  flex: 1 1 auto; min-width: 0; padding: 0; border: none; outline: none; background: none;
  font: inherit; font-size: var(--novel-fs-md); color: var(--novel-text);
}
.novel-cfg-input::placeholder { color: var(--novel-text-3); }
.novel-cfg-input[aria-invalid='true'] { color: var(--novel-err); }
/* 开关不是文本输入：不要输入框的边框/底色/内边距，整格只留「状态字 + 开关」。
   点击面仍是绝对定位的透明 checkbox，铺满这一格（label 的 htmlFor 也指向它）。 */
.novel-cfg-field.is-bool {
  position: relative; display: flex; align-items: center; justify-content: flex-start;
  gap: var(--novel-sp-2); cursor: pointer;
  border: none; background: none; padding: 0;
}
.novel-cfg-bool-input {
  position: absolute; inset: 0; width: 100%; height: 100%;
  margin: 0; opacity: 0; cursor: pointer; z-index: 1;
}
.novel-cfg-bool-state {
  font-size: var(--novel-fs-sm); color: var(--novel-text-2); pointer-events: none;
}
.novel-cfg-field.is-bool:has(.novel-cfg-bool-input:checked) .novel-cfg-bool-state {
  color: var(--novel-text);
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
.novel-cfg-hint, .novel-cfg-read { flex: none; font-size: var(--novel-fs-xs); color: var(--novel-brand-strong); white-space: nowrap; }
/* 预设档铺成一行分段（外观借 .novel-seg，这里只放开换行：窄列里五档不该把控件列撑破）。 */
.novel-cfg-presets { flex-wrap: wrap; align-self: flex-start; max-width: 100%; }
.novel-cfg-err { margin: 0; font-size: var(--novel-fs-sm); color: var(--novel-err); }
/* 保存条：贴卡片底边常驻，带改动计数与快捷键。吸附位置要落在滚动区的**可视底边**：
   --novel-cfg-pin 由 watchSavebarPin 在第一次吸住时写入（宿主页把底部留白做在滚动容器的
   padding 里，Chromium 系引擎的 sticky 以内容盒为界，不补就会停在内边距之上、条下露出列表尾部）。 */
.novel-cfg-savebar {
  grid-area: bar; position: sticky; bottom: var(--novel-cfg-pin, 0px); z-index: var(--novel-z-status);
  display: flex; align-items: center; gap: var(--novel-sp-2);
  padding: var(--novel-sp-3) var(--novel-sp-5);
  border-top: 1px solid var(--novel-border-faint); background: var(--novel-layer-2);
  border-radius: 0 0 var(--novel-r-md) var(--novel-r-md);
}
.novel-cfg-savedirty { font-size: var(--novel-fs-xs); color: var(--novel-text-3); white-space: nowrap; }
.novel-cfg-savedirty.on { color: var(--novel-brand-strong); }
.novel-cfg-foot { margin: 0; font-size: var(--novel-fs-sm); line-height: 1.6; color: var(--novel-text-3); }
.novel-cfg-foot code { font-family: var(--novel-font-mono); font-size: var(--novel-fs-xs); }
.novel-cfg-empty { padding: var(--novel-sp-5) 0; }
.novel-cfg-note { margin: 0; font-size: var(--novel-fs-sm); line-height: 1.6; color: var(--novel-text-3); }
.novel-cfg-note[role='alert'] { color: var(--novel-err); }
.novel-cfg-mono { margin-left: var(--novel-sp-2); font-family: var(--novel-font-mono); font-size: var(--novel-fs-xs); }
/* 窄档（卡片自身不足 760px）：导航折成顶部横向一排，行内「标签在上、控件在下」。 */
@container (max-width: 760px) {
  .novel-cfg-head { flex-wrap: wrap; }
  .novel-cfg-filter { flex: 1 1 100%; }
  .novel-cfg-card { grid-template-columns: minmax(0, 1fr); grid-template-areas: 'nav' 'main' 'bar'; }
  .novel-cfg-nav {
    flex-direction: row; overflow-x: auto; gap: var(--novel-sp-2);
    border-right: none; border-bottom: 1px solid var(--novel-border-faint);
  }
  .novel-cfg-navitem { width: auto; flex: none; }
  .novel-cfg-row { grid-template-columns: minmax(0, 1fr); }
  .novel-cfg-main { padding: var(--novel-sp-4) var(--novel-sp-5) var(--novel-sp-3); }
}
`
