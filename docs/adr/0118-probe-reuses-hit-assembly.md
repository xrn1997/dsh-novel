# 探针的条目判据复用搜索面的 hit assembly

Status: accepted

搜索与发现面只经 `hitsOfContexts` → `hitFieldsOf` 判「一条命中」，探针却自己读首条书名再 `trim()`；结果是同一个空书名在搜索面是「不是书」，在探针是「坏源」并写回源状态。决定：探针向同一份装配要结果，不在探针里保留第二套条目读法。

## 决定

1. list 形态交 `hitsOfContexts(source, 'search', …)`；书名为空的行不算命中，换下一个校验词；全部词都装不出书目才 broken。
2. `itemCount` 是**装成书目的条数**，不是列表行数；`firstTitle` 取第一条装成的书。
3. info（详情页嗅探）形态仍交 `detailFieldsOf`；它本来就是详情面的装配主人。
4. `entry-assembly-seam` 的正控改为要求 `hitsOfContexts(`，并禁止探针再出现 `fieldOf(`。

## 边界

- 关键词序列、换词重试、取消、超时与 `applyProbeResult` 的 verdict → status 算式不变。
- 空书名裁决仍只住 `bridge.hitFieldsOf`；探针不复制 `trim()` 判据。
- 探针复用**整份** hit assembly、只消费 `title` 与条数；其余字段仍会被逐行求值（代价：辅助字段的坏规则会让本轮落 broken，与搜索面同判）。探针现按「每词 × 每行 × 全字段」装配，代价 ≈ 一次完整搜索的装配：`@js` 字段规则可能发真请求，批量验证会变慢；不写未实测的绝对读数，量级只与搜索面横向对齐。

## 被否方案

- **保留 `fieldOf` + `trim()`**：空书名在搜索与探针之间永久分叉，且结构门还替分叉背书。
- **只把空标题行跳过、继续读下一行**：坏作者 / 坏书地址仍与搜索面不同，等于第二套装配。

## 后果

- 首条空、第二条可装配的源现在按第二条判 verified，与搜索结果一致。
- 一行都装不出书目的源仍 broken，但文案落到「0 命中」而不是「首条书名为空」；`itemCount` 不会再报列表行数。
- 探针判定可直接复用搜索面的 HTML 夹具；不再需要覆盖 `fieldOf` usage 的正控。

锚点：`src/services/sources/probe.ts` 的 `probeSource`；`src/services/bridge.ts` 的 `hitsOfContexts` / `hitFieldsOf`；`src/services/sources/search-face.ts` 的 `fetchSearchPage`；`tests/services/sources/probe.test.ts`；`tests/services/entry-assembly-seam.test.ts`；`tests/services/sources/search-book-url-pattern.test.ts`；`ADR-0017` / `ADR-0032` / `ADR-0042`。