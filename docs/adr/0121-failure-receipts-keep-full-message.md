# 书源失败回执保留完整 message，显示层自己截首行

Status: accepted

搜索面、发现面与探针各自把异常翻成 `{code, message}`：码表住在搜索面却服务三个面，message 有两种口径——搜索在第一个换行处截断，发现与探针保留完整多行。同一个失败源在结果页读一行、在发现泳道读全文。决定：回执只投影一次并保留全文，显示层按需截首行。

## 决定

1. `services/sources/failure.ts` 的 `searchErrorCodeOf` / `failureMessageOf` / `failureReceiptOf` 是 `unknown` → `{code, message}` 的唯一投影；message 不截断。
2. `searchErrorCodeOf` 从搜索面搬到本 module；搜索、发现、探针都从这里取码。
3. 客户端显示层用 `shared/message.ts` 的 `firstLineOf`（搜索结果失败行、书城失败行、通用错误横幅）；工具面 render 保留完整消息（段级定位是给 agent 的诊断）。
4. 数据层不再有第二套「取 message」写法；新增面只交 `failureReceiptOf(e)`。

## 边界

- 不改变错误到 HTTP 状态码的两分法（`api/wire.ts` / `ADR-0016`）；本决定只管书源失败回执的形状。
- 不把 `firstLineOf` 做进回执：显示截断是呈现决定，不是数据语义。
- 探针 / 搜索 / 发现各自的 verdict 与重试策略不变。

## 被否方案

- **在数据层截首行**：发现泳道与工具面会丢段级定位与脚本堆栈。
- **各面各写一份 `e instanceof Error ? e.message : String(e)`**：同一失败出现四种口径，且码表继续留在不认识搜索的面里。
- **统一截首行**：搜索面能对齐，但诊断信息永久丢失。

## 后果

- 三个面共用一份回执；`SearchGroup.error` / `ProbeResult.error` 的 message 可以带换行。
- 客户端三处显示按首行渲染；工具输出仍保留全文。
- 新增书源失败面不再需要自己拼码表或截消息。

锚点：`src/services/sources/failure.ts` 的 `searchErrorCodeOf` / `failureMessageOf` / `failureReceiptOf`；`src/shared/message.ts` 的 `firstLineOf`；`src/services/sources/search-face.ts`；`src/services/sources/explore.ts`；`src/services/sources/probe.ts`；`src/services/reading/reading.ts` 的 `searchOne`；`src/client/search/views/SearchView.tsx`；`src/client/shelf/views/CityBookSheet.tsx`；`src/client/ui/bits.tsx`；`tests/shared/message.test.ts`；`tests/services/sources/search-face.test.ts`；`tests/services/http/error-taxonomy.test.ts`；`ADR-0017`。
