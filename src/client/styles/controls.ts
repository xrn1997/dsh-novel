/** 控件块（`NOVEL_CSS` 的第 3 块）：跨视图共用的焦点环一套 + 设置区启停开关
 *  （位移用 transform、状态由 aria-checked 表达）。 */
export const CONTROLS_CSS = `
/* ── 焦点环：一套覆盖所有交互件（brand 环 + 2px 偏移，压在深浅两种底上都找得着）──
   .novel-btn.primary 另有环色换色规则（brand 压 brand 等于没有）。
   .novel-section-* 系列规则不在这里——没有对应组件，死代码不留。 */
.novel-btn:focus-visible, .novel-rdr-ctl:focus-visible, .novel-rdr-context:focus-visible,
.novel-input:focus-visible, .novel-textarea:focus-visible, .novel-chip:focus-visible,
.novel-seg button:focus-visible, .novel-rdr-seg button:focus-visible, .novel-rdr-pill:focus-visible,
.novel-tabs button:focus-visible, .novel-menu button:focus-visible,
.novel-card:focus-visible, .novel-row-main:focus-visible,
.novel-city-source:focus-visible, .novel-city-kind:focus-visible, .novel-city-card:focus-visible, .novel-city-clear:focus-visible,
.novel-drawer-item:focus-visible, .novel-switch:focus-visible, .novel-ai-input:focus-visible, .novel-searchbox:focus-within,
.novel-rdr-range:focus-visible, .novel-color-slider:focus-visible, .novel-rdr-swatch:focus-visible, .novel-rdr-custom-swatch:focus-visible,
.novel-rdr-switch-input:focus-visible + .novel-rdr-switch-track, .novel-stepper button:focus-visible,
.novel-panel-close:focus-visible, .novel-toc-clear:focus-visible, .novel-toc-locate:focus-visible,
.novel-prefs-reset:focus-visible, .novel-custom-done:focus-visible, .novel-book-nav:focus-visible,
.novel-tts-play:focus-visible, .novel-tts-select:focus-visible, .novel-tts-range:focus-visible,
.novel-ref:focus-visible {
  outline: 2px solid var(--novel-ring); outline-offset: 2px;
}
.novel-btn.primary:focus-visible { outline-color: var(--novel-text); }
.novel-input, .novel-textarea {
  font: inherit; font-size: var(--novel-fs-md); padding: var(--novel-sp-2) var(--novel-sp-3);
  border-radius: var(--novel-r-sm); border: 1px solid var(--novel-border-mid);
  color: var(--novel-text); background: var(--novel-layer-2);
  outline-offset: 2px;
  transition: border-color var(--novel-dur) var(--novel-ease), box-shadow var(--novel-dur) var(--novel-ease);
}
.novel-input:focus, .novel-textarea:focus {
  border-color: var(--novel-business); box-shadow: 0 0 0 3px var(--novel-business-ring);
}
select.novel-input { color: var(--novel-text); }
select.novel-input option, select.novel-input optgroup {
  background-color: var(--novel-layer-2); color: var(--novel-text);
}
.novel-input::placeholder, .novel-textarea::placeholder { color: var(--novel-text-3); }
.novel-textarea { width: 100%; font-family: ui-monospace, Consolas, monospace; }
.novel-panel { border: 1px solid var(--novel-border); border-radius: var(--novel-r-md); padding: var(--novel-sp-4); background: var(--novel-layer-2); }
/* 错误横幅（会话/导出失败）：弱底 + 徽标 + 重试钮，全靠标度；不要在视图里行内写死 */
.novel-error-banner { background: var(--novel-err-weak); margin: var(--novel-sp-3) 0; }
.novel-retry { margin-left: var(--novel-sp-4); }
/* 运行卡（导入 / 批量验证共用外壳）：business 派生色浮层底，标题行窄时可折。
   复合选择器不是冗余：.novel-group（search.ts 那块）也写 gap，靠顺序决胜太脆。 */
.novel-group.novel-run-card {
  border: 1px solid var(--novel-business-line); border-radius: var(--novel-r-md);
  background: var(--novel-business-soft); padding: var(--novel-sp-5); gap: var(--novel-sp-3);
}
.novel-run-card-head { flex-wrap: wrap; gap: var(--novel-sp-2) var(--novel-sp-4); }
.novel-muted { color: var(--novel-text-3); font-size: var(--novel-fs-sm); }
/* 场景内提示行（书架导入/加载错误等）：字号走标度，不写行内 fontSize */
.novel-note-sm { font-size: var(--novel-fs-sm); }
.novel-note-md { font-size: var(--novel-fs-md); line-height: 1.6; }
/* 隐藏的原生 file input（由拖放区/自绘钮触发）：display:none 不进无障碍树，
   触发方是可见按钮，不构成「藏起来却还能操作」 */
.novel-file-hidden { display: none; }
.novel-ok { color: var(--novel-ok); } .novel-err { color: var(--novel-err); } .novel-warn { color: var(--novel-warn); }
.novel-badge { font-size: var(--novel-fs-sm); white-space: nowrap; }
.novel-badge[data-status="verified"] { color: var(--novel-status-verified); }
.novel-badge[data-status="broken"] { color: var(--novel-status-broken); }
.novel-badge[data-status="unverified"] { color: var(--novel-status-unverified); }
.novel-badge[data-status="review"] { color: var(--novel-status-review); }
.novel-badge[data-status="probing"] { color: var(--novel-status-probing); }
.novel-badge-pill {
  display: inline-block; padding: 0 var(--novel-sp-2); border-radius: var(--novel-r-xs);
  margin-right: var(--novel-sp-3);
  font-size: var(--novel-fs-sm); background: var(--novel-err); color: var(--novel-on-solid);
}
/* 分组徽丸（图标态）：分组列只显示图标（hover 出全名，无图标组回退全名，
   表头「?」有图例）；flex-wrap 兜底——极多组/病态长名折行不撑破列 */
.novel-grouppill {
  display: inline-block; padding: 0 var(--novel-sp-2); border-radius: var(--novel-r-xs);
  font-size: var(--novel-fs-xs); line-height: 1.7;
  background: var(--novel-skeleton); color: var(--novel-text-2); white-space: nowrap;
}
.novel-group-legend { cursor: help; margin-left: var(--novel-sp-0); }
/* 表头「?」图例（cursor:help 是「这里有解释」的唯一提示） */
/* 圆角**不能**靠 overflow: hidden 收：行内「⋯」菜单（.novel-menu 绝对定位）的包含块
   .novel-actions 就在表内，一裁就把菜单锁进表格盒、超出表底的部分点不到。改为首/末行各自带圆角裁自己的背景——浮层归浮层、圆角归圆角
   （「表格自身 overflow」那档同样会裁菜单）。 */
.novel-table { border: 1px solid var(--novel-border); border-radius: var(--novel-r-md);
  /* 容器查询锚：源列表按**表格自身宽度**（不是视口宽度）收列——宿主会话列可拖窄，
     视口断点在分栏布局下量不准。inline-size containment 同时把表格的布局影响范围关住。 */
  container-type: inline-size;
}
/* 圆角落在行上（表头背景 / hover 底色由行自己裁）。:only-child 写在最后——它与 :first-child
   同特异度，靠次序覆盖「一行成表」（.novel-tr.one 空态行）的四个角。 */
.novel-table > .novel-tr:first-child { border-top-left-radius: var(--novel-r-md); border-top-right-radius: var(--novel-r-md); }
.novel-table > .novel-tr:last-child { border-bottom-left-radius: var(--novel-r-md); border-bottom-right-radius: var(--novel-r-md); }
.novel-table > .novel-tr:only-child { border-radius: var(--novel-r-md); }
.novel-tr {
  display: grid; gap: var(--novel-sp-3); align-items: center;
  padding: var(--novel-sp-2) var(--novel-sp-4); font-size: var(--novel-fs-md);
  border-top: 1px solid var(--novel-border-faint);
}
.novel-tr:first-child { border-top: none; }
.novel-tr:hover { background: var(--novel-hover); }
.novel-tr.head { background: var(--novel-layer-2); font-size: var(--novel-fs-sm); color: var(--novel-text-3); font-weight: 500; }
.novel-tr.head:hover { background: var(--novel-layer-2); }
/* 源列表七列：列宽唯一住址（表头与每一行共用；不要另写一份字面量）。
   尾三轨（操作/AI/启停）定宽：行内动作收进「⋯」后各行内容虽已恒定，但表头是文字、
   表体是控件，每个 .novel-tr 又是独立 grid——auto 轨各按各的内容算宽，表头与表体
   就会错位。操作与启停右对齐；AI 列是方形勾，表头与勾都居中（74px 按「AI 搜索」
   四字与 26px 勾留余量）。对齐读数由 tests/browser 的源列表几何门把守。 */
.novel-tr.src { grid-template-columns: minmax(120px, 1.3fr) 68px minmax(0, 1fr) minmax(0, 1.6fr) 42px 74px 44px; }
.novel-tr.one { grid-template-columns: 1fr; }
/* 窄表收列：地址是「认得出这源」的次要线索，名称/状态/分组/操作才是要害——
   隐藏列与列轨数必须同时改（少一格配七轨 = 整行错位） */
@container (max-width: 620px) {
  .novel-tr.src { grid-template-columns: minmax(120px, 1.4fr) 68px minmax(0, 1fr) 42px 74px 44px; }
  .novel-tr.src > .col-url { display: none; }
}
/* 行级失败锚点（全局状态条的行内装饰层，transient.ts）：文案归条，行内只留红左边标记——
   错误条目的定位按钮 scrollIntoView 跳到这里，标记随错误 dismiss 消失 */
.novel-tr.row-err { box-shadow: inset 3px 0 0 var(--novel-err); }
/* 停用行：内容变灰、名称去粗体（**启停开关不参与变灰**——把开关一起压暗会读成「控件禁用」，
   而停用态恰恰是最需要能被点回来的东西）。不要把 opacity 行内写在四个格子上。 */
.novel-tr.off .novel-td, .novel-tr.off .novel-badge, .novel-tr.off .novel-grouppill { opacity: .6; }
.novel-tr.off strong { font-weight: 400; }
.novel-td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-td.name { display: flex; align-items: center; gap: var(--novel-sp-3); min-width: 0; }
.novel-actions { display: flex; gap: var(--novel-sp-2); justify-content: flex-end; position: relative; }
/* ── 启停开关（设置区）：状态由 aria-checked 表达；配置页那个开关外面已经有真 checkbox，
   装饰层是 aria-hidden 的 span，状态改写 data-checked（aria-hidden 上挂 aria-checked 不会
   被读屏读出，却会让样式与语义各说一套）。两种状态位都认，位移用 transform 而非 left
   （left 改的是布局位置，每切一次都要重排一行；transform 只走合成层）。
   不要把尺寸写在行内 style 上——每行每次渲染都会新建 style 对象。 */
.novel-switch {
  position: relative; flex: none; width: 30px; height: 17px; padding: 0;
  border-radius: 999px; cursor: pointer;
  background: var(--novel-border-mid); border: 1px solid var(--novel-border-strong);
  transition: background var(--novel-dur) var(--novel-ease), border-color var(--novel-dur) var(--novel-ease);
}
.novel-switch[aria-checked="true"], .novel-switch[data-checked="true"] {
  background: var(--novel-ok); border-color: var(--novel-ok);
}
.novel-switch > i {
  position: absolute; top: 1px; left: 1px; width: 13px; height: 13px; border-radius: 50%;
  background: var(--novel-on-solid); box-shadow: var(--novel-shadow-1);
  transition: transform var(--novel-dur) var(--novel-ease), background var(--novel-dur) var(--novel-ease);
}
.novel-switch[aria-checked="true"] > i, .novel-switch[data-checked="true"] > i {
  transform: translateX(13px); background: var(--novel-on-solid);
}
.novel-switch[data-busy="true"] { opacity: .55; cursor: wait; }
/* AI 搜索勾选（方形火花勾）：与右侧启停开关同场但不同形——勾 = 集合成员（加入 AI
   搜索集），开关 = 当前状态（源可不可用）。停用但仍标记时勾保留、整格灰化，不用品牌
   色、不加感叹号/圆点；停用由行本身与灰勾表达，预标记仍可用（启用后生效）。 */
.novel-ai-check { position: relative; display: inline-grid; place-items: center; width: 26px; height: 26px; cursor: pointer; }
.novel-ai-box { position: relative; display: block; width: 16px; height: 16px; }
.novel-ai-input {
  appearance: none; -webkit-appearance: none; display: block; margin: 0;
  width: 16px; height: 16px; border-radius: 4px; cursor: pointer;
  border: 1.5px solid var(--novel-border-strong); background: transparent;
  transition: background var(--novel-dur) var(--novel-ease), border-color var(--novel-dur) var(--novel-ease);
}
.novel-ai-check:hover .novel-ai-input:not(:checked) { border-color: var(--novel-business); background: var(--novel-business-soft); }
.novel-ai-input:checked { background: var(--novel-info-fill); border-color: var(--novel-info-fill); }
.novel-ai-check:hover .novel-ai-input:checked { background: var(--novel-info-hover); border-color: var(--novel-info-hover); }
.novel-ai-check.inactive .novel-ai-input { background: var(--novel-skeleton); border-color: var(--novel-border-strong); }
.novel-ai-check.inactive:hover .novel-ai-input { border-color: var(--novel-business); background: var(--novel-skeleton); }
.novel-ai-mark {
  position: absolute; inset: 0; margin: auto; width: 10px; height: 10px;
  color: var(--novel-on-solid); opacity: 0; transform: scale(.55); pointer-events: none;
  transition: opacity var(--novel-dur) var(--novel-ease), transform var(--novel-dur) var(--novel-ease);
}
.novel-ai-mark path { fill: currentColor; }
.novel-ai-input:checked + .novel-ai-mark { opacity: 1; transform: scale(1); }
.novel-ai-check.inactive .novel-ai-mark { color: var(--novel-text-3); }
.novel-ai-input:disabled { cursor: wait; }
.novel-ai-check[data-busy="true"] { opacity: .55; cursor: wait; }
`
