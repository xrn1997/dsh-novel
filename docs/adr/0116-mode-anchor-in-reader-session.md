# 模式切换的段落锚在 ReaderSession 的 prefs 同步栈里采

Status: accepted
Superseded-by: ADR-0127（决定1 收窄：`paragraphAt` 不再按旧模式收 `paged`，三种阅读方式读同一枚探针）
Superseded-by: ADR-0127（决定2 收窄：取消「旧模式不是 moyu 才采」，切出摸鱼也带段锚）
Superseded-by: ADR-0127（决定4 的「Moyu 期间不消费、保留进入 Moyu 前的那一枚锚」改为：进出摸鱼都按探针采段）

滚动 ⇄ 翻页 / 摸鱼切换时，位置锚必须在旧 DOM 卸载前的同步 prefs 栈里采；此前会话与视图各订一次 prefs，视图还要把锚作为一次性 prop 加 consume 回调交给 `BookStage`。决定：会话在唯一订阅里同时采排版点与模式锚，视图只取。

## 决定

1. `ReaderSessionDeps.paragraphAt(paged)` 由视图注入：`paged` 由会话按**切换前**的模式给；滚动读活 DOM，翻页读页内探针。
2. `ReaderSession.subscribePrefs` 在同一条同步通知栈里先判 `readingMode` 变化（旧模式不是 moyu 才采），再采排版点；锚存 `modeAnchor`。
3. 取口：`takeModeAnchor()` 给切回滚动，`takeModeAnchorFor(chapterIndex)` 给 `BookStage`；取走即清，章号不符不消费。
4. `BookStage` 不再收 `initialParagraph` / `onConsumeInitialParagraph`；挂载 / 章变时向会话取。Moyu 期间不消费，保留进入 Moyu 前的那一枚锚。

## 边界

- 不改变 `applyTypesetRelocation` 的排版复位口径；`lastVisibleBeforePrefs` 仍只服务排版。
- 旧模式是 Moyu 时不重采（Moyu 没有段级阅读探针）；保留进入 Moyu 前的锚点，与既有语义一致。
- 阅读位置落盘仍归会话；本决定只搬「切换瞬间的采点与取用」。

## 被否方案

- **视图再订一次 prefs**：同一同步栈两份采点，次序约束与一次性 prop 继续扩散。
- **用 `session.currentPosition` + 比例做切换锚**：会退回粗比例，丢段落精度（`ADR-0095` / `ADR-0106`）。
- **把锚放进 `ReaderSessionState` 让视图渲染**：锚是命令式一次性现场，进 store 会多出消费者与陈旧读。

## 后果

- `ReaderView` 少一个 prefs 订阅，`prevReadingModeRef` / `modeAnchorRef` / `onConsumeModeAnchor` / `initialParagraph` 全部退场。
- 模式切换锚可单测：假 `paragraphAt` + `setPref` 即可验「取走即清、章号不符不消费」。
- `BookStage` 的取口是 pull 语义；StrictMode 双跑不会把第一次的锚清掉。

锚点：`src/client/reader/reader-session.ts` 的 `paragraphAt` / `takeModeAnchor` / `takeModeAnchorFor` / `subscribePrefs`；`src/client/reader/views/ReaderView.tsx` 的 `paragraphAt` / `takeModeAnchorFor`；`src/client/reader/views/BookStage.tsx` 的 `takeModeAnchor`；`tests/client/reader/reader-session.test.ts`；`tests/client/reader/book-stage.test.tsx`；`tests/client/reader/wiring-reader.test.tsx`；`ADR-0084` / `ADR-0095` / `ADR-0106`。