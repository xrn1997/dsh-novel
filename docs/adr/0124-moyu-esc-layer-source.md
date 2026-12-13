# 摸鱼舞台的 Esc 层源派生与窄 props

Status: accepted

`MoyuStage` 在 Esc 处理处手拼 `escLayerOf({ menuOpen: menu || ctx || composer, detailOpen: trajSelected && tab==='trajectory', previewOpen: dockOpen && tab!=='files', … })`，同一组判据在 `uiRef` 里还维护一份派生镜像；props 又要求整个 `ReaderSession` / `ReaderScene`，测试只能用 `as unknown as` 绕过。决定：层源只写一次、派生一次；props 只收舞台真正调用的动词。

## 决定

1. 新增 `MoyuLayerSource`：菜单、右键、快速打开、详情选中、当前 tab、文件坞与 tab、搜索框与词——全部是原始开关。
2. `deriveMoyuEscState(source, composerOpen)` 是派生「哪一层开着」的唯一实现；`escLayerOf` 仍是纯层序表。`uiRef` 是层源的唯一写口，Esc 不在调用点手算 `detailOpen` / `previewOpen`。
3. 宿主 composer 浮层仍由子组件回调提供（它不随舞台重渲），作为派生的第二个入参折入，不再单独拼 `menuOpen`。
4. `MoyuStageProps.session` 收 `Pick<ReaderSession, 'requestJump'>`，`scene` 收 `Pick<ReaderScene, 'exitToShelf' | 'toggle'>`；测试直接给动词，不再整对象强转。
5. 这是 `ADR-0114` 推迟的拆分的**第一刀**：只收 Esc 与 props，不改舞台其余结构。

## 边界

- Esc 层序与双击停止的语义不变（`ADR-0110` / `ADR-0115`）；只换派生的住址。
- 不拆 `MoyuStage` 的正文/文件坞/工作区草稿；完整拆分仍留给后续。
- `uiRef` 仍是运行现场 ref（Space / 方向键读 `streaming` / `sceneState`），不是新的状态源。
- 收窄 `ADR-0107` 的决定 5：Esc 层序由舞台经 `useDialogContract` 只认领一层，层内菜单 / 搜索 / 弹层各自挂局部 `keydown`（原为 `claimKeyLayer` 统一认领）。

## 被否方案

- **保留调用点手拼**：每加一层要改状态、`uiRef`、调用点三处，漏一处就是层级错。
- **把 composer 回调也提升成 state**：子组件浮层的开合不触达舞台重渲，提升会把整棵舞台拖进高频重渲。
- **继续用整对象 props**：舞台可调用面被放大成「什么都能做」，测试也失去「只调这些动词」的约束。

## 后果

- 加 Esc 层只改 `MoyuLayerSource`、`deriveMoyuEscState` 与 `uiRef` 字面；调用点不动。
- 测试可用 `deriveMoyuEscState` 直接钉菜单/详情/预览/composer 的归层。
- 舞台对会话与场景的依赖变成两条窄接口；后续拆文件时有现成的依赖清单。

锚点：层源与层序 `src/client/moyu/stage-chrome.ts` 的 `MoyuLayerSource` / `deriveMoyuEscState` / `MoyuEscState` / `escLayerOf`（`views/MoyuStage.tsx` 同名 re-export）；舞台壳 `src/client/moyu/views/MoyuStage.tsx` 的 `MoyuStageProps` / `uiRef` / `handleStageEsc`；`tests/client/moyu/moyu-stage.test.tsx`；`tests/browser/moyu-stage-layout.test.tsx`；`ADR-0110` / `ADR-0114` / `ADR-0115`。
