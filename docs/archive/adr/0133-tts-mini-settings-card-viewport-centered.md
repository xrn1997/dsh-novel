# 迷你浮窗的设置卡改为宿主视口居中，不再跟随浮窗翻转

Status: accepted

设置卡贴着浮窗开，卡片位置会随浮窗拖动、缩放与贴边一起变；用户明确要它不跟浮窗走。决定：全局迷你浮窗的设置主视图与演员表共用一张卡，渲染成浮窗 dock 的兄弟固定层，宿主视口居中，不再按上方余量翻转；浮窗本体的位置与尺寸规则不动。

## 决定

- **卡片脱离 dock 的变换根**：`src/client/tts/TtsMiniBar.tsx` 在 dock 之后渲染 `.novel-tts-mini-card-layer`（`position: fixed; inset: 0` 的居中层），设置卡住其中。dock 自己带 `transform: translate(-50%,-50%)`，fixed 后代会被拉回块内，所以卡片不能留在 dock 里，也不能只把 `.novel-tts-panel` 改成 fixed。
- **视口居中，不跟浮窗**：卡片不随浮窗拖动、缩放、贴边或视口变化重排；上方放不下也不再翻到下方。`mini-bar-state.ts` 的 `miniBarPopoverFlip` / `miniBarPopoverRoom` / `popoverPlacement` 与 `--novel-tts-popover-room` 值槽一并退役。
- **仍是非模态卡**：层只做居中（`pointer-events: none`），卡片自己 `pointer-events: auto`；不加遮罩，键盘与焦点继续走 `ui/dialog.tsx` 的 `useDialogContract`，Esc / 返回逐层退、关闭钮收整张卡（`ADR-0037` 的层序不变）。
- **只覆盖全局迷你浮窗**：阅读器听书条与摸鱼控制器的设置卡继续贴各自承载面，不改。

## 边界

- 浮窗本体的自由落位、吸附、尺寸与窗控带可达区规则不变（`ADR-0100` 的其余决定、`ADR-0080`）。
- 居中只解决「卡片跟着浮窗走」的体感，不承诺不遮挡正文或浮窗自身；卡片宽度仍 388px，高度上限放宽到 80vh，内容多时卡内滚动。
- 演员表视图沿用「整卡不滚、只滚角色列表」的布局（`scrollBody=false`）。

## 被否方案

- **只把 `.novel-tts-panel` 改 `position: fixed`**：dock 的 transform 是 fixed 后代的包含块，卡片仍在 dock 里找坐标，居中是假的。
- **保留上方优先、下方真更大才翻**：卡片仍与浮窗绑定，用户要的正是解绑。
- **用 React portal 挂到 body**：平台模块表没有 `react-dom`，拿不到 `createPortal`。
- **阅读器条与摸鱼台一起居中**：这两处的卡片贴着正在操作的条 / 控制卡，位置关系可读，无需改。

## 后果

- 迷你浮窗的设置卡位置与浮窗解耦：拖动、缩放、贴边不再触发卡片重排。
- `data-flip`、`--novel-tts-popover-room`、弹层余量与翻转用例退役；测试改为断言卡片宿主层是 dock 的兄弟、挪浮窗不换宿主层。
- 桌面版可达区检查只再覆盖浮窗本体，不再覆盖设置卡（它居中，不受窗控带影响）。

锚点：`src/client/tts/TtsMiniBar.tsx` 的 `.novel-tts-mini-card-layer` 与 `settingsOpen`；`src/client/tts/TtsSettings.tsx` 的 `TtsSettingsPanel` / `scrollBody`；`src/client/styles/tts.ts` 的 `.novel-tts-mini-card-layer`；`tests/client/tts/tts-mini.test.tsx`；`docs/ui-spec.md` §3.6；`ADR-0037`、`ADR-0080`、`ADR-0100`（决定5 由本篇收窄）。