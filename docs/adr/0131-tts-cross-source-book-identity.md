# 跨源书身份取归一书名 + 归一作者，弱身份宁可不合并

Status: accepted

同一本书在多个源各是一条架位，角色图谱应当共用，阅读与听书进度却必须各记各的；只按书名合并会把同名不同书、佚名书全焊在一起。决定：用归一书名与归一作者构造一个确定性的 `identityKey` 作为图谱主语，架位仍是进度主语；作者缺席或占位时给 `key: null` 的弱身份，宁可不跨源合并。

## 决定

- **强身份 = 归一书名 + 归一作者**：`src/shared/book-identity.ts` 的 `normalizeBookIdentityParts` 只调 `src/shared/relevance.ts` 的 `normalizeRelevance`，与搜索面「同一本」共用同一把尺（书名号、标点、空白、全半角不另抄一张表）。`src/services/tts/book-identity.ts` 的 `identityOf` 在 Node 侧算 `sha256('v<schema>\u0001<归一书名>\u0001<归一作者>')`，`BOOK_IDENTITY_SCHEMA_VERSION` 随归一公式代数递增——改公式就换新键，旧账自然失效而不是静默续用。哈希留在服务层是因为 `shared/**` 混进 `node:crypto` 会让浏览器 bundle 装载失败。
- **共用图谱、各记进度**：`src/services/tts/graph/book-graph-store.ts` 的 `storageKeyOf` 在强身份下直接用 `identityKey`，一本跨源书只有一条 `tts-graph/<storageKey>.json`；架位仍以 `bookKey` 认，阅读位置与听书位置照旧逐架位落盘。两本同书并排时角色名册、别名、约束与音色锁共用，进度互不覆盖。
- **弱身份不合并**：`isPlaceholderAuthor` 把缺席、空串、纯标点与「佚名 / 未知 / unknown」一族算作没有作者；书名归一后为空（如 `《》`）同样不构成身份。`identityOf` 对这些输入返回 `key: null`，只保留 trim 后的展示串；`storageKeyOf` 退化成 `book-<bookKey 的 16 位哈希>`，每条架位各建各的账。理由：拿占位词跨源合并，等于把互不相干的书焊成一本，且再也拆不开。
- **删书只删最后一处引用**：`src/services/reading/reading.ts` 的 `cleanupRemovedBookStorage` 先算**剩余书架**的 storageKey 集合；只有没有任何剩余条目指向同一个 key 时，才删 `tts-graph/<key>.json` 与 `tts-plans/<key>/`。多源同书删掉一条时共享图谱原地保留；弱身份只看自己那一把，永不跨源误删。清理失败只 warn——删书回执早已完成，派生缓存坏了不该把用户卡住。
- **身份换轨时迁移而非弃置**：改书名 / 作者会让 `storageKeyOf` 换键，旧图谱里的用户纠错与音色锁不能就此变成孤儿。`ReadingService` 的 `shelfPatch` / `shelfAdd` 在写前快照旧身份，写后把图谱并到新键：约束按 id 并集（同 id 保留目标）、实体目标缺则整条搬、两边都有时只补目标缺的引擎锁；计划与跨章 carry 一并换轨。旧键无其它架位引用时删除旧文件，仍被引用时只合并不删除。迁移异步进行，`flush` 等齐，失败只 warn（架位元数据已经改成功）。

## 边界

- 身份不负责判「哪条搜索命中是同一本」：搜索归并仍走 `shared/merge-by-book.ts` 与相关性判据；这里只给图谱与计划缓存一个确定的主语。
- 身份不覆盖书架元数据：书名与作者的字段集归 `SHELF_META`，身份只读它们做归一。
- 不改 `bookKey` 的形态与架位身份；同一源内仍按 `bookKey` 认条。

## 被否方案

- **只按书名合并**：同名不同书会被共用角色与音色；追加作者时又要重算键，旧图谱成为孤儿。
- **直接用 `bookKey` 当图谱键**：跨源同书各长一张图，用户在一家改好的角色在另一家全丢，等于没做跨源。
- **作者缺失时也造一个哈希**：占位作者（佚名 / 未知）会把整批佚名书焊成一本；弱身份宁可不共享。
- **每删一条架位就清图谱**：多源同书删 1 条会把另一条仍在架上的书连根拔掉。

## 后果

- 强身份同书换源后，角色名册与人工纠错直接沿用；能力位不同的引擎仍各算各的计划（计划键含引擎指纹）。
- 弱身份书的图谱与计划按架位隔离，删书时可精确清理，不存在「同名佚名书共享」的隐性耦合。
- `tts-graph/` 与 `tts-plans/` 的目录形状固定，删书清理可以拿一个 `storageKey` 清两棵树。

锚点：`src/shared/book-identity.ts` 的 `normalizeBookIdentityParts` / `isPlaceholderAuthor` / `BOOK_IDENTITY_SCHEMA_VERSION`；`src/shared/relevance.ts` 的 `normalizeRelevance`；`src/services/tts/book-identity.ts` 的 `identityOf`；`src/services/tts/graph/book-graph-store.ts` 的 `BookGraphStore` / `storageKeyOf` / `TTS_GRAPH_DIR`；`src/services/tts/plan-store.ts` 的 `PlanStore` / `buildPlanKey` / `TTS_PLANS_DIR`；`src/services/reading/reading.ts` 的 `cleanupRemovedBookStorage`；`tests/services/tts/book-identity.test.ts`；`tests/services/tts/graph/book-graph-store.test.ts`；`tests/services/tts/plan-store.test.ts`；`tests/services/local/local-lifecycle.test.ts`；`ADR-0033`、`ADR-0114`。