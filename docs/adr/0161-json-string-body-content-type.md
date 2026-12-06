# 字符串 JSON 体为什么与对象体共用同一条 Content-Type 判据

Status: accepted

修前缺省 `Content-Type` 只看对象体上的 `jsonBody` 标记，字符串形式的 JSON 体（规则模板或脚本 `JSON.stringify` 的结果）被发成 `application/x-www-form-urlencoded`，服务端按表单解析后报签名或参数错。现在体形状判据 `isJsonBodyText` 同时决定插值方式与缺省头：字符串/对象 JSON 体都补 `application/json; charset=utf-8`。

## 决定

1. **判据唯一**：`isJsonBodyText` 认「`{` / `[` 开头、未声明 charset，或显式带了 JSON Content-Type」的字符串体；对象字面量体由 `jsonBody` 标记。插值与缺省头都读这一份判据，不另写第二个字符串形状判断。
2. **显式头优先**：源规则/计划里已给的 `Content-Type` 不被缺省覆盖；缺省只在没有显式头时补。
3. **非 JSON 字符串体仍是表单**：不匹配 `isJsonBodyText` 的字符串体照旧按 `urlencoded` 发出，不因「看起来像对象」而试解析。

## 边界

- 不推断 JSON5、NDJSON 或多段 JSON；不做「试 `JSON.parse` 成功就算 JSON 体」的猜测——那会把非法体读成合法形状，与宁炸不猜相反。
- 不改 GET 的编解码口径；`charset` 的表单体路径仍走 `encodeFormCharset`。

## 被否方案

- **继续只看 `jsonBody` 标记**：字符串 JSON 体全部误发 urlencoded，这是修前的实测缺陷。
- **按内容试解析判形状**：静默把坏体当 JSON，错误面从「请求发错」变成「解析结果不对」，定位更难。

锚点：`src/services/http/request.ts` 的 `isJsonBodyText` / `assembleRequest`；`tests/services/http/request.test.ts` 的「字符串 JSON 体」；`tests/legado-coverage/matrix.ts` 的 `b-opt-body`；`ADR-0015`。