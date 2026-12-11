# 阅读位置只有一个出口：三种阅读方式各写量法，消费者不认模式

Status: accepted

三种阅读方式各自回答「此刻在哪」：滚动量章节块、翻页量页内首段、摸鱼干脆不回答；消费方还按模式挑读法，同一个问题因此长出三份答案（摸鱼的「从阅读位置起播」只能退回播放层记着的那一章）。决定：阅读位置**只有一个对外出口**——`reading-probe.ts` 的槽，内容是章号 + 章内段号；各模式只写自己的量法、注册点统一在 `ReaderView`；所有消费者读同一枚，不认模式。

## 决定

1. **一个出口**：`ReadingPosition` = 章号 + 章内段号（0 基）；量不到返 `null`（不是「0 段」）。读写口仍住 `client/reader/reading-probe.ts`，听书侧只 import 读口、不反向依赖。
2. **量法归各模式，注册点归一处**：滚动 = `reader-binding` 按章节块量；翻页 = `BookStage` 交页内首段；摸鱼 = `MoyuStage` 交舞台滚动区那段（判据仍走 `viewport-top.ts` 的 `crossedIndex` / `spanRelativeTo`，不另立第二份）。三种量法都由 `ReaderView` 注册进槽——舞台只把量法交出来（`probePositionRef`，与翻页的 `probeParagraphRef` 同形），不自己注册，槽的挂载 / 注销时机仍只有一个家。
3. **消费者不按模式分支**：听书的 `startFromReadingPosition` 解析链不变（显式目标 → 探针 → 当前章 → 书架 progress）；`ReaderSession.subscribePrefs` 的模式切换锚点一律读探针——取消「旧模式不是 moyu 才采」的例外，进入与切出摸鱼都按探针采段。
4. **显式位置优先于状态推断**：`startFromReadingPosition` 里调用方给的「当前章」压过播放层记着的那一章；探针量不到时（正文未落版、舞台停在轨迹页）也不把人送回旧章。

## 边界

- 各模式的 DOM 载体与几何仍归各自视图 / 几何模块；本决定只统一出口与消费者，不搬测量实现。
- 落盘口径不变：摸鱼内部滚动不写阅读进度（`ADR-0107` 决定 3）；模式切换锚点的「取走即清、章号不符不消费」不变。
- 不把量法收进会话：会话不认识三种 DOM 载体，收进去会让纯文本测试编不动。

## 被否方案

- **让每个调用点按模式补参数**：曾经这么修过一次（摸鱼调用点补章号），消费者因此长出模式分支，漏一处就把人送到旧章。
- **给摸鱼只保留章级位置**：同一个「从阅读位置起播」在三种模式里语义不同，用户按模式得到两个答案。
- **把三种量法收进会话**：会话变成 DOM 知识的第二主人，与「几何归视图 / 会话只管时序」的分工相冲。

## 后果

- 摸鱼获得与另两种模式相同的段级位置：从阅读位置起播落到可见段，从摸鱼切出也带段锚（`ADR-0116` 的决定 1 / 2 / 4 的摸鱼例外退场）。
- 新增一种阅读方式只要交一枚量法即可接入起播 / 定位 / 切换锚，不必再改任何消费方。
- 位置口径仍只有 `viewport-top.ts` 一条判据：空档归下一项、非整数 `data-pidx` 不参与落点。

锚点：`src/client/reader/reading-probe.ts`；`src/client/reader/views/ReaderView.tsx` 的 `paragraphAt` / `moyuProbePositionRef`；`src/client/reader/reader-session.ts` 的 `subscribePrefs` / `takeModeAnchor` / `takeModeAnchorFor`；`src/client/reader/reader-binding.ts` 的 `setProbe`；`src/client/moyu/views/MoyuStage.tsx` 的 `measureReadingPosition` / `probePositionRef`；`src/client/moyu/geometry.ts` 的 `moyuReadingPositionAt`；`src/client/tts/listen-session.ts` 的 `startFromReadingPosition`；`tests/client/moyu/moyu-geometry.test.ts`；`tests/client/tts/tts-bar.test.tsx`；`tests/client/reader/reader-session.test.ts`；`ADR-0106` / `ADR-0115` / `ADR-0116` / `ADR-0119`。