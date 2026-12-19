# 技能加载状态以会话日志为唯一事实源并核验技能来源

Status: accepted

按需档此前用内存 `WeakSet` 记录技能加载，并靠上一份 request header 兜底恢复，重启或切档会失真；现在从会话日志重建与观察加载状态，技能改带插件前缀名并核验渲染正文的来源标记。

## 决定

1. **技能身份**：内嵌 runtime skill 改名为 `dshnovel-reading`（kebab-case 合法，带 `dshnovel` 插件前缀），注册时显式写 `provider: 'dsh-novel'`，正文包含固定 `NOVEL_TOOL_SKILL_MARKER`；描述、正文指令中的 `/dshnovel-reading` 与文档同步更新。
2. **会话日志是唯一事实源**：一个会话「已加载本插件技能」由日志事件定义——成功的 `skill` 工具调用（原生 `tool/call` + 非错 `tool/result`，或 PTC 内嵌调用的非错 `tool/ptc-dispatch`；参数 `name` 为 `dshnovel-reading`）或 `user/message` 的 `skill-invocation`；两种情况都要求渲染后的 `<skill_content name="dshnovel-reading">` 文本同时含 `provider "dsh-novel"` 与正文标记，避免同名项目 skill 遮住运行时技能后误放行。
3. **内存只做可重建缓存**：`installExposure` 以会话对象为键缓存 `{ loaded, scanned, pending }`；`hydrate` 通过 `session.readEvents()` 扫描历史日志（旧宿主退回 `snapshotEvents` / `eventAt`），新宿主投递面在给既有 agent 定可见集前等待 `hydrate`，`agent/created` 也先恢复再定值；实时更新来自 `session/event` 观察。水合只在 `on-demand` 且技能正常挂载时运行，关闭 / 常驻 / 退化常驻不扫日志；扫描过一次（含未加载结论）不重扫。技能服务挂载 / 卸载与档位热更仍保持原有退化和通知语义。
4. **移除 request header 兜底**：技能加载记录本身存在于会话日志并可跨恢复 / fork 传播，不再用「上一份请求头声明过 `dshnovel_`」代替加载事实；`always → on-demand` 后未加载过技能的老会话会收起工具，要立即全停用选 `off`。

## 边界

- 三档暴露语义、技能在场按档位挂摘、宿主 `skills` 缺席退化为常驻均不变；投递仍按宿主代际分叉（`ADR-0163`）。
- 只按日志里的本插件渲染标记认来源，不把同名的项目 / 用户技能当作已加载。
- 插件卸载后不清理宿主会话日志；重新挂载时按同一日志重建。

## 被否方案

- **继续用内存打标 + request header 兜底**：重启丢失刚加载的状态，`always → on-demand` 老会话仍可见，且同名技能会误触发。
- **只按 skill 名认来源**：宿主技能按名字合并且项目技能优先，同名项目 skill 会遮住插件技能并误放行工具。
- **每次 `visible` 同步扫日志**：阻塞 step 准备且依赖已标记废弃的同步读；改为按需水合与事件缓存。
- **保留 header 兜底作额外放行**：与「会话日志唯一事实源」冲突，也使开关无法如实撤下旧会话的可见性。

## 后果

- 重启、恢复或 fork 后只要有本插件技能的加载日志，下一步仍能看见已授权工具；没有加载记录的会话在按需档保持隐藏。
- 同名项目 skill 不会获得 `dshnovel_` 工具；升级后旧会话若只见旧技能名，需要重新加载 `dshnovel-reading`。
- 测试用会话日志假体验证水合、三种读法兼容、同名遮蔽与通知时机。

锚点：`packages/server/src/tools/exposure.ts` 的 `NOVEL_TOOL_SKILL` / `NOVEL_TOOL_SKILL_MARKER` / `NOVEL_TOOL_SKILL_PROVIDER` / `installExposure` / `hydrate`；`packages/server/src/tools/agent-surface.ts` 的 `installAgentToolSurface`；`packages/plugin/src/index.ts` 的 `apply`；`tests/server/tools/exposure.test.ts`；`tests/plugin/index.test.ts`；ADR-0144；ADR-0163。
