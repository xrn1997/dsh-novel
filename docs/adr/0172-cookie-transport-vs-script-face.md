# Cookie 传输面与脚本面分口：HttpOnly 只给传输，脚本按同站收窄

Status: accepted

一张跨源共享的 cookie jar 是登录态的前提，但「脚本能读整张 jar」把 HttpOnly 与会话 cookie 一起交了出去，且脚本传任意 URL 就能读到别的站的 cookie。决定：jar 仍是一张、仍按域匹配、传输面不变；**脚本面**从同一张表读出时按源同站（eTLD+1 + 同端口）收窄并过滤 `HttpOnly`，`Domain` 属性过公共后缀表；浏览器桥两个方向都只走源作用域内的条目。

## 背景

`ADR-0039` 把 jar 定为域边界而不是源边界，脚本侧另有一张按源键值表（`SourceSession.cookieJar` 垫片），但脚本读 HTTP cookie 的口（`cookie.getCookie` / `CookieManager.getCookie` / `CookieStore.getCookie` / `java.getCookie` 回退）其实是同一张传输 jar 的 `headerFor(url)`：脚本可以挑任意 URL 读任意站的 cookie，`HttpOnly` 与 `Secure` 之外没有任何面级区分。浏览器桥也把整张 jar 灌进 context——源可控的运行面因此看得见它不该看的站。

## 决定

1. **`HttpOnly` 是条目的位，不是传输面的过滤**：`CookieEntry.httpOnly` 由 `Set-Cookie` 的 `HttpOnly` 属性落位；`headerFor`（传输：HTTP 自动回带、重定向逐跳、登录态）仍包含它；`scriptHeaderFor` 过滤它。
2. **脚本面作用域 = 源 baseUrl 的同站（eTLD+1）**：`scriptHeaderFor(url, scope)` 只在该 url 与 scope 同 eTLD+1 时返回条目（**cookie 不含端口维度**：RFC 6265 的 cookie 是 host 作用域，拿头作用域那套连端口一起比会把 `127.0.0.1:端口` 一类非默认端口站点判成跨站、丢登录态）；`scriptSetCookie(url, raw, scope)` 在作用域外**抛错**、不静默丢；`removeSessionCookiesFor(scope)` 只清作用域内的会话 cookie。作用域不是 http(s) URL（朗读引擎 id 一类）时退化成「读空、写/清 no-op」，不抛——那不是可以判同站的输入。
3. **写侧防会话固定**：脚本 `setCookie` 遇到同名且已存在的 `HttpOnly` 条目时整次拒绝（抛错），不静默跳过——跳过会让脚本以为自己写成了。
4. **PSL 接上（含私有段）**：`Domain` 属性必须能解析出可注册域（`getDomain(..., { allowPrivateDomains: true })` 非 null）或等于请求 host；`co.uk` / `github.io` 这类多标签公共后缀不再能跨源种 cookie。
5. **浏览器桥 scope**：`browserCookiesOf(jar, scope)` 只把源作用域内的条目交给浏览器（`httpOnly` 位随行）；浏览器回来的 cookie 按它自己的域落 jar（`HttpOnly` 位保留），脚本面照旧过滤。包面的 `CookieManager` / `CookieStore` 与脚本垫片共用 `httpCookies` 这一个 facade——不是第二个口子。

## 边界

- **Cookie 同站不按端口**：头作用域（`sameSiteForHeaders`）含端口，cookie 作用域（`sameSiteForCookies`）只比 eTLD+1——两个判据各自的主人，别合并。传输仍是一张跨源表（登录态前提不变）：同站两个源仍互相看得见对方写的非 HttpOnly cookie；这是有意行为，不是漏洞。
- **源作者可自称受害站域名**：脚本作用域的信任根是 `bookSourceUrl`；把 baseUrl 写成受害站就等于要到了那个站的脚本面作用域。授予/导入不看谁写的源，这条残余进不了代码层防线。
- 重定向只见最终响应：中间 3xx 的 `Set-Cookie` 仍会漏（`ADR-0039` 的残余）。
- 不做 per-source cookie provenance（每个源记住「这条 cookie 是我写的」）——另立方案；本轮只收窄读面。
- 浏览器桥的 scope 以源 baseUrl 判；`tts:` 这类非 URL 作用域的浏览器路径因此拿不到 jar cookie（朗读引擎用自己的 auth 头，不靠 jar）。

## 被否方案

- **每个源一张 jar**：同站两源各登录一次、换源登录态消失（`ADR-0039` 已否）。
- **脚本读整张表 + 只过滤 HttpOnly**：跨站读还在，去掉的只是其中一格。
- **用 `headerFor(url, { script: true })` 一个函数两档**：调用点看不出口径；读写两个出口分开，才不会有人顺手拿到传输那一档。
- **`scriptSetCookie` 静默丢弃越界/HttpOnly 冲突**：脚本会以为自己写成了，下次请求拿空值再报站点行为。
- **浏览器桥继续灌整张 jar**：源可控的浏览器看得见别的站，等于把脚本面收窄的收益从侧门还回去。

锚点：`packages/server/src/services/http/cookies.ts` 的 `CookieEntry.httpOnly` / `headerFor` / `scriptHeaderFor` / `scriptSetCookie` / `removeSessionCookiesFor` / `cookiePairsOf`；`packages/server/src/services/sources/source-eval.ts` 的 `engineContextOf`（`httpCookies` facade，包面 `CookieManager` / `CookieStore` 同走这份）；`packages/server/src/services/sources/source-request.ts` 的 `browserCookiesOf` / `absorbWebviewCookies` / `setCookieOfWebviewCookie`；`packages/server/src/services/http/webview.ts` 的 `WebViewCookie.httpOnly`；测试 `tests/server/services/http/cookies.test.ts` 的「HttpOnly 与脚本作用域」组、`tests/server/services/sources/cookie-scope.test.ts`；矩阵行 `b-cookie-jar`。`ADR-0039` 的「公共后缀表未接」与「脚本面读整表」两条由本篇收窄，其余决定（一张跨源 jar、浏览器桥同一张表）仍现行。