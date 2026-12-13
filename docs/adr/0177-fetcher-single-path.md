# 抓取双路径收敛为单一 `fetchPageWithPolicy`

Status: accepted

`services/http/fetcher.ts` 长期有 `fetchTrustedPage` 与 `fetchSourcePage` 两份请求循环：超时、cookie、重试、失败分类、错误映射各写一遍。决定：合成一个 `fetchPageWithPolicy(url, init, policy)`，`policy.mode` 只切换**必须不同**的两处——trusted 的 undici 默认重定向与每 attempt 超时 vs source 的逐跳手动重定向、逐跳目的地判据与整链 deadline。

## 背景

- 两条路径的重复面包括：AbortController/超时竞速、Content-Length 剥离、Cookie 头注入、`isFailedResponse` 重试、`FetchError` 状态与网络/超时分类、`finishPage` 收尾。任何一处修 bug 都要改两遍，`readBodyLimited` 与 deadline 的配合也只在 source 一侧演化。
- 两者确有语义差异：trusted 走 undici 自动重定向（不逐跳判据）、每次 attempt 独立超时、任意方法可重试；source 必须逐跳判据、整链一个 deadline、只对幂等 GET/HEAD 重试，并在跨站/降级时剥头。
- `tests/server/services/http` 已覆盖 manual/noFollow/allowError、重试、超时、cookie、逐跳重定向与大小上限，可作为收敛回归门。

## 决定

1. **单一循环**：`fetchPageWithPolicy` 内以 `trusted` 布尔分支保留上述差异；Cookie 注入、失败判定、重试计数、`finishPage` 与读体共用。
2. **超时语义保持**：trusted 每次重试重新 `startAttempt()`（新 controller + 新定时器）；source 只 `startAttempt()` 一次，整条重定向链共用 `deadline`。
3. **重定向语义保持**：trusted 仅在 `manual`/`noFollow` 下传 `redirect: 'manual'`，否则交给 undici；source 恒 `manual` 并执行 `MAX_REDIRECTS`、同站/降级剥头与 301/302/303 改写方法体。
4. **重试语义保持**：trusted 任意方法可重试状态失败；source 只对 GET/HEAD 重试；`allowError` 仍把错误页交给 loginCheckJs。
5. **错误映射保持**：外部取消优先；trusted 的 AbortError 归「超时」，source 归「请求已取消」；无 status 的网络错不重试。

## 边界

- `Fetcher.fetchPage` 的 egress 必填与 `sourceRequest` 的 `egressFor` 不变；`finishPage` 仍是唯一响应收尾。
- 不改变任何头卫生（`stripContentLength` / `stripSensitiveHeaders` / `withoutBodyHeaders`）与 `scopedHeaders` 语义。
- 回归门：`tests/server/services/http/fetcher.test.ts`、`tests/server/services/http/egress.test.ts`、`tests/server/services/sources/*`。

## 被否方案

- **让 trusted 也走逐跳手动重定向**：会改变 trusted 的剥头/DNS 语义，且给订阅导入引入不必要的目的地判据。
- **让 source 走 undici 自动重定向**：失去逐跳目的地判据与跨站剥头，直接违反 `ADR-0170`。
- **保留两份循环只抽公共小函数**：`finishPage` 已经抽过，重复的仍是控制流本身。

锚点：`packages/server/src/services/http/fetcher.ts` 的 `fetchPageWithPolicy`；`tests/server/services/http/`；`ADR-0170`。
