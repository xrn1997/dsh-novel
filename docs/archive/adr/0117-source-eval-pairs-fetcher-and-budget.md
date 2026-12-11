# 书源求值面只由 SourceRequest 配对 fetcher 与 JS 预算

Status: accepted

搜索、读页、目录 / 正文、详情与探针各自拼 `createSourceEval(request.fetcherFor(source), source, { jsTimeoutMs })`，同一份「源级 fetcher + 活预算」在多处生产点重复；预算本来是必填，却有三处又用 `?? DEFAULT_JS_BUDGET_MS` 把它打开。决定：`SourceRequest.evalFor` 是书源求值的唯一构造口。

## 决定

1. `SourceRequest.evalFor(source, opts?)` 内取 `fetcherFor(source)` 与当前 `jsTimeoutMs`；`opts.jsTimeoutMs` 只按次覆盖，缺席即读活配置。
2. 搜索模板、读页、目录 / 正文、详情、登录、探针都走 `evalFor`；`search-template` 改收 `ScriptEvalFactory`，不再认识 `Fetcher` 或预算缺省。
3. `login-check` 是源请求缝内部的后置处理：仍用 raw（不递归 loginCheck），但预算由 `source-request` 显式交，删掉 `DEFAULT_JS_BUDGET_MS` 回落。
4. 朗读引擎的 URL 模板不属于书源求值（TTS engine 自己的源），保留 `services/tts/tts-request.ts` 自有构造，不套本缝。

## 边界

- `fetcherFor` 仍公开给低层脚本面与测试；生产调用方只该用 `evalFor`。
- 预算的活值仍只住 `config.ts` 的 `jsTimeoutMs`（服务侧缺省常量住 `src/services/sources/source-eval.ts` 的 `DEFAULT_JS_BUDGET_MS`）；`evalFor` 只读活值，不抄装配期快照。
- 不改变 `request` / `template` / `fetcher` 的分工，也不把 TTS 引擎并进书源模型。

## 被否方案

- **让每个面继续自拼**：九个构造点，新面可能拿基础 fetcher 绕过限速 / 动态头 / loginCheck，漏预算又静默落 15 秒。
- **把预算做成全局单例**：配置页热改要等重启，测试也不能按次覆盖。
- **让 `search-template` 继续收 `Fetcher` + 可选预算**：可选参数就是漏交预算的入口。

## 后果

- `search-template` 的公开面从 `Fetcher` 改为 `ScriptEvalFactory`；测试用同形假工厂。
- `applyLoginCheck` 的预算参数变必填（内部调用点只有 `source-request`）。
- 新增书源脚本面必须经 `evalFor`；除 `source-request` 内部外，不再有第二条构造路径。

锚点：`src/services/sources/source-request.ts` 的 `SourceRequest.evalFor` / `createSourceRequest` / `initFor`；`src/services/sources/search-template.ts` 的 `ScriptEvalFactory`；`src/services/sources/list-page.ts` 的 `fetchListPage`；`src/services/sources/search-face.ts` 的 `fetchSearchPage`；`src/services/reading/reading.ts` 的 `OnlineReading` 装配；`src/services/sources/login-check.ts` 的 `applyLoginCheck`；`tests/services/sources/source-request.test.ts`；`tests/services/sources/login-check.test.ts`；`tests/services/http/request.test.ts`；`tests/services/reading/online-reading.test.ts`；`ADR-0042` / `ADR-0050`。