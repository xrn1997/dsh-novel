/** 书城块（`NOVEL_CSS` 的第 9 块）：极简两层平铺分类工作台、自适应书卡网格、详情抽屉与窄档容器查询。 */
export const CITY_CSS = `
/* ── 书城（分类浏览）：极简两层平铺工作台（左栏源与分类 + 右区自适应书单网格）──
   几何与主题口径：
   ① 与设置页共用同一套平铺骨架：外框、左栏、右区与底部分页栏都平铺在宿主底色
      （transparent / --novel-bg）上，只以发丝线切分，消除深色模式下右侧凸起的厚重层板感。
   ② 仅书卡与搜索框轻抬一层到 --novel-layer-2 + 细描边，去掉多余的胶囊底与深灰衬底。
   ③ 自适应列宽：repeat(auto-fill, minmax(min(268px, 100%), 1fr))——中宽面板下不压扁卡片，
      超宽屏下不拉成扁长条；min(268px, 100%) 保证极窄列不横向溢出。
   ④ 左栏是**一个**滚动容器，条目一律 flex:none；选中源下方就地展开它声明的分类，
      以缩进 + 左导引线区分层级，搜索框吸顶固定方便随时筛源。
   ⑤ 窄面板退档（<= 820px）走容器查询（面板自身宽度），不按视口宽误判。 */
[data-novel-view="city"] {
  height: 100%; min-height: 0; container-type: inline-size;
  padding: var(--novel-sp-3) var(--novel-sp-5) 0;
}
.novel-city {
  position: relative; flex: 1 1 auto; min-height: 0; display: flex;
  overflow: hidden; border-top: 1px solid var(--novel-border-faint); background: transparent;
}
/* 一条源列表：整栏自己滚（唯一的滚动容器），选中源下面挂它自己的分类 */
.novel-city-rail {
  width: 236px; flex: none; min-height: 0; display: flex; flex-direction: column; gap: var(--novel-sp-1);
  overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain;
  padding: var(--novel-sp-4) var(--novel-sp-4) var(--novel-sp-4) 0;
  background: transparent; border-right: 1px solid var(--novel-border-faint);
}
.novel-city-searchwrap {
  flex: none; position: sticky; top: 0; z-index: 1;
  padding-bottom: var(--novel-sp-2); background: var(--novel-bg);
}
.novel-city-searchbox {
  display: flex; align-items: center; gap: var(--novel-sp-2); height: 32px;
  padding: 0 var(--novel-sp-2) 0 var(--novel-sp-3);
  border: 1px solid var(--novel-border-mid); border-radius: var(--novel-r-sm);
  background: var(--novel-layer-2); color: var(--novel-text-3);
  transition: border-color var(--novel-dur) var(--novel-ease), box-shadow var(--novel-dur) var(--novel-ease);
}
.novel-city-searchbox:focus-within {
  border-color: var(--novel-business);
  box-shadow: 0 0 0 3px var(--novel-business-ring);
}
.novel-city-searchbox.sm { height: 28px; margin-bottom: var(--novel-sp-2); }
.novel-city-searchicon {
  width: 13px; height: 13px; flex: none;
  fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
}
.novel-city-filter {
  flex: 1 1 auto; min-width: 0; width: 100%; padding: 0; border: none; outline: none; background: none;
  font: inherit; font-size: var(--novel-fs-sm); color: var(--novel-text);
}
.novel-city-filter::placeholder { color: var(--novel-text-3); }
.novel-city-clear {
  flex: none; width: 18px; height: 18px; padding: 0; border: none; border-radius: 50%;
  background: none; color: var(--novel-text-3); font: inherit; font-size: var(--novel-fs-sm);
  line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.novel-city-clear:hover { background: var(--novel-hover); color: var(--novel-text); }
/* 源行与分类行同款可点行：源行带展开箭头与安静的「N 类」读数 */
.novel-city-source, .novel-city-kind {
  flex: none; display: flex; align-items: center; gap: var(--novel-sp-2); width: 100%; text-align: left;
  padding: var(--novel-sp-2) var(--novel-sp-3); border: none; border-radius: var(--novel-r-sm);
  background: none; color: var(--novel-text-2); font: inherit; font-size: var(--novel-fs-md); cursor: pointer;
  transition: background var(--novel-dur) var(--novel-ease), color var(--novel-dur) var(--novel-ease);
}
.novel-city-source { position: relative; }
.novel-city-source:hover, .novel-city-kind:hover { background: var(--novel-hover); color: var(--novel-text); }
.novel-city-source.on, .novel-city-kind.on {
  background: var(--novel-business-soft); color: var(--novel-business); font-weight: 600;
}
.novel-city-chev {
  width: 13px; height: 13px; flex: none; opacity: .65;
  fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round;
  transition: transform var(--novel-dur) var(--novel-ease), opacity var(--novel-dur) var(--novel-ease);
}
.novel-city-source.on .novel-city-chev { transform: rotate(90deg); opacity: 1; }
.novel-city-source-name { min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-city-source-n {
  flex: none; background: none; padding: 0; min-width: 0; height: auto;
  font-size: var(--novel-fs-xs); font-variant-numeric: tabular-nums;
  color: var(--novel-text-3); font-weight: 400;
}
.novel-city-source.on .novel-city-source-n {
  color: var(--novel-business); opacity: .85;
}
.novel-city-source-broken {
  flex: none; padding: 1px 5px; border-radius: var(--novel-r-xs);
  background: var(--novel-err-weak); font-size: var(--novel-fs-xs); font-weight: 500; color: var(--novel-err);
}
/* 展开节点：分类只长在选中的源下面。缩进 + 一条竖线就是「这些属于上面那一行」的层级表达。 */
.novel-city-kids {
  flex: none; display: flex; flex-direction: column; gap: var(--novel-sp-0);
  margin: var(--novel-sp-1) 0 var(--novel-sp-2) var(--novel-sp-4);
  padding-left: var(--novel-sp-3); border-left: 1px solid var(--novel-border);
}
.novel-city-kids .novel-city-kind { padding: var(--novel-sp-1) var(--novel-sp-3); font-size: var(--novel-fs-sm); }
.novel-city-kfilter { margin-bottom: 0; }
.novel-city-main {
  flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: 0;
  background: transparent;
}
.novel-city-topbar {
  flex: none; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between;
  gap: var(--novel-sp-2) var(--novel-sp-4);
  padding: var(--novel-sp-4) var(--novel-sp-2) var(--novel-sp-3) var(--novel-sp-6);
  border-bottom: 1px solid var(--novel-border-faint);
}
.novel-city-head { flex: 0 1 auto; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--novel-sp-3); margin: 0; }
.novel-city-head h2 {
  margin: 0; font-size: var(--novel-fs-xl); font-weight: 600;
  letter-spacing: -0.01em; line-height: 1.3; color: var(--novel-text);
}
.novel-city-sub {
  background: none; border: none; padding: 0;
  font-size: var(--novel-fs-sm); color: var(--novel-text-3);
}
/* 顺序是**静态说明不是控件**：左栏清单不做任何排序（服务端按该源声明的原样顺序给），
   摆一个下拉出来就是假控件 */
.novel-city-note { flex: none; font-size: var(--novel-fs-xs); color: var(--novel-text-3); }
.novel-city-err {
  flex: none; margin: var(--novel-sp-3) var(--novel-sp-2) 0 var(--novel-sp-6); padding: var(--novel-sp-2) var(--novel-sp-3);
  border: 1px solid var(--novel-err-line); border-radius: var(--novel-r-sm); background: var(--novel-err-weak);
}
.novel-city-gridwrap {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  padding: var(--novel-sp-5) var(--novel-sp-2) var(--novel-sp-5) var(--novel-sp-6);
}
.novel-city-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(min(268px, 100%), 1fr));
  gap: var(--novel-sp-4);
}
.novel-city-card {
  display: flex; align-items: stretch; gap: var(--novel-sp-4); padding: var(--novel-sp-4); text-align: left;
  background: var(--novel-layer-2); border: 1px solid var(--novel-border);
  border-radius: var(--novel-r-md); color: inherit; font: inherit; cursor: pointer;
  transition: border-color var(--novel-dur) var(--novel-ease), box-shadow var(--novel-dur) var(--novel-ease);
}
.novel-city-card:hover {
  border-color: var(--novel-business-line); background: var(--novel-layer-2);
  box-shadow: var(--novel-shadow-1);
}
/* 在途骨架卡：盒子借 .novel-city-card、底色与线条借 .novel-sk（骨架语言只此一处，不另造一套），
   本类只抹掉「可点」的假象——它不是一条能点的书，悬停变色就是假控件 */
.novel-city-sk { cursor: default; pointer-events: none; }
/* 封面位：无 coverUrl 时是首字降级块（底色走 .novel-cover-t* 那四档，hex 仍不出 token 层）——
   故本类不带 background，免得按源序压掉后定义的档位色 */
.novel-city-cover {
  flex: none; width: 56px; height: 76px; border-radius: var(--novel-r-sm);
  border: 1px solid var(--novel-border-faint); box-shadow: var(--novel-shadow-1);
  display: grid; place-items: center; overflow: hidden;
  font-family: var(--novel-font-serif); font-size: var(--novel-fs-lg); font-weight: 600;
}
img.novel-city-cover { display: block; object-fit: cover; background: var(--novel-skeleton); }
.novel-city-card-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--novel-sp-1); }
.novel-city-card-title { display: flex; align-items: center; gap: var(--novel-sp-2); }
.novel-city-name {
  min-width: 0; font-size: var(--novel-fs-base); font-weight: 600; line-height: 1.35; color: var(--novel-text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  transition: color var(--novel-dur) var(--novel-ease);
}
.novel-city-card:hover .novel-city-name { color: var(--novel-business); }
.novel-city-card-meta {
  font-size: var(--novel-fs-xs); color: var(--novel-text-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.novel-city-card-intro {
  font-size: var(--novel-fs-sm); color: var(--novel-text-2); line-height: 1.5;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.novel-city-card-last {
  margin-top: auto; padding-top: var(--novel-sp-1);
  font-size: var(--novel-fs-xs); color: var(--novel-text-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* 未响应那条是本设计的**刻意例外**（与搜索面同哲学：源坏了要如实摊开，不藏在折叠里）——只有
   书籍详情浮层的跨源那一列用它：摘要行给源名与错误码，展开才补完整 message。同一列那行「疑似无关」
   的折叠共用这个容器（摘要给得出是谁家、多少条，展开才是内容），但它不是故障——容器本来的红线条
   红底默认也罩着它，故由下面带标记的那一条只把这一族回正成中性线条与中性底；只属于真失败的红
   原样留在未响应那一条上（与按源轴 [data-novel-per-source] 同法：只碰颜色、只用 token、不就地改折叠类）。 */
.novel-city-fail {
  flex: none; border: 1px solid var(--novel-err-line); border-radius: var(--novel-r-sm);
  background: var(--novel-err-weak); padding: var(--novel-sp-2) var(--novel-sp-4);
  font-size: var(--novel-fs-xs); color: var(--novel-text-2);
}
[data-novel-city-suspect].novel-city-fail { border-color: var(--novel-border-faint); background: var(--novel-layer-2); }
.novel-city-fail > summary { display: flex; flex-wrap: wrap; align-items: center; gap: var(--novel-sp-2) var(--novel-sp-4); cursor: pointer; }
.novel-city-fail b { font-weight: 600; color: var(--novel-err); }
.novel-city-fail-who { color: var(--novel-text-2); }
.novel-city-fail-more { margin-left: auto; color: var(--novel-text-3); }
.novel-city-fail-msgs { display: flex; flex-direction: column; gap: var(--novel-sp-1); margin-top: var(--novel-sp-2); }
/* 尾行 = 轮次读数 + 「加载更多」按钮（服务端不问就不打下一页，故这颗钮是真控件；读数本身仍只是读数）。
   渲染与否由**有没有轮次**判（没有一轮即整行不出），不是由这行文字空不空判——轮次读数的四条分支
   恒有一句可说，「一条还没回」也有它自己的说法 */
.novel-city-foot {
  flex: none; display: flex; align-items: center; justify-content: space-between; gap: var(--novel-sp-3);
  border-top: 1px solid var(--novel-border-faint); background: transparent;
  padding: var(--novel-sp-3) var(--novel-sp-2) var(--novel-sp-3) var(--novel-sp-6);
  font-size: var(--novel-fs-sm); font-variant-numeric: tabular-nums; color: var(--novel-text-3);
}
/* 书籍详情浮层：覆盖右区、书单留在原位（它是覆盖层——不卸载书单、不动它的滚动位置）；遮罩与本体
   同住浮层单表。**不复用 .novel-drawer**：那一族锚的是阅读区 0 宽 sticky 槽（见 reader.ts），几何与
   这里「贴右缘通高的覆盖面板」是两件事，硬套会把两处一起改坏。 */
.novel-city-scrim { position: absolute; inset: 0; z-index: var(--novel-z-panel); background: var(--novel-mask); }
.novel-city-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: var(--novel-z-panel);
  width: min(420px, calc(100% - var(--novel-sp-6))); overflow-y: auto; overscroll-behavior: contain;
  display: flex; flex-direction: column; gap: var(--novel-sp-4); padding: var(--novel-sp-5) var(--novel-sp-6);
  background: var(--novel-layer-2); border-left: 1px solid var(--novel-border-mid); box-shadow: var(--novel-shadow-pop);
}
.novel-city-drawer-head {
  flex: none; display: flex; align-items: center; gap: var(--novel-sp-3);
  padding-bottom: var(--novel-sp-3); border-bottom: 1px solid var(--novel-border-faint);
}
.novel-city-drawer-title { flex: 1 1 auto; min-width: 0; font-size: var(--novel-fs-lg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-city-bookhead { flex: none; display: flex; flex-direction: column; gap: var(--novel-sp-3); }
.novel-city-bookhead-top { display: flex; align-items: flex-start; gap: var(--novel-sp-4); }
.novel-city-sheet-cover {
  flex: none; width: 60px; height: 82px; border-radius: var(--novel-r-sm);
  border: 1px solid var(--novel-border-faint); box-shadow: var(--novel-shadow-1);
  display: grid; place-items: center; overflow: hidden;
  font-family: var(--novel-font-serif); font-size: var(--novel-fs-lg); font-weight: 600;
}
img.novel-city-sheet-cover { display: block; object-fit: cover; background: var(--novel-skeleton); }
.novel-city-bookhead-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--novel-sp-2); }
.novel-city-bookhead-meta { font-size: var(--novel-fs-sm); color: var(--novel-text-2); line-height: 1.5; }
.novel-city-bookhead-intro {
  padding: 0; background: none; border: none;
  line-height: 1.65; color: var(--novel-text-2);
}
.novel-city-tags { display: flex; flex-wrap: wrap; gap: var(--novel-sp-2); }
.novel-city-tag {
  display: inline-block; max-width: 100%; overflow-wrap: anywhere;
  font-size: var(--novel-fs-xs); color: var(--novel-text-2); background: transparent;
  padding: 2px var(--novel-sp-3); border: 1px solid var(--novel-border); border-radius: var(--novel-r-sm);
  line-height: 1.45;
}
/* 跨源那一次的进度行：读数 + 「停止」并排（那颗钮说的就是这一行正在跑的那一轮，不搬到浮层底部） */
.novel-city-progress { flex: none; display: flex; align-items: center; gap: var(--novel-sp-4); font-size: var(--novel-fs-xs); }
.novel-city-srclist { display: flex; flex-direction: column; gap: var(--novel-sp-3); }
.novel-city-srcrow {
  display: flex; align-items: center; gap: var(--novel-sp-3); padding: var(--novel-sp-3) var(--novel-sp-4);
  border: 1px solid var(--novel-border); border-radius: var(--novel-r-md); background: var(--novel-bg);
}
.novel-city-srcrow-who { flex: 1 1 auto; min-width: 0; font-size: var(--novel-fs-base); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 这一行里该退让的是「最新」那句（省略号收口），不是两颗钮：钮被挤出浮层就是点不到。
   本源那一行根本不带这句——头部那颗 tag 已经把整句说过了（同一层浮层说两遍就是抄本），
   跨源各行带的是各家的最新，放不下就由它自己收省略号。 */
.novel-city-srcrow-last {
  flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--novel-fs-xs); color: var(--novel-text-3);
}
/* 两颗钮不参与收缩：它们一旦被压窄，钮里的字会折成两行（CJK 的 min-content 只有一个字宽） */
.novel-city-srcrow-add { flex: none; }
.novel-city-srcrow-go { flex: none; }
.novel-city-srcrow-go.primary {
  background: var(--novel-info-fill); border-color: var(--novel-info-fill);
  color: var(--novel-on-solid); font-weight: 500;
}
.novel-city-srcrow-go.primary:hover:not(:disabled) {
  background: var(--novel-info-hover); border-color: var(--novel-info-hover);
}
.novel-city-cross-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--novel-sp-2);
  width: 100%; padding: var(--novel-sp-2) var(--novel-sp-4); background: transparent;
}
/* 窄面板退档（<= 820px）：左栏通栏、限高，书单自适应格数自然收列。 */
@container (max-width: 820px) {
  .novel-city { flex-direction: column; }
  .novel-city-rail {
    width: auto; max-height: 36%; border-right: none; border-bottom: 1px solid var(--novel-border-faint);
    padding: var(--novel-sp-3) 0;
  }
  .novel-city-topbar, .novel-city-gridwrap, .novel-city-foot { padding-inline: 0; }
  .novel-city-err { margin: var(--novel-sp-3) 0 0; }
}
`
