# 摸鱼输入框提前绑定宿主会话草稿，用宿主输入管线消除附件与命令残缺

Status: accepted

摸鱼输入框此前在发送时才创建宿主会话，`+` 仅是阅读动作菜单，附件链路还把 attachments 写死为空数组，导致从摸鱼创建的会话天生缺少宿主新会话的输入能力。决定：**进入摸鱼后提前连接并 retain 一枚目标工作区的空白宿主会话，摸鱼输入框复用宿主的草稿、附件、命令与引用管线；发送成功后只导航到同一枚会话。**

## 决定

1. **隐藏会话租约**：`uiWorkspace.connectWorkspace` 创建/复用空白会话但不导航，`sessions.retain` 取得独立引用并等待 `ready`；离开摸鱼模式不释放，发送成功、插件收口、必需服务退场或工作区失效时释放。目标空白会话已有非空草稿或附件时拒绝接管，提供打开宿主会话的入口。
2. **宿主输入管线是唯一主人**：文字、附件 id、phase、claim 与引用 occurrence 都读 `conversation.input`；附件经 `conversation.createDrafts` 注册后挂入当前草稿，上传、序列化、提交与失败保留归宿主。附件-only 草稿可发送。
3. **chip 安全编辑**：textarea 显示 clipboard 投影；普通键入通过公开 scoped event `slash/input-insert-text` 做 revision-guarded 差量替换。引用与开头命令 chip 在 detect 投影中各占一个 U+FFFC，插件薄适配层负责坐标映射；只切入 chip 内部的编辑被拒绝，整枚 chip 可删除或替换。
4. **命令与 popup 复用宿主控制器**：`+` 打开宿主 `command` source，`/` 与 `@` 使用宿主输入触发器；菜单与 popup 由插件自绘，数据、选择、风险确认和错误状态读宿主公开控制器。宿主在没有原生 InputBar 时不会列出 `/file`，因此插件在自有分区补“文件”行，后续仍走 `createDrafts` + `addAttachments`，不重复注册 `/file`。
5. **命令不自动导航**：popup 选择与即时命令完成后留在摸鱼输入框；只有用户提交消息且宿主清空草稿后才 `openSession` 到精确会话。即时命令结果需要查看时提供非阻塞的打开入口。
6. **提交与竞态收口**：绑定本身使用 generation/AbortController，重绑、释放或 dispose 会使在途连接与 ready 失效并收掉已取得的引用。提交前依次应用显式预设、权限与模型；观察 phase 离开 plain 再回到 plain，草稿与附件清空才判定接收。宿主接收后导航失败时保留 accepted/session-id 状态与持久打开入口；工作区换代、服务退场和插件 dispose 抑制迟到导航；失败不丢草稿或附件。

## 边界

- 不嵌入宿主 `InputBar` / `ConversationContent`，不 import 宿主 client 值包，不读取 package-private 的 `InputHub` / `SessionInputShell`。
- 不实现第二套附件上传、命令目录、popup 业务或队列状态机。
- 不做语音输入、目录拖拽、跨刷新草稿持久化；不修改 Node 半或 `/novel-api`。
- 有内容时禁止跨工作区切换，避免把浏览器侧附件迁到错误 owner。
- 小说专属动作保留在 `+` 的自有分区，不注册成宿主全局命令。

## 被否方案

- **发送时再建会话**：无法在发送前挂载宿主浏览器侧附件，命令 source 与 popup 也没有可用会话，正是本次要消除的残缺来源。
- **点 `+` 直接打开原生新会话**：能力最一致，但用户离开摸鱼界面，且需要额外移交草稿。
- **插件自建命令与附件菜单**：会复制宿主目录、上传与错误语义，随宿主升级持续漂移。

## 后果

- `src/client/moyu/draft.ts` 成为工作区会话草稿与提交编排的唯一主人；`src/client/moyu/host.ts` 只持宿主公开服务窄口。
- `src/client/moyu/input.ts` 负责 clipboard/detect 坐标与 popup 过滤；`src/client/moyu/views/moyu-command-menu.tsx` 负责宿主命令与 popup 的薄呈现。
- 摸鱼输入卡新增附件条、连接/冲突状态与宿主打开入口；工作区选择在有内容时锁定。
- 旧 `launchMoyuWorkspaceSession` 路径删除，`ADR-0108` 的核心裁决由本篇取代。

锚点：`src/client/moyu/draft.ts` 的 `MoyuDraftSnapshot` / `bindMoyuDraft` / `setMoyuDraftText` / `addMoyuDraftFiles` / `submitMoyuDraft` / `watchMoyuDraftLifecycle`；`src/client/moyu/input.ts` 的 `clipboardEditBetween` / `clipboardSpanToDetect`；`src/client/moyu/tokens.ts` 的 `moyuDraftTokens` / `moyuDraftSegments` / `scanMoyuPlainTokens`；`src/client/moyu/views/moyu-command-menu.tsx` 的 `MoyuCommandMenu`；`tests/client/moyu/moyu-draft.test.ts`；`tests/client/moyu/moyu-input.test.ts`；`tests/client/moyu/moyu-tokens.test.ts`；`tests/client/moyu/moyu-command-menu.test.tsx`；`tests/client/moyu/moyu-stage.test.tsx`；`ADR-0108`、`ADR-0109`、`ADR-0110`。
