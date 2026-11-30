# 阅读位置探针与几何住 reader，听书侧只消费

Status: accepted

`tts/reading-position.ts` 同时装探针槽、DOM→位置几何与 reader 段判据的再导出；`reader-binding` / `ReaderView` 为了几何反向 import 听书，`MoyuStage` 也经它拿段判据。ADR-0094 只搬走了判据，几何与槽仍留在听书侧。决定：探针槽与几何都归 reader，tts 只 import 读口。

## 决定

1. 探针槽 `ReadingPosition` / `ReadingProbe` / `setReadingProbe` / `readingProbeNow` 住 `client/reader/reading-probe.ts`。
2. `readingPositionAt` 并进 `client/reader/reader-geometry.ts`；它只消费 `viewport-top.ts` 的 `crossedIndex` / `spanRelativeTo`。
3. `tts/listen-session.ts` 从 reader 读 `readingProbeNow`；`reader-binding` / `ReaderView` 向 reader 的槽注册；`MoyuStage` 直接 import `reader-paragraph` 的 `paragraphSlotOf`。
4. 旧的再导出删除；测试按源码镜像改到 `tests/client/reader/` 的 import（文件本身已在该目录）。

## 边界

- 只搬归属，不改探针的挂载 / 注销时机与「量不到返 null」语义。
- 不把探针注册做成新服务或全局事件总线；仍是模块级槽，生产只有一个读者（播放层）。
- 听书仍拥有「什么时候读探针」（起播 / 定位）；reader 只回答「此刻在哪」。

## 被否方案

- **保留 `tts/reading-position.ts` 作再导出**：阅读器继续反向依赖听书，测试镜像也继续错位。
- **把探针槽留在 tts，只搬几何**：reader 为了注册仍 import 听书；依赖方向只修一半。
- **把 `readingPositionAt` 放进 `viewport-top.ts`**：`viewport-top` 是纯判据，DOM 块矩形与 `data-pidx` 的读取属于几何实现。

## 后果

- reader 的几何 / 绑定 / 会话层不再 import 听书（`ReaderView` 的视图接线仍 import 播放层与条）；tts 对 reader 的依赖只剩播放层读探针与 `progress` / `viewport-top` 读口。
- 几何测试与实现同住 `reader`；`tts-bar.test` 保留「播放层读探针」的接线断言（几何用例仍并存，作为跨层回归）。
- `chapter-geometry` 的消费点（`progress` / `reader-geometry` / `readingPositionAt`）仍在同一判据上，ADR-0106 不变。

锚点：`src/client/reader/reading-probe.ts` 的 `ReadingPosition` / `ReadingProbe` / `setReadingProbe` / `readingProbeNow`；`src/client/reader/reader-geometry.ts` 的 `readingPositionAt`；`src/client/reader/reader-binding.ts`；`src/client/reader/views/ReaderView.tsx`；`src/client/tts/listen-session.ts` 的 `readingProbeNow`；`src/client/moyu/views/MoyuStage.tsx`；`tests/client/reader/viewport-top.test.ts`；`tests/client/tts/tts-bar.test.tsx`；`ADR-0094` / `ADR-0106`。