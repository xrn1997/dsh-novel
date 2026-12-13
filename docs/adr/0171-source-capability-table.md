# 书源能力表：最小必要默认 + 独立授权写口，WebView 授予走 CDP 请求阶段与 WS 路由

Status: accepted

书源是不可信第三方代码，但它的出站、Cookie、真浏览器此前是四套散落判据（`allowPrivate` 位、WebView 默认拒绝、
脚本 cookie jar 全开、全局 js 预算），没有一张可审计的授权表。决定：一条源一张**能力表**
（`net` / `cookie` / `webview` / `cpuMs` / `memoryMb` / `filesystem`），默认「最小必要 + 高危拒绝」，用户授予只走
独立的 `POST sources/:id/capabilities`；执行面读这一张表，WebView 授予用 CDP 请求阶段逐跳判目的地 + `routeWebSocket` 管 WS。

## 背景

出站守卫（`ADR-0170`）把「书源去哪」判住了，但只到「默认全拒」：局域网源、NAS、需要真浏览器的源都没有授予通路，
`allowPrivate` 与 WebView 默认拒绝分别是「位存在但没人写」和「一刀切」。同时 Cookie 面是另一套判据——脚本能读
整张 HTTP jar，`HttpOnly` 与会话 Cookie 都不设防；JS 预算只有全局 `jsTimeoutMs`，没有按源计数。三条线各长各的，
谁也不知道「这条源被授予了什么」。

另外，`ADR-0170` 说 `context.route` 只触发首跳、3xx 跳不触发——本次对照试验复现了这一点（302 的目标没有进入
`route` 回调），所以 WebView 授予模式不能靠 request-stage 路由做逐跳判据。

## 决定

1. **能力表是唯一授权面**：`SourceCapabilities = { net: 'public'|'private', cookie: 'site'|'none', webview: boolean,
   cpuMs: number, memoryMb: number, filesystem: 'none' }`，形状住 `shared/wire.ts`，默认值/收敛/合并住
   `services/sources/capabilities.ts`。默认 `net: public` / `cookie: site` / `webview: false` / `filesystem: none`；
   `cpuMs` 的默认值必须与 `DEFAULT_JS_BUDGET_MS` 同一读数（钉子用例对读两处）。
2. **授权位独立写口**：只有 `POST sources/:id/capabilities` 改授权，body 只收 `net` / `cookie` / `webview`；未知键、
   越界枚举、预算位与 `filesystem` 一律 400 点名。普通编辑/导入带不动能力：书源 raw 里出现 `capabilities` 字段不生效，
   同址重导入**保留**用户授予（与 `aiSearch` 同一口径）。写口回执是改完的整表，客户端据此热更。
3. **存量收敛 fail-closed**：`sources.json` 缺字段或手改坏值在 load 时收敛成最保守档并落盘；读侧不抛（加载期抛会把
   整个插件拒在门外），写侧不静默（400）。
4. **三个执行点读同一张表**：`source-request.ts` 的 `egressFor(source)` 读 `net`（读面与脚本面同一条判据）；
   `webviewFor(source)` 把 `granted` 与目的地策略一起交给运行期；`ScriptEvalSurface.cookieJar` 在 `cookie: none` 时
   整格缺席，脚本 Cookie 三个口点名抛「Cookie 能力未授予」——不静默空串。传输层 cookie 桥不受 `cookie` 位影响
   （传输/脚本分口归 `ADR-0039` 的后续收窄）。
5. **WebView 授予模式**：`source` 策略下只有 `granted: true` 才启动浏览器。授予态在本进程装两道闸，共用
   `browserRequestAllowed`（`ws:`→`http:` / `wss:`→`https:` 后走 HTTP 同一条 `assertEgressUrl`，含 DNS）：
   - **CDP 请求阶段**（`Fetch.enable` + `Fetch.requestPaused`）：在发请求之前看到每一跳（含 302 目标与子资源），
     被拒的 `Fetch.failRequest`——零出站。`context.route` 的原职责（头作用域、POST）不变。
   - **WS**：`context.routeWebSocket` 在页面载入前注册，放行 `connectToServer()`、拒绝 `close()`；实测被拒的 WS
     一个字节都不到服务端（服务端 upgrade 计数 0）。
   两道闸只在 `source` 且未授予 `allowPrivate` 时装：私网位已授予时目的地判据本就放开，再拦是白跑。
6. **预算位是表的一部分、但本轮只入表不执行**：`cpuMs` / `memoryMb` 有默认值与边界，客户端写口不碰它们；
   按源执行的落点是源运行时（第四步）。`filesystem` 只有 `none` 一格，给别的值也拒绝。

## 边界

- 这张表不是 JS 安全沙箱：worker/vm 的定位与残余仍归 `ADR-0005` / 第四步，能力表只管「外部能力给不给」。
- `cookie: none` 只关**脚本读 jar**；HTTP 传输仍按同站自动回带 cookie（否则登录态整条线失效）。
- 代理模式的 DNS 残余仍归 `ADR-0170`；WebView 闸的 DNS 判据是本进程解析，浏览器侧是否再解析一次不影响
  「目的地分类」结论（本地解析失败 fail-closed）。
- `routeWebSocket` 被关时浏览器页面可能先看到 `open` 再断（服务端零连接）：判据是「有没有字节到达目标」，
  不是页面侧事件顺序。
- TTS 引擎仍走 `trusted`（用户自己配置的端点，`ADR-0170`）；订阅导入来的引擎默认私网可达这条残余**未解决**，
  按 per-engine 授权表单开方案。
- 本轮不做 per-source cookie provenance、不做进程级 JS 隔离、不做静态 CSS 迁移（各自另立方案）。

## 被否方案

- **只靠 `context.route` 做逐跳判据**：实测 302 的下一跳不进 `route` 回调，重定向后的私网目标会漏检。
- **`route.fetch({maxRedirects: 0})` + `route.fulfill` 假跟随**：不改变 `page.url()`/origin，且跨协议会抛（`ADR-0170` 已否）。
- **把能力混进 `SourceEdit` / 导入路径**：一次导入就能把私网/WebView 权限覆写成导出方想要的值，授权与内容编辑必须分开。
- **用 `allowPrivate` 兼任 WebView 授权**：两件事一个是目的地、一个是能力面；合成一个布尔会让「只在局域网内用浏览器」
  与「允许浏览器访问公网」无法区分。
- **`cookie: none` 用空串静默降级**：脚本会拿空 cookie 去请求，错误被下游当站点行为；点名拒绝才能定位。
- **授予态先预检一次再放行导航**：「预检主文档 + 让浏览器自己跑」正是 `ADR-0170` 否掉的 TOCTOU；逐跳判必须发生在每个请求发出前。

锚点：`packages/shared/src/wire.ts` 的 `SourceCapabilities` / `SourceCapabilityPatch` / `CAPABILITY_PATCH_KEYS` / `paramOps.sourceCapabilities` /
`bodies.sourceCapabilities` / `readBodies.sourceCapabilities`；`packages/server/src/services/sources/capabilities.ts` 的 `DEFAULT_CAPABILITIES` /
`normalizeCapabilities` / `capabilitiesOf` / `applyCapabilityPatch`；`packages/server/src/services/sources/sources.ts` 的 `SourceEdit.setCapabilities`
与 load 期 `normalizeStoredCapabilities`；`packages/server/src/services/sources/source-request.ts` 的 `egressFor` / `webviewFor` / `fetcherFor`；
`packages/server/src/services/http/webview.ts` 的 `browserRequestAllowed` / `installEgressGuard` / `WebViewOptions.granted`；
`packages/server/src/services/sources/source-eval.ts` 的 `httpCookies` 三个口；`packages/server/src/api/routes.ts` 的 `PARAM_PATTERN_PATHS`；`packages/server/src/api/dispatch.ts` 的
`sourceCapabilities`；门 `tests/server/services/sources/capabilities.test.ts` / `capability-enforcement.test.ts` /
`capability-gate.test.ts`（`DSH_CAPABILITY_GATE=1`）、`tests/server/services/http/webview.test.ts`（`DSH_WEBVIEW=1`）、
`tests/client/sources/source-capabilities-pane.test.tsx`。