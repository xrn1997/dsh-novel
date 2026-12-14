# 凭据只有一个持久之家，写入确认才报成功

Status: accepted

`auth` 只落 `secrets.json`，整表投影写盘成功后才算保存；迁移期的内嵌只作种子、store 有值即权威，不再需要版本元数据或 tombstone。

## 背景

`ADR-0185` 把登录态拆出业务清单时，保留了一条「凭据写失败就继续内嵌、下次启动重试」的兜底。兜底副本在写失败窗口里会领先 store：`edit` 吞掉失败仍报成功，业务清单落下了新值、`secrets.json` 还是旧值；重启时按「凭据文件优先」水合，新值被旧值覆盖并随重写剥掉。登出更糟：store 删除失败时业务行已无 auth，重启却从 store 水合回旧登录态。

## 决定

1. **`secrets.json` 是 `auth` 的唯一持久之家。** 迁移完成后业务 JSON 不含 auth；只有 `SecretVault.sync` 写凭据文件。内嵌只作迁移种子，store 有已确认条目即权威；内嵌永远不能覆盖已确认条目。
2. **`sync` 是整表投影，resolve = 已落盘。** 调用方交出该 kind 的全部活实体（有凭据给值、无凭据给 `undefined`、缺席 = 实体已删）；store 在一条队列内 diff、原子写、再提交内存。reject 时内存与盘都保持调用前状态；无变化直接 resolve，不碰只读检查、不写盘。隔离的坏行（`.invalid.json`）不是属主消失：其 id 以 store 现值带入投影，凭据保留待修复重导。
3. **按条剥 auth。** 业务清单只在该 id 已由 store 确认时删除 `auth`；种子 / 迁移失败保留内嵌；坏内嵌原文保留在盘上、不启用，也不因一次元数据写被销毁。
4. **删除有明确的提交点。** 实体删除先强制业务写，写完即提交；之后清孤儿失败只告警，不撤销内存。legacy 登出先确认业务写把内嵌 auth 抹掉，再删 store；反过来会出现「store 空了、内嵌还在」→ 重启复活。同一次 edit 里同时删实体与改凭据被拒绝（两个提交点无法用一次撤销同时保证）。
5. **损坏不折叠。** 活属主的损坏条目保留原文、`get` 不返回、日志只记 id 与字段名；属主消失才清。`secrets.json` 损坏 → 空表 + `.bak` + 可写（下次 sync 重建），不阻断 reading；版本不符或读不了 → 只读会话，`sync` 抛具名错误、绝不覆盖。

## 边界

- 不搬 `source-state.json` 的 cookie 垫片（`ADR-0185` 决定 5 不变）；本决定只收 `auth` 记录。
- 不新增 `CredentialStore` 接口：只有一个实现时加深 `SecretVault` 本身，测试注入放在 writer 层（`ADR-0185` 边界）。
- 元数据写失败仍按 `ADR-0011` 的防抖/阈值合同报告，不因本决定改成逐笔确认。
- 不加密 `secrets.json`。sealed blob 能让崩溃窗口彻底不可表示，但带来密钥生命周期、不可手改与整份重写；接口已收口，留作后续独立决定。

## 后果

- 凭据写失败会让这次 edit 失败并回滚，不再出现「报成功但没写成」。
- 一个 kind 的写失败不连坐另一个 kind；剥离按条，一次部分迁移失败不会让整张清单保留内嵌。
- 用户可拷贝的业务 JSON 不再含 auth；凭据文件仍按 0600 / 目录 0700 收紧。
- `secrets.json` 损坏时全员暂时未登录，但书源、书架与阅读面照常启动。
- 迁移失败不额外起重试器：每次 edit 的投影都会重试，下一次启动也会。

## 被否方案

- **内嵌恒为权威**：在「迁移尾巴 + 一次成功编辑」上会拿旧值覆盖 store 的新值，是原 bug 的镜像。
- **版本向量 / rev / tombstone / CRDT**：为意外的副本对造对账协议；本决定用「store 有值即权威 + 删除排序」消除了对账需求。
- **全局 `healthy` + 逐条 `set`**：失败半径放大到整张清单与两个 kind；孤儿清扫仍留在调用方。
- **给单实现抽 `CredentialStore` 接口**：空转，且会把 `authOf` 与 `parseAuth` 的差异藏进第二份形状。
- **写失败只留日志、仍报成功**：就是本决定要修的数据丢失方向。

锚点：`packages/server/src/services/cache/vault.ts` 的 `SecretVault` / `parseAuth` / `CredentialStoreReadOnlyError`；`packages/server/src/services/sources/sources.ts` 的 `SourceRegistry.load` / `edit` / `persistedRows`；`packages/server/src/services/tts/tts-engines.ts` 的 `TtsEngineRegistry.load` / `edit` / `persistedEngines`；`packages/server/src/services/reading/reading-assembly.ts` 的 `loadReadingParts`；`tests/server/services/cache/vault.test.ts`；`tests/server/services/sources/sources-secrets.test.ts`；`tests/server/services/tts/tts-engines-secrets.test.ts`；`tests/integration/credential-migration-loop.test.ts`；`ADR-0013`；`ADR-0185`；`ADR-0187`。
