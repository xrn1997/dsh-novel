# 书源出站按调用方分策略：source 逐跳判目的地并钉 IP，trusted 只给用户配置的端点

Status: accepted

书源是不可信第三方代码，出站必须有一个**目的地判据**；但 TTS 音频/订阅是用户自己配置的端点（常在局域网），不能与书源共用一把「私网全拒」的刀。决定：`EgressMode` 分 `source` / `trusted`，策略绑定在源请求缝（`rawFetcherFor` / `webviewFor`），`source` 直连用 dispatcher 的 `connect.lookup` 钩子在建连瞬间校验并钉住 IP，代理模式只判字面量；`source` WebView 在 PR-1a 默认拒绝（`WebViewNotGrantedError`），不启动浏览器。

## 背景

`/novel-api` 的同源 fence 判的是「请求从哪来」，判不了「书源脚本让谁替它发请求」：`java.ajax` / `java.post` / `java.webView` 都从进程内 loopback 出站，`Origin`/`Referer` 缺席时 fence 放行，身份门对无凭据也放行。书源因此可以打本机 `/novel-api` 写接口。

同时，仓里只有一只 fetcher，TTS 与书源共用它（`reading.ts` 的 `create`）；把「私网全拒」放进 `fetchPage` 会连用户自建的 `192.168.x.x` TTS 一起封死。另一个反例是代理：代理目标由代理解析，本仓无法钉 IP；本地 DNS fail-closed 会误杀只有代理能通的站点与 fake-IP（`198.18/15`）。

WebView 还有一条独立侧门：`context.route` 只触发首跳，3xx 重定向跳不触发；且 `route.fetch({ maxRedirects: 0 })` + `route.fulfill` 不会改变文档 URL/origin（实测 `page.url()` 仍是原始地址）。因此 PR-1a 不假装能「跟随且正确」：默认拒绝 source WebView，授予模式另开 spike（浏览器协议层的响应阶段拦截或受控出站代理）。

## 决定

1. **策略分型**：`EgressPolicy = { mode: 'trusted' } | { mode: 'source', allowPrivate?, resolve? }`。`fetchPage` 必须显式拿到策略；两者都缺席即抛，不静默落 trusted。`TRUSTED_EGRESS` 是唯一合法 trusted 符号，分层门禁只许 `tts.ts` / `reading.ts` 引用。
2. **绑定在源请求缝**：`createSourceRequest` 的 `rawFetcherFor(source)` / `webviewFor(source)` 统一注入 `{ mode: 'source' }`；`engineFetch*` 不硬编码，`loginCheck`、`jsLib` 下载与六个引擎出口自动继承。
3. **直连钉 IP**：`Agent({ connect: { lookup } })` 的 `lookup` 在真正 TCP 建连时解析、逐条过 `classifyAddress`，把校验通过的 IP 交回 socket；DNS 失败 fail-closed。禁止「先 `assertEgressUrl`、再让 fetch 自己解析」——那中间有 rebinding 窗口。
4. **代理只判字面量**：代理 dispatcher 在场时只拒 `localhost`/`*.localhost`/字面量私网 IP；本地 DNS 失败**不** fail-closed（仅代理可达、fake-IP 都靠这条活）。代理侧解析是明确残余。
5. **逐跳重定向**：`source` 模式 `redirect: 'manual'`、≤5 跳；每跳重新 `assertEgressUrl`；301/302/303 把 POST 改 GET、丢 body/长度/类型头；每跳 `jar.absorb`；整条链一个 deadline 且连 `fetchImpl` 一起 race（注入的假 fetch 可能不听 signal）。
6. **头作用域**：`siteOf`（eTLD+1）+ `sameSiteForHeaders`（同站 + 同端口）；同站未降级保留全量头，`https→http` 只剥敏感头，跨站退回 `DEFAULT_HEADERS`（除非目标在 `extraAllowedSitesOf` 的显式字面端点里）。这是防误发，不是恶意源边界。
7. **WebView 默认拒绝**：`WebViewOptions.egress` 缺省 `{ mode: 'source' }`，在 `launch()` 之前抛 `WebViewNotGrantedError`，不启动浏览器、不发请求。授予模式与 LAN 授权位进 PR-1b。

## 边界

- 本裁决不覆盖 Cookie 脚本面（`ADR-0039` 的收窄归 PR-2）与 `/novel-api` 写授权（本轮不改；单开 ADR）。
- 代理模式关不掉 DNS rebinding；只有直连 + `lookup` 钉死能关。
- WebView 授予模式未落地；`route.fetch` + `fulfill` 的「假跟随」被本裁决明确排除。
- 测试注入 `fetchImpl` 且未给 `resolve` 时跳过 DNS 闸（字面量闸仍在）；生产路径永不注入 `fetchImpl`。

## 被否方案

- **全局 `fetchPage` 私网拦截**：TTS 与书源共用 fetcher，会封死用户自建 LAN TTS；书源 `baseUrl` 由源作者填写，按源字段放行等于把洞还回去。
- **两套 fetcher 实例**：CookieJar / dispatcher / sourceSession 生命周期重复，且 `reading.ts` 已断言 jar 同一实例。
- **预解析 + fetch 再解析**：直连有 rebinding TOCTOU。
- **顶层导航只判一次**：302 跳不在 `context.route` 里，计数会漏。
- **`route.fetch({ maxRedirects: 0 })` + `route.fulfill` 假跟随**：跨协议会抛，且 `page.url()`/文档 origin 仍是原始地址。
- **严格 origin 头作用域**：会把 `http→https`、`m.→www` 的同站跳转判成跨站，WAF 源整批 403。

锚点：`packages/server/src/services/http/egress.ts` 的 `EgressPolicy` / `TRUSTED_EGRESS` / `classifyAddress` / `assertEgressUrl` / `createGuardedLookup`；`packages/server/src/services/http/fetcher.ts` 的 `fetchPageWithPolicy` / `scopedHeaders` / `headerOf`；`packages/server/src/services/http/url.ts` 的 `siteOf` / `sameSiteForHeaders` / `isSchemeDowngrade` / `extraAllowedSitesOf`；`packages/server/src/services/http/webview.ts` 的 `WebViewNotGrantedError` 闸；`packages/server/src/services/sources/source-request.ts` 的 `egressFor` / `initFor`；`tests/server/services/http/egress.test.ts`；`tests/server/services/http/fetcher.test.ts` 的「source egress」组；`tests/server/services/http/webview.test.ts` 的默认拒绝用例；`eslint.config.ts` 的 egress 白名单规则。
