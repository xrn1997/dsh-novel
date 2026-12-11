# `java.encodeURI` 为什么收 URLEncoder 表单编码语义

Status: accepted

`java.encodeURI` 的缺省分支此前按 `encodeURIComponent` 求值，而脚本宿主按表单编码求值（空格→`+`、保留集 `A-Za-z0-9-_.*`，`~`/`!`/`'`/`(`/`)` 一律百分号转义）；规则作者按表单口径写签名或查询串时，这两个字符表编出的字节不一致。现统一到表单口径，第二参只决定字节编码，认不出的 charset 仍点名抛。

## 决定

1. **保留集与空格语义取 URLEncoder**：字母数字与 `-` `_` `.` `*` 原样，空格→`+`；`~`/`!`/`'`/`(`/`)` 按目标 charset 的字节逐字节 `%XX`（大写）。这是脚本宿主对 `encodeURI` 的实际读法，规则里手写的签名/查询串按同一张表算。
2. **两分支合一**：缺省/空/UTF-8 与其余编码名共用同一条逐字符 iconv 路径；第二参只换字节编码，不换字符表。此前缺省走 `encodeURIComponent`（保留集 `A-Za-z0-9-_.!~*'()`），非 UTF-8 走另一张更宽的保留集，同一个函数两套字符表正是本行要收掉的分叉。
3. **认不出的 charset 仍点名抛**：本仓的「宁炸不猜」在这里保护的是失败半径——静默退成 UTF-8 会把关键词编成站点解不开的字节，静默回空串则把「编码名拼错」写成「没取到内容」，两者都把一条编码错误扩大成整段搜索静默零命中。与脚本宿主「未知 charset 回空串」的差异是有意偏差。

## 边界

- 不动请求层：`encodeFormCharset` / `encodeQueryCharset` 是请求组装面的语义，与本行是两条路；本行只改脚本面显式调用 `java.encodeURI` 的求值。
- 不动版本：只改求值面，不改 Parse / IR 产物，`RULE_VERSION` 不抬。
- 不新增 `java.encodeURIComponent` 一类别名；脚本自己写的全局 `encodeURIComponent` 仍按 ECMAScript 语义，不受本行影响。
- 宿主内建 TTS 模板亦经此函数：模板参数为表单/查询串，服务端按同一张字符表解码，语义等价，故本行的字符表变化对 TTS 模板无功能影响。

## 代价

- 认不出的 charset 与脚本宿主静默回 `""` 不同：本仓抛错、该条脚本失败。这是有意的；静默空串会把编码错误写成取值失败，二者在排查时无法区分。
- 双层 `java.encodeURI(java.encodeURI(s))` 在空格与 `~` 上与旧行为分叉（旧 `%20` / `~`，新 `+` / `%7E`）——这正是收益；但依赖旧 `%20` 形态手工拼接的脚本会变。
- 参数域是字母数字，改前改后字节相同；该源无远程站点面，真机审计覆盖不到它，故本行不跑真机取证（读数与日期锚见文末锚点与矩阵行 `h-java-encode-uri-urlencoder`）。

## 被否方案

- **保持 `encodeURIComponent`**：与脚本宿主的表单口径分叉，空格编成 `%20`、`~`/`!`/`'`/`(`/`)` 原样；规则作者按表单口径写的签名与查询串对不上，双层编码尤其分叉。
- **未知 charset 改回空串（对齐脚本宿主的静默行为）**：等于把编码名错误静默成空取值，违反「空结果冒充失败是本仓最高罪」。
- **保留两套保留集、只把空格改成 `+`**：`~`/`!`/`'`/`(`/`)` 仍按 ECMAScript 保留，表单口径只改一半，调用方无从判断同一个函数处于哪张表。

锚点：`src/engine/js-utils.ts` 的 `uriEncode` 与 `URL_ENCODER_UNRESERVED`；`src/engine/js-protocol.ts` 的 `encodeURI` 注册；`tests/engine/js-utils.test.ts` 的「URLEncoder 表单编码语义」与「第二参 charset 把多字节字符按目标编码转义」；`tests/engine/js-sandbox.test.ts` 的「java.encodeURI → URLEncoder 表单语义」；`tests/legado-coverage/matrix.ts` 的 `h-java-encode-uri-urlencoder` / `h-java-encode-uri-charset`；`ADR-0003`。
