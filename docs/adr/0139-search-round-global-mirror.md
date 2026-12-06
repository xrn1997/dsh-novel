# 搜索轮次升成全局镜像：在跑的那一格归常驻泳道，终态的那一格归书架条

Status: accepted

聚合搜索一整轮跑在 Node 半，可观察它的现场过去只活在搜索页里，而搜索页是 `route` 里的沉浸流——没有 tab、没有 URL。退出之后，插件界面里没有任何一处知道还有一轮在跑，于是既回不去（书架头的搜索框只会**提交新一轮**，服务端单槽，新提交即替换旧轮，「回去」被实现成「重打一遍、已搜出的结果作废」），也停不掉（停止钮只在页面内、只在跑的时候渲染）。现在把这轮的读数升成全局镜像 `client/search/search-surface.ts` 的 `searchSurface`：轮询单实例住常驻状态层（与写槽那一路并列，两条槽各一路轮询，`ADR-0018` 的分槽不变），视图环内只读镜像。呈现一格一个家——**在跑**归常驻泳道 `SearchLane`（宿主任何界面都看得见、停得掉，站在搜索页时不摆：那一页自己就是现场），**终态**归书架头的 `SearchRoundBar`（回到本轮 + 关闭，关闭按轮次 id 认，换一轮就重新出现）。镜像只装元数据（id / 关键词 / phase / cancelled / done / total）：整轮分组与游标仍归 `client/search/search-job.ts`，读面带 `since` 游标，增量在服务端就切掉了。被否决：只补书架条（宿主切到别的面板就什么都看不到，停止仍无门）；把搜索做成第五个 tab（它是配返回键的沉浸流，且面板切走照样看不见）；常驻层也摆终态（一次搜索会在屏上留两块同义读数，还要留到保留期结束）；退出搜索页即停（退出不是停止，`ADR-0018` 仍成立——变的只是离开之后还看得见、停得掉）。

## 边界

- **镜像不持真相**：它只是「此刻服务端当前槽」的投影，`null` 就是没有那一轮（从未搜过 / 已被新一轮顶掉 / 过了保留期）。读面抖动只置 `stale`，保留最后一帧并如实标出来，不据一次抖动宣布任务没了。
- **停止的语义不在这里**：`cancel` 仍归 Node 半 `services/sources/search-job.ts`（立即结算终态、已搜出的命中一律保留）；界面这一侧只发那一条既有路由。
- **关闭不是删除**：`dismissed` 记的是轮次 id，提示不再摆而服务端那一轮照旧可回看。

## 代价

常驻层多一路轮询（本地 `/novel-api`，按游标只取元数据）：有轮次在跑时按 1 秒节拍，空闲 / 终态退避到 `SEARCH_IDLE_POLL_MS`（10 秒），并在提交与停止时由 `refreshSearchSurface` 立刻唤醒。换来的是「离开界面」与「任务在跑」彻底解耦：宿主任何界面上都读得到、停得掉。

锚点：`src/client/search/search-surface.ts`（`searchSurface` / `useSearchSurface` / `useSearchPolling` / `createSearchRoundReader` / `dismissSearchRound` / `cancelSearchRound` / `SEARCH_IDLE_POLL_MS`）；`src/client/search/views/SearchLane.tsx`；`src/client/search/views/SearchRoundBar.tsx`；`src/client/app/views/NovelStatusOverlay.tsx`；`src/client/sources/views/SettingsStatusBar.tsx` 的 `children` 插槽；`src/client/shelf/views/ShelfView.tsx`；`src/services/sources/search-job.ts` 的 `cancel` / `snapshot`；`tests/client/search/search-surface.test.tsx`、`tests/client/app/status-overlay.test.tsx`、`tests/client/shelf/shelf-search-round.test.tsx`；`docs/ui-spec.md` §3.1 与 §3.4；`CONTEXT.md`「搜索轮次镜像」。