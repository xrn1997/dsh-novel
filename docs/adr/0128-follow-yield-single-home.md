# 跟读让位只留一个状态机：三种阅读方式只调 takeOver / resume，落位各按载体

Status: accepted

同一个判据「用户接管过视口 → 播放推进不许再把视口拉走；定位 / 重新起播 → 接回」在三个地方各写一遍：滚动模式住 `follow-controller` 的 `following`、翻页模式住 `ReaderView` 的 `pagedFollowYielded` state、摸鱼住 `MoyuStage` 的 `moyuFollowYieldedRef`。分类器早已只有一份，状态机却有三份——任何一处漏调 resume，那一模式就「被接管后永远不回来」。决定：让位状态机住 `follow-controller`，三种视图只调 `takeOver()` / `resume()` 并订阅 `yielded`；落位动作仍归各模式自己的载体。

## 决定

1. **唯一状态机**：`follow-controller` 持让位状态（内部 `following`，对外 `getSnapshot()` = 已让位）。动词两枚：`takeOver()`（让位 + 撤销在途落位）、`resume()`（只接回状态，**不落位**）。原 `onUserIntent` 更名 `takeOver`；`subscribe()` 供视图订阅。
2. **视图只订阅**：`ReaderView` 用 `useSyncExternalStore` 读 yielded，`pagedFollowYielded` state 退场；摸鱼舞台改收窄口 `follow: { yielded, takeOver, resume }`（延续 `ADR-0124`「props 只收动词」），舞台不再自己存让位状态。
3. **`takeOver()` 一律撤销在途落位**（`session.cancelJump()`）：paged 下它只清挂起靶、不重算滚动锚（`cancelJump` 的 `this.paged` 分支），所以同一句对三种模式都成立——不再有「只在滚动模式调」的模式分支。
4. **落位动作仍归各模式**：滚动 `onLocate` / `onPlayback` 顶对齐；翻页 `pagedLocateTick` + 自己 `requestJump`；摸鱼 `locateLiveParagraph` + `requestJump`。共用的只有「谁让位、谁接回」。

## 边界

- 不改分类器 `classifyFollow` 与落盘口径；跟随中的 reveal 仍归 `ReaderSession.reveal`。
- 不合并三种模式的跟随 effect（触发源与载体各异），只合并状态机。
- 摸鱼 effect 经 ref 镜像读 `yielded`：不让让位变化本身触发跟随 effect 重跑——`resume()` 那一下若重跑，会先按旧播放章跳一次再被起播改口。

## 被否方案

- **各视图继续自持布尔**（每处一份同一实现）：三份状态机仍是三份，漏调一处就是「被接管后不回来」。
- **把让位状态放进 `ReaderSessionState` / store**：命令式一次性现场进渲染 store，会多出消费者与陈旧读。
- **把三个跟随 effect 一并合并**：那是下一步的形状（`ADR-0115` 的 actuation），本次只收状态机。

## 后果

- 三种模式的「让位 / 接回」只有一处实现，新增一种阅读方式只调两个动词、订阅一个布尔。
- `ADR-0115` 决定 3 的 `moyuFollowYieldedRef` 退场；分类器与各模式 actuation 不变。
- 翻页 / 摸鱼模式在接管时多一次 `cancelJump`（paged 下只清挂起靶，不读滚动视口）。

锚点：`src/client/tts/follow-controller.ts` 的 `createFollowController` / `takeOver` / `resume` / `getSnapshot` / `subscribe`；`src/client/reader/views/ReaderView.tsx` 的 `takeOverReading` / `locateListen` / `followYielded` / `moyuFollow`；`src/client/moyu/views/MoyuStage.tsx` 的 `follow` / `followRef` / `locateLiveParagraph` / `jump`；`src/client/reader/views/BookStage.tsx` 的 `onUserIntent`；`tests/client/tts/tts-follow.test.ts`；`tests/client/moyu/moyu-stage.test.tsx`；`tests/client/reader/wiring-reader.test.tsx`；`ADR-0084` / `ADR-0115`。