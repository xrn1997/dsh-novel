# 摸鱼台听书跟段：播放推进也把舞台视口带向正在念的段，读者滚走即让位

Status: accepted

摸鱼台把一章摊在同一根滚动区里，听书时只换高亮不换视口——念到第十段，屏幕上可能还是章首；滚动与翻页都随播放推进带视口，只有摸鱼要读者去按「定位到正在念的段」。决定：摸鱼的段级自然推进也带视口，落点与手动定位同一处，读者滚走即让位。

## 决定

1. **跟段的所有权只有一条判据**：本书在听 ∧ 舞台就在播放章 ∧ 读者没让位。让位状态仍归 `follow-controller`（`ADR-0128`），与换章跟读共用一枚；跟段 effect、揭示贴底闸与「回到底部」抑制都读这一条，不各写一份。
2. **落点与手动定位同一处**：正在念的段居中；段比视口还高时对齐段首——居中会把段首推出视口，读者反而找不到从哪句念起。
3. **可见带扣掉吸底输入座**：输入卡 `position: sticky` 挂在滚动区里，滚动区的 `clientHeight` 仍算得下它盖住的那一段；跟段的「已看见」判据与居中中心都按「视口底 − 座上沿」剩下的带算。不扣，贴着卡上沿的段会被判成已看见，实机上就是「跳了但停在卡后面」。手动定位吃同一个算式，两条路不会各偏一处。
4. **已在安全带内的段不重排**：视口上下各留一段余量，段完整落在带内就不动。每段都居中会让视口随每个揭示 tick 抖一下。
5. **接管只认滚轮 / 触摸 / 滚动键**：程序写入 `scrollTop` 不经过这三类事件，自动跟随不会被自己误判成读者接管。Space 不算接管键——舞台上它用于补完揭示，不是滚动。
6. **跟段期间正文增长不再贴底**，也不浮「回到底部」：流式揭示每 tick 贴底会把视口拽回尾部，与跟段互相拉扯。读者让位或停止听书后恢复既有贴底语义。

## 边界

- 不改分类器 `classifyFollow` 与章级跟章 effect：跨章仍由章级 effect 的 `requestJump` 负责，本决定只补章内的视口动作。
- 不改「摸鱼台只呈现当前章」与揭示台账（`ADR-0113`）：跟段不预取、不揭示后续章。
- 跟段不写阅读位置：位置仍由舞台滚动区的视口顶采样（`ADR-0127`）。

## 被否方案

- **只高亮不滚动**：现状。听书时读者要手动「定位到正在念的段」，与滚动 / 翻页两种读法分叉。
- **每段无条件居中**：视口随每个段推进跳一次，长段与流式揭示时抖动明显；已看见的段没有重排的理由。
- **用 scroll 事件反推读者意图**：程序滚动同样发 scroll 事件，靠位置差或时间窗去猜，会把自动跟随误判成接管。
- **用 `scrollIntoView({ block: 'center' })` 落位**：它只认最近的滚动容器，不认盖在视口底部的 sticky 输入座，实机上居中出来的段落仍会落在卡后面。
- **把跟段接进 `reader-binding` 的视口喂入**：摸鱼舞台没有章节块与视口喂入，借那条路会把阅读器的滚动补偿一并拖进伪装层。

## 后果

- 摸鱼台听书时视口跟着念到的段走；读者一滚就停，按「定位到正在念的段」或重新起播接回。
- 跟段与跟章共用一枚让位状态：让位后换章也不再拉回，语义与滚动模式一致。

锚点：`packages/client/src/moyu/views/use-moyu-listen-follow.ts` 的 `useMoyuListenFollow` / `LIVE_PARAGRAPH` / `SCROLL_KEYS`；`packages/client/src/moyu/geometry.ts` 的 `moyuFollowScrollTopOf` / `moyuComposerInsetOf` / `MOYU_FOLLOW_MARGIN`；`packages/client/src/moyu/views/MoyuStage.tsx` 的 `useMoyuListenFollow` 调用与正文增长 effect；`packages/client/src/moyu/views/use-moyu-stage-bindings.tsx` 的 `listenFollowOwns`；`packages/client/src/moyu/views/use-moyu-scroll.ts` 的 `onConversationScroll` / `locateLiveParagraph`；`tests/client/moyu/moyu-stage.test.tsx`；`tests/client/moyu/moyu-geometry.test.ts`；`tests/browser/moyu-stage-layout.test.tsx`；`ADR-0115`；`ADR-0128`。
