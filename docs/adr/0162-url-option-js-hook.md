# UrlOption `js` 钩子为什么只住源请求缝、完成值为什么只认字符串标量

Status: accepted

legado 的 `UrlOption.js` 允许脚本在请求发出前读当前地址、改请求头，并用返回值替换 URL。本仓把钩子收进 `SourceRequest` 的「动态头之后、真正发出之前」执行；沙箱只在这一上下文注入 `java.url` 与可变的 `java.headerMap`，普通求值不提供编造值。

## 决定

1. **执行点单一**：钩子只在书源读面的请求缝执行。脚本自己用 `java.ajax` 拼出的带 `js` 选项 URL 不走此缝；引擎桥对 `plan.js` 点名告警后按原 URL 发出，不另造第二套请求面。
2. **`java.headerMap` 是可变头表**：读写大小写不敏感；`put` 按 Java Map 语义返回旧值（新键为 null），`remove` 摘掉同义拼写；每次改写都经内部桥落回宿主表，跑完后的宿主表就是最终出站头。
3. **完成值只认字符串标量**：非空字符串替换请求地址；List、节点、正则行等形态按「未给」处理。脚本末尾的 `headerMap.put` 返回值不冒充 URL 完成值。
4. **脚本抛错原样上抛**：一个字节都不发，不把钩子失败降级成「按原请求发出」。
5. **严格消费面不认这个键**：朗读链一类的 `STRICT_OPTION_KEYS` 继续把 `js` 当未实现键拒收——认了不执行等于静默发错请求。

## 边界

- 普通求值里 `java.url` / `java.headerMap` 为 `undefined`；只有钩子上下文才给绑定。
- 脚本可见的初始头表不含 fetcher 之后才补的缺省 UA 与 jar cookie；这层差异如实保留，不在钩子前假装它们可见。
- 不改变 `KNOWN_OPTION_KEYS` 对未知键的告警口径；`js` 只在非严格面被消费。

## 被否方案

- **让引擎桥直接执行 `plan.js`**：会在请求缝之外长出第二个网络入口，取消、代理与错误分类都跟不上。
- **headerMap 做成纯本地镜像**：脚本改了头、真正出站看不到，等于静默丢功能。
- **把完成值放宽到任意值串化**：末尾副作用调用的返回值会被误当 URL，请求地址随脚本写法漂移。

锚点：`src/services/sources/source-request.ts` 的 `applyUrlOptionJs`；`src/engine/js-sandbox.ts` 的 `java.headerMap` 绑定；`src/services/http/request.ts` 的 `KNOWN_OPTION_KEYS` / `STRICT_OPTION_KEYS`；`tests/services/sources/source-request.test.ts` 的「选项 js」；`tests/engine/js-sandbox.test.ts` 的 `headerMap`；`tests/legado-coverage/matrix.ts` 的 `b-opt-js` / `b-opt-unknown-keys`；`ADR-0004`；`ADR-0015`。