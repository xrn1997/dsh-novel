# 三种阅读模式的自然推进只留一份 classification

Status: accepted
Superseded-by: ADR-0128（决定3 收窄：摸鱼的让位状态从 `moyuFollowYieldedRef` 挪进 `follow-controller`，三种阅读方式共用同一枚状态机）

滚动、翻页、摸鱼各自判「播放推进算不算自然推进」，同一段播放位置关系有三份写法；摸鱼甚至没有判据，用户从文件树跳章会被下一次播放拍拉回正在念的章。决定：`follow-controller` 输出唯一 classification，三种模式只保留各自的 actuation。

## 决定

1. `classifyFollow(prev, next)` 只回答播放位置的关系：`same` / `next-paragraph` / `next-chapter` / `explicit`；不决定任何视口动作。
2. 滚动策略只把 `next-paragraph` 当自然推进，其余显式顶对齐；翻页与摸鱼把 `next-paragraph` 与 `next-chapter` 都当自然推进，各自只保留 reveal / 翻页 / `requestJump`。
3. 摸鱼补 `moyuFollowYieldedRef`：尾栏、方向键、文件树跳章即 reader took over；「定位到正在念的段」与「从阅读位置起播」重新接上。播放自然推进不让位。
4. 分类住 `follow-controller`，与 `follow` 的 `placed` 同处；视图只保留 `lastPagedListenRef` 的 prev 记忆，关系判定不再各写一份。

## 边界

- 不改变阅读位置落盘口径；跟随中的 reveal 仍归 `ReaderSession.reveal`。
- 滚动模式跨章仍是 `locate`（保留既有行为）；翻页与摸鱼跨章按自然推进。
- 不新增「跟随」开关；定位与重新起播是唯一重接入口。
- 摸鱼只在当前章内跟章；显式跳章仍由用户动作发起。

## 被否方案

- **把三份逻辑收进视图的共用 hook**：视图仍要认识三种 actuation，且 classification 的时序仍留在 React 层。
- **让所有模式都把 `next-chapter` 当自然推进**：滚动模式会在跨章时跟读翻页，改变已有可见行为。
- **只给摸鱼加一个布尔「不自动跳章」**：翻页与摸鱼仍各写一份分类，第三份继续漂移。

## 后果

- 摸鱼听书时用户跳章不再被拉回；定位与重新起播恢复跟随。
- classification 可直接用 (prev, next) 表测试；整视图挂载只测 actuation。
- `ADR-0084` 的 render beat 归属不变；本决定只补 classification 的所有权。

锚点：`src/client/tts/follow-controller.ts` 的 `classifyFollow` / `FollowAdvance`；`src/client/reader/views/ReaderView.tsx` 的翻页同步 effect；`src/client/moyu/views/MoyuStage.tsx` 的 `moyuFollowYieldedRef` / `locateLiveParagraph`；`tests/client/tts/tts-follow.test.ts`；`tests/client/moyu/moyu-stage.test.tsx`；`docs/ui-spec.md` 的听书跟随段；`ADR-0084` / `ADR-0096` / `ADR-0101` / `ADR-0114`。