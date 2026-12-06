/** 宿主壳块（`NOVEL_CSS` 的第 2 块）：五分支共用的 overflow 链、与宿主 DOM 的边界（只作用自己的
 *  两棵树）、顶部 tab 与全局状态条浮层，以及控制器层强制暗的 `.novel-dark` token 重钉
 *  （暗层字面量只此一处：自定义属性在声明处算完即继承，派生色不重钉就跟不上暗层）。 */
export const SHELL_CSS = `
/* ── 布局与宿主壳收口（与配色无关，别在改主题时弄丢）──────────────────────
   五分支共用同一条 overflow 链：.novel-root 定高 overflow:hidden、.novel-main
   flex:1 + overflow-y:auto 自己滚（阅读器一视同仁），谁在滚由 src/client/reader/scrollport.ts
   向上探测判定（现即 .novel-main）。注意本文件是模板字符串：注释里不写反引号。
   **别把放开规则加回来**：若把这两层 overflow 放开交给宿主 scrollport 承载，全局面板链上
   没有 scrollport，结果就是整条链没人滚（滚轮无效、正文裁在首屏、scroll 事件永不发生，
   进度落盘/预取/回跳一并死）。 */
.novel-root { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
.novel-main { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
/* 滚动面的滚动条跟宿主滚动条语义：轨透明、宽 5px、thumb 按表面高度
   取档（基面 l1 对；菜单面/输入卡等抬升面在自己的容器上重绑 --novel-scrollbar{,-hover} 到
   l2 对）。两条路径**互斥**：标准属性（scrollbar-width/scrollbar-color）一旦非 auto，
   Chromium/Safari 就丢掉该元素的 ::-webkit-scrollbar* 规则，所以标准路径关进
   @supports not selector(::-webkit-scrollbar)（Firefox 走标准路、WebKit 走伪元素路）。
   选择器带作用域前缀，不与任何单类规则撞名。宿主 DOM 一律不碰。 */
@supports not selector(::-webkit-scrollbar) {
  .novel-root, .novel-root *, [data-novel-scope], [data-novel-scope] * {
    scrollbar-width: thin;
    scrollbar-color: var(--novel-scrollbar) transparent;
  }
}
.novel-root ::-webkit-scrollbar, [data-novel-scope] ::-webkit-scrollbar { width: 5px; height: 5px; }
.novel-root ::-webkit-scrollbar-track, [data-novel-scope] ::-webkit-scrollbar-track {
  background: var(--novel-scrollbar-track);
}
.novel-root ::-webkit-scrollbar-thumb, [data-novel-scope] ::-webkit-scrollbar-thumb {
  background: var(--novel-scrollbar); border-radius: 999px; corner-shape: round;
}
.novel-root ::-webkit-scrollbar-thumb:hover, [data-novel-scope] ::-webkit-scrollbar-thumb:hover {
  background: var(--novel-scrollbar-hover);
}
.novel-root ::-webkit-scrollbar-corner, [data-novel-scope] ::-webkit-scrollbar-corner {
  background: transparent;
}
/* 这里**故意没有**「藏宿主 composer / 列宽把手」的规则：main 是 keyed 槽，宿主按选中面板的 id
   只渲染一个占用者（entryKey 命中谁就渲染谁），切到小说面板时整个 Conversation 卸载，composer
   与把手随之消失——结构上不存在「composer 压在正文上」。老规则用宿主的会话滚动容器属性做
   :has(...) 判在场，只在「小说作为 conversation.view 渲染」时才有意义，换成 main
   面板后已是死代码：它不报错、也不会随宿主改属性名变红，只会让下一个读者以为面板要跟宿主 DOM
   打架。**作用域只到 .novel-root 与 [data-novel-scope] 两棵树**，宿主 DOM 一律不碰。 */
/* 「控制器层跟随深色」：勾上即把本层局部 token 钉成暗底值（正文纸张色不受影响）。
   宿主没有「强制暗层」的现成 token，故这一处允许字面量——它表达的是用户显式选择，不是主题推导。
   novel-dark 挂在阅读器控制器条根，整个控制器层（条 / Aa 面板 / 导出面板 / 抽屉）同底。
   条自己那一档另见 .novel-rdr-bar.novel-dark：它**默认跟纸色**，勾上才让回这里的 --novel-bg。 */
.novel-dark {
  color-scheme: dark;
  --novel-bg: #17191d;
  --novel-layer-1: #15171b;
  --novel-layer-2: #1f2228;
  --novel-layer-3: #2a2e36;
  --novel-float: #2f343e;
  --novel-border: rgba(255, 255, 255, .10);
  --novel-border-strong: rgba(255, 255, 255, .18);
  --novel-border-faint: rgba(255, 255, 255, .06);
  --novel-hover: rgba(255, 255, 255, .07);
  --novel-active: rgba(255, 255, 255, .13);
  --novel-text: #eef0f4;
  --novel-text-2: #b4bcc8;
  --novel-text-3: #838c99;
  --novel-fg: #ffffff;
  --novel-brand: #5b93f5;
  --novel-primary-fill: #3b76e8;
  --novel-primary-hover: #4d85f0;
  /* 派生色在此层必须重钉：自定义属性在声明处算完就继承下去，暗层换 --novel-brand 不会回填上层派生值。
     --novel-ring 不属此列：它直接读宿主 focus 语义 token（两态同名），暗层不重钉。 */
  --novel-brand-soft: color-mix(in srgb, #5b93f5 11%, transparent);
  --novel-brand-tint: color-mix(in srgb, #5b93f5 18%, transparent);
  --novel-brand-line: color-mix(in srgb, #5b93f5 38%, transparent);
  --novel-brand-strong: #8ab4f8;
  --novel-accent: #3b76e8;
  --novel-accent-hover: #4d85f0;
  --novel-accent-soft: color-mix(in srgb, #5b93f5 18%, transparent);
  --novel-accent-line: color-mix(in srgb, #5b93f5 40%, transparent);
  --novel-business: #5b93f5;
  --novel-business-soft: color-mix(in srgb, #5b93f5 16%, transparent);
  --novel-business-line: color-mix(in srgb, #5b93f5 38%, transparent);
  --novel-business-ring: color-mix(in srgb, #5b93f5 22%, transparent);
  --novel-info-fill: #3b76e8;
  --novel-info-hover: #4d85f0;
  --novel-skeleton: rgba(255, 255, 255, .08);
  --novel-shadow-2: 0 14px 38px rgba(0, 0, 0, .48), 0 2px 10px rgba(0, 0, 0, .28);
  color: var(--novel-text);
}
[data-novel] { font-size: var(--novel-fs-base); }
/* ── border-box 守卫（作用域：插件自己的两棵树，不碰宿主）──
   没有 box-sizing 声明则默认 content-box，凡「显式 width/max-width + padding」的件外廓都比
   容器宽（padding 量）——.novel-wrap 窄列下横向溢出 + .novel-main 把另一轴也算成可滚 →
   底部横滚条 + 网格右侧截断；modal/drawer/prefs
   定宽同病都肥一圈。reset 只圈 .novel-root 与 [data-novel-scope] 两棵树。
   （本文件注释里别写反引号：NOVEL_CSS 是模板字符串，反引号会当场截断它。） */
.novel-root, .novel-root *, .novel-root *::before, .novel-root *::after,
[data-novel-scope], [data-novel-scope] *, [data-novel-scope] *::before, [data-novel-scope] *::after {
  box-sizing: border-box;
}
.novel-view { padding: var(--novel-sp-4) var(--novel-sp-5); display: flex; flex-direction: column; gap: var(--novel-sp-4); }
/* ── 顶部 tab 导航（书架 | 书城 | 书源管理 | 设置）：IA 上四者并列，选择即切换下方内容。
   不做「书城预留位占位 chip」：占位不如真导航（书城已是两级分类浏览页本身）；书源管理 =
   宿主设置「小说」区块整体（不在 settings slot 再注册，单一归属在本面板）；设置 = 运行参数表单。
   reader/search 是 tab 之下的沉浸内容流，各有自己的返回导航，本行不随行。 */
.novel-tabs { display: flex; gap: var(--novel-sp-0); padding: var(--novel-sp-4) var(--novel-sp-5) 0; }
.novel-tabs button {
  background: none; border: none; color: var(--novel-text-2); font-size: var(--novel-fs-base);
  padding: var(--novel-sp-1) var(--novel-sp-5); border-radius: var(--novel-r-sm);
  cursor: pointer; font-family: inherit; white-space: nowrap;
  transition: background var(--novel-dur) var(--novel-ease), color var(--novel-dur) var(--novel-ease);
}
.novel-tabs button:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-tabs button.on { color: var(--novel-business); background: var(--novel-business-soft); font-weight: 600; }
/* ── 全局状态条＝浮层 ─────────────────────────
   状态条必须是**浮层**：作为普通流内元素，泳道一挂就把下面内容顶下去、settle 再弹回，
   而启停是秒级以内的往返操作 = 肉眼可见的闪烁。
   做法：容器 position:relative + 状态条 absolute——泳道来去不再参与布局。代价是条目浮在上方
   一小条（自带底/描边/投影），仍可点（任务条=跳转、错误条=定位/忽略）。
   锚点住宿主 shell.overlay 的 .novel-shell-status——中央呈现座位一次只渲染一个面板，
   住在视图环内切走即失去读数。该层默认 click-through，故条目自己收回
   pointer-events。**条身锚右下而非顶部通栏**：overlay 铺满整个 frame，顶部通栏会正盖在宿主
   会话标题行上（pointer-events:auto ⇒ 任务在跑时宿主钮点不到）；右下角落无宿主 chrome。 */
.novel-shell-status {
  position: fixed; inset: 0; pointer-events: none; z-index: var(--novel-z-status);
}
.novel-shell-status .novel-status-bar { pointer-events: auto; }
.novel-status-bar {
  position: absolute; bottom: var(--novel-sp-3); right: var(--novel-sp-3);
  max-width: min(420px, calc(100% - 2 * var(--novel-sp-3)));
  z-index: var(--novel-z-status);
  display: flex; flex-direction: column;
  background: var(--novel-layer-2); border: 1px solid var(--novel-border);
  border-radius: var(--novel-r-md); overflow: hidden; box-shadow: var(--novel-shadow-2);
}
.novel-toolbar { display: flex; flex-wrap: wrap; gap: var(--novel-sp-3); align-items: center; }
.novel-btn {
  font: inherit; font-size: var(--novel-fs-md); padding: var(--novel-sp-1) var(--novel-sp-4);
  border-radius: var(--novel-r-sm); cursor: pointer;
  border: 1px solid var(--novel-border); background: transparent; color: inherit;
  transition: background var(--novel-dur) var(--novel-ease), border-color var(--novel-dur) var(--novel-ease),
    color var(--novel-dur) var(--novel-ease);
}
.novel-btn:hover { background: var(--novel-hover); }
.novel-btn:active { background: var(--novel-active); }
.novel-btn:disabled { opacity: .45; cursor: default; }
.novel-btn.sm { font-size: var(--novel-fs-sm); padding: var(--novel-sp-0) var(--novel-sp-3); }
.novel-btn.primary {
  background: var(--novel-info-fill); border-color: var(--novel-info-fill);
  color: var(--novel-on-solid);
}
.novel-btn.primary:hover { background: var(--novel-info-hover); border-color: var(--novel-info-hover); }
/* 选中/在态的 ghost 钮（状态 chips、表头「编辑」）：business 描边 + 弱底 */
.novel-btn.on { border-color: var(--novel-business-line); background: var(--novel-business-soft); color: var(--novel-business); font-weight: 500; }
/* 危险动作：红字红边，但底不刷红——危险性由文案与确认动作表达（删除确认统一走模态） */
.novel-btn.danger { color: var(--novel-err); border-color: var(--novel-err-line); }
.novel-btn.danger:hover { background: var(--novel-err-weak); }
`
