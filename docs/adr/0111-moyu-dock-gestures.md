# 文件坞的 ＋ 与手势向真编辑器靠拢：快速打开、右键菜单与已打开分区

Status: accepted

摸鱼文件坞的 ＋ 此前直接新开 README 预览，文件行与标签也没有右键 / 中键手势——一个习惯真编辑器的旁观者，第一下点 ＋ 就会看到「标签条 ＋ 开 README」这种不合常理的动作。决定：把 ＋ 改成打开菜单（快速打开 / README / 当前章），补齐右键、中键、「已打开」分区与文件头动作，并加一层根目录布景文件；每个动作都必须是真的（读数、跳章、预览、复制或折叠），不做按了没反应的装饰按钮。

## 决定

1. **＋＝打开菜单，第一项是快速打开**：快速打开面板贴坞宽落在标签条下方，名单＝README + 根目录布景文件 + 全部章节；输入同时匹配伪文件名与目录章名，↑↓ 选择、Enter 开预览、Esc 收起。它只复用预览 tab 与章节名册，不另建文件索引。
2. **文件行与标签补齐真编辑器手势**：文件行右键＝打开（跳章）/ 以预览打开 / 复制路径 / 在阅读器打开；预览 tab 右键＝关闭 / 关闭其他 / 复制路径，中键＝关该 tab。菜单面复用一个 `MoyuMenu`，右键菜单按光标落位（`moyuPointMenuPlacementOf`）并做窗口内裁切。
3. **「已打开」分区**：有预览 tab 时列在树上方（区块头可收起），行＝图标 + 文件名 + 悬停 ×；点击聚焦对应 tab，× 关该 tab。它是预览 tab 的另一种视图，不新增状态源。
4. **文件头补全部折叠与文件操作菜单**：全部折叠与目录行开合同一状态；文件操作菜单只放真实动作（全部折叠 / 全部展开、复制根路径）。
5. **根目录布景文件**：`.gitignore` / `CHANGELOG.md` / `package.json` / `tsconfig.json` 是静态假数据，只为伪装工程感；它们可走同一套预览 tab，但不进章节索引、不参与阅读进度与正文搜索。中文内容走文案表，JSON / 忽略名单这类结构文本留在 `src/client/moyu/project-files.ts`。
6. **不对章节行的主点击动刀**：点章节文件仍＝跳章（`ADR-0110`），「以预览打开」走右键 / ＋菜单 / 快速打开。

## 边界

- 不改 Node 半、不新增 wire 路由；布景文件是纯客户端常量。
- 不实现「新建文件 / 新建文件夹」这类没有真实落点的按钮：伪工作区里也没有可写的工作区，做了就是按了没反应。
- 快速打开不劫持 `/` 或 `@`，也不接受正文搜索；它只按文件与章名过滤。
- 舞台边界不变：仍只覆盖插件主内容区，不绘制或修改宿主侧栏。

## 被否方案

- **保留 ＋ 直接开 README**：动作本身没错，但与「标签条 ＋」的通用含义冲突；旁观者一点就露馅。
- **给目录行加新建文件 / 新建文件夹图标**：没有真实落点，按了没反应比没有按钮更可疑；留作纯装饰也违反本仓「不做假交互」的口径。
- **把快速打开做成完整命令面板**：会与宿主的命令面、插件的阅读指令重叠，也会诱使劫持 `/`、`@`；范围溢出一个文件坞能负责的边界。
- **布景文件接进章节索引**：章号、进度与正文搜索会出现第二份来源，读数的家被撕成两半。

## 后果

- 文件坞的状态面变宽：预览 tab 多了布景文件这一种，菜单多了 dockAdd / filesMore 与光标菜单，Esc 层序多了快速打开一层。
- 布景文件带来一小份静态文案与一个新的客户端模块；它们不触达服务端，也不写盘。
- 守护落在 `tests/client/moyu/moyu-stage.test.tsx`（快速打开、右键、中键、已打开、折叠、落位纯函数）与 ui-spec / CONTEXT 的现行描述。

锚点：`src/client/moyu/views/MoyuStage.tsx` 的 `openPreviewTab` / `previewTabIdOf` / `quickEntries` / `openQuickEntry` / `escLayerOf`；菜单与落位住 `src/client/moyu/views/moyu-menu.tsx` 的 `MoyuMenu` / `moyuPointMenuPlacementOf`；`src/client/moyu/project-files.ts` 的 `MOYU_PROJECT_FILES` / `moyuProjectFileContent`；`src/client/moyu/views/moyu-preview.tsx` 的 `MoyuPreviewPane`；`tests/client/moyu/moyu-stage.test.tsx`；`docs/ui-spec.md` §3.5；`CONTEXT.md` 的「文档预览 tab」/「摸鱼快速打开」/「布景文件」；`ADR-0110`。
