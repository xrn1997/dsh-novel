# 摸鱼输入框做工作区新建会话发射台：选工作区定目标，发送即开会话并投递，后续全归宿主

Status: superseded by 0112

摸鱼模式的输入框长得像 DSH 新建会话页，此前却把 Enter 锁成「进下一章」并把工作区 chip 做成「点一下就切走」的只读镜像入口——既与用户对输入框的直觉预期相悖，又逼着插件维护一套宿主 `ChatSnapshot` 只读镜像与长持引用。决定：**输入框做「工作区新建会话发射台」**——选工作区只记录目标不切屏；输入内容按 Enter 或发送即打开该工作区的宿主会话、带到前台并立即递交首条消息，随后清空草稿并彻底交接给宿主。阅读翻章与输入框彻底解绑，插件侧不再维护只读镜像或任务队列。

## 决定

1. **工作区选择器只定目标、不切屏**：数据面仍订阅宿主 `workspaces.list`，选择持久化到 localStorage；样式按宿主新建会话（Hero）形态放在输入卡上方。点选工作区只更新发射目标（`bindMoyuWorkspace`），不立刻触发页面跳转。
2. **发送＝开会话 + 递交首条消息 + 撒手**：`launchMoyuWorkspaceSession` 先调 `uiWorkspace.openWorkspace` 建/复用目标工作区的空白会话并带到前台（通过 `beforeOpen` 取到会话 id），随即把首条消息交由宿主会话处理——优先走 `conversation.input.for(actx)`（原生支持斜杠指令与本地 echo），缺席时回退 `sessions.binding(id).session`（`/` 先走 `command`，其余走 `beginSubmission` + `prompt`）。递交完成后即清空草稿，后续审批、排队、撤销与流式输出全归宿主原生会话界面，插件不长持会话引用（不再 `sessions.retain`）、不做只读镜像。
3. **误发防线与失败保留**：空输入按 Enter 或点击发送什么都不做（既不发空消息也不翻章）；未选工作区时提交只弹出工作区菜单并提示选择、保留草稿；`uiWorkspace` / `sessions` 缺席时前置拒绝（不先切屏后失败），任何一步失败都留 Toast 并完整保留草稿。
4. **阅读翻章与输入框解耦**：输入框键入 `/` 与 `@` 不再自动劫持弹阅读菜单（保证真工作区斜杠指令与 `@path` 引用畅通）；翻章通过右侧文件树点击（`ADR-0110`）、最新一章轮尾「下一章」按钮及非输入/非分隔条焦点下的 `ArrowLeft` / `ArrowRight` 快捷键完成；`+` 添加菜单保留文档预览、章节跳转、阅读快捷指令与「引用当前章节到输入框」（向草稿插入当前书名与章号以便调用 `dshnovel_*` 工具）；三项发射参数留在输入卡，阅读呈现偏好仍在顶栏 `⋯` 菜单。
5. **缺席即隐藏并锁定输入**：`workspaces.list`、`uiWorkspace.openWorkspace` 或 `sessions` 任一缺席时隐藏工作区选择行、禁用输入框与发送钮，其余纯阅读功能照常工作。
6. **三项宿主新会话参数照搬**：输入框照搬宿主新会话输入框的三项参数控件——Agent 预设（模式）、访问模式（权限预设）、模型（含推理等级：菜单下半段列该模型声明的档位，选定随发射送达）——目录只读宿主公开面（`remote.agentPresets` / `remote.permissionPresets` / `remote.models`（旧宿主回退 `remote.session.modelCatalog`；模型选择归 `remote.session`）），任一目录缺席或读失败时对应控件隐藏。用户显式选过的值随发射携带：预设经 `openWorkspace` 的 `agentPreset` 选项在建/复用会话时送达；访问模式与模型在首条消息之前分别经宿主 `/permission <preset>` 指令与 `remote.session.selectModel` 应用（模型携带所选推理档），任一步失败即不递交并保留草稿；完全权限与自动审查先过显式风险确认。缺省＝沿用宿主缺省，发射成功后选择回到缺省。

## 边界

- `ADR-0110` 的「不改 Node 半、不新增 wire 路由、舞台只覆盖插件主内容区」不变。
- 插件不长持宿主会话引用、不轮询或镜像宿主轮次、不在插件侧自建任务队列 / 撤销 / 审批界面。
- 发射参数只服务下一次发射：不持久化、不订阅目标会话的实时投影，也不覆盖目标空白会话已有的状态（未显式选择的参数一律不写入）。
- 章进度、正文投影、听书与文件坞语义不变；工作区发射动作不写阅读进度。
- 「浏览更多插件」只到 Plugins 面板 installed 列表；Discover tab 没有公开的直达动词。

## 被否方案

- **只做入口不代发 + 只读镜像**（前案）：输入框占着真发送位却只能翻页，违背用户直觉；而且为了在小说流里看真会话进度还要长持 `sessions.retain` 并维护 `ChatSnapshot` 运行时降级投影。
- **直接嵌入宿主 `conversation.content` 工厂组件**：受 `ADR-0021` / `tsdown.config.ts` 纯度门限制不能 `require` 宿主 client 包，且宿主 `conversation.content` 把 `HeroShell` 大标语与对话区绑在一起，其 `selectWorkspace` 硬编码立即 `openWorkspace` 切屏，无法在摸鱼界面内先选工作区再写消息。
- **在插件内做成活跃会话持续聊天窗（`composer` 形态）**：需要持续承担流式渲染、队列、附件、审批与模型切换等重状态；改为「新建会话发射台」，发射即交接给宿主原生界面，既真能干活又把复杂度零成本交回宿主。

## 后果

- 移除 `moyu-mirror.ts`、`declare module` `moyuStage` 引用标记与舞台内的镜像渲染/交错排序逻辑。
- `moyu-host.ts` 的 `openMoyuWorkspaceSession` 与 `conversationBindingOf` 退场，由 `launchMoyuWorkspaceSession` 取代，并新增可选注入面 `conversation`（`Pick<IConversation, 'input'>`）。
- 类型面只借不依赖见 `ADR-0109`；宿主服务读法只走 `ctx.get`（`tests/client/host-inject-guard.test.ts`）。

锚点：`src/client/moyu/host.ts` 的 `MoyuHostPort` / `moyuHostPortOf` / `moyuHostStore`；现行租约与提交编排住 `src/client/moyu/draft.ts` 的 `bindMoyuDraft` / `submitMoyuDraft`（`ADR-0112` 取代本篇的发射路径）；`src/client/moyu/views/MoyuStage.tsx` 的 `selectWorkspace` / `submitComposer` / `insertCurrentChapterRef`；`tests/client/moyu/moyu-host.test.ts`；`tests/client/moyu/moyu-stage.test.tsx`；`tests/client/host-inject-guard.test.ts`；`ADR-0110`、`ADR-0109`。
