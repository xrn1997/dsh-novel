# GET query 为什么按声明 charset 重编码、又为什么只动 query

Status: accepted

模板插值恒按 UTF-8 转义；声明了 `charset` 的 GET 发到 GBK 老站时 query 被解成乱码、搜索恒零命中。现在在请求组装层把 query 的转义段按 UTF-8 解码后再按声明 charset 逐字节转义，只动 `?` 到 `#` 之间；POST 表单体的编码仍归 `encodeFormCharset`。

## 决定

1. **只对 GET 生效**：POST 参数在体里，由表单体编码那条路处理；对 POST 的 URL 再动 query 会改出两套体编码口径。
2. **只动 query 段**：`scheme` / host / path / fragment 原样保留；没有 `?` 的 URL 原样返回。编码只替换非 ASCII 的转义段，空白与分隔符不重排。
3. **不二次编码**：插值期已产出的 UTF-8 `%E4%B9%A6` 先按 UTF-8 解码、再按目标 charset 编码——与表单体共用同一套「转义段解码后重编码」口径，避免把 `%` 写成 `%25`。
4. **认不出的 charset 原样返回**：UTF-8 别名与 `iconv` 不认识的编码不进这条重编码；后续响应解码链会如实点名，不在请求组装层猜近义词。

## 边界

- 不改宿主 URL 选项的既有语义与 `java.ruleUrl` 的可见值：`ruleUrl` 仍是重编码后的规则 URL 原文。
- 不补表单体编码的保真度缺口（体形状守卫、逐字段编码、`charset=escape`）：那属于矩阵行 `b-opt-charset-form-fidelity` 的重开条件。
- 脚本里的显式 `java.encodeURI(str, charset)` 是另一条路径，不经过本判据。

## 被否方案

- **在模板插值期按 charset 编码**：模板不知道最终 method 与 charset，`ruleUrl` 还需要插值后的 URL 原形；两条口径会把同一 URL 编出两个答案。
- **改宿主 URL 解析或请求层统一重编码**：宿主行为不可控，且会把 POST 的体编码拖进来。

锚点：`src/services/http/request.ts` 的 `encodeQueryCharset` / `assembleRequest`；`tests/services/http/request.test.ts` 的「GET query 里的中文按 GBK 转义」；`tests/legado-coverage/matrix.ts` 的 `b-opt-charset` / `b-opt-charset-query`；`ADR-0015`。