# 登录态为什么拆出业务清单、为什么不接宿主 `credentials`

Status: accepted

书源与朗读引擎的登录态原先内嵌在 `sources.json` / `tts-engines.json` 里，用户拷贝一份清单备份就顺带泄露了 cookie；
现在它单独落一份 `secrets.json`，业务清单只留元数据，而宿主 `credentials` 服务明确不接。

## 背景

数据根 `$DSH_HOME/novel/` 承载的东西本来就不是一类：`cache/` 与 `local/` 是二进制与派生缓存，书架与源清单是结构化状态，
登录态（`source.auth` / `engine.auth`、`source-state.json` 的 cookie 垫片）是秘密。三者共用一个目录，权限口径也一直缺位。

把「凭据」这一层从业务清单里拆出来，目的是让**用户会主动复制的那两份文件**不含秘密——备份、贴 issue、导给朋友都不再连带登录态。
宿主另有 `ctx.credentials` 与 `ctx.storageDomain` 两个更"正统"的落点，本篇一并记录为什么没走。

## 决定

1. **凭据单独落 `secrets.json`，走同一条按文件名排队的原子写。**
   不复用另一套写链：并发 rename 的串行化、`.bak` 损坏备份与失败合同已经只在 `storage.ts` 一处，
   第二个写路径就是第二个 EPERM。文件权限与目录权限随敏感口径（0600 / 0700）。

2. **内存仍水合回 `source.auth` / `engine.auth`，消费方零改动。**
   fetcher 组装出站头是同步读、`SourceEvaluation` 读 `loginInfo` / `headers`、对外投影只看 `hasAuth` 布尔位——
   把"存储位置"变掉而不动这些读取点，改动面才停在持久层。反过来让消费方改成每次 `await` 取凭据，
   会把一条同步路径拆成异步，换来的是同一份数据的第二次搬运。

3. **落盘快照显式剥 `auth`，但只在凭据那半确认写成之后。**
   迁移顺序是「先把内嵌 auth 写进 `secrets.json` 并 `flush` 成功，再让业务 JSON 重写成不含 auth」。
   凭据写失败时业务清单继续内嵌 auth，宁可暂时重复两份，也不出现「JSON 剥了、凭据没写成」的单副本丢失。

4. **凭据层的增删挂在 `edit()` 的收口上，与回滚共用一条同步。**
   `ADR-0181` 的配方抛错回滚会恢复内存，凭据层必须回到同一版本，否则业务 JSON 回退而 `secrets.json` 停在失败那一步。
   把同步放在 `edit` 成功与回滚两个出口，写动词（新增 / 替换 / 删除 / 改登录态 / 改开关）不必各自接一遍。

5. **`source-state.json` 的 cookie 垫片不搬。**
   它只被插件自己读写、用户不会拿去分享，已经由数据根 0700 + 文件 0600 覆盖；搬它要动同步写例外（`ADR-0013`）
   与源级键的表语义，收益不匹配。

## 边界

- **不接宿主 `ctx.credentials` 的 records 半**。三条硬事实：key 的段语法是 `^[a-z][a-z0-9-]*$`，
  本仓书源 id 多是数字开头的 UUID、插件注册名带 `@` 与 `/`，接过去要先造一层永久 id 映射；
  records 半在宿主里没有消费面（`listRecords` / `describeRecord` 无人调用），
  「宿主 UI 统一展示已设置/未设置」这个收益不存在；seam 要求每次操作重新 `resolve`、不得跨操作缓存，
  与同步读 `source.auth` 冲突，接了也只剩一个 0600 文件，契约一条都用不上。
- **不接 `ctx.storageDomain`**。它的 json 后端 root 是 `$DSH_HOME/storages`，迁过去等于让数据离开 `dataDir` 语义；
  现存的单行隔离（`.invalid.json`）与 `.bak` 恢复在 domain 的 `backup-and-skip` 下要重做一遍域版本策略，
  而 `storageDomain` 目前不是上架门槛。大文件与缓存本来就不属于 KV。
- **不新增 `CredentialVault` 之类的四动词抽象**。`get / set / delete / list` 只有 `SecretVault` 一个真实现时抽出来是空转
  （`ADR-0008` 的判据）；第二个实现（真接宿主服务）出现再抽。
- 业务清单的结构化状态仍留 `$DSH_HOME/novel/`，`dataDir` 语义不变。

## 被否方案

- **全量迁 `storageDomain` + records**：数据根的读写两端都要改、`dataDir` 语义作废、单行隔离与坏行恢复要重做，
  换来的只是"更正统"，不是更安全。等 DSH 把它设成上架硬门槛、或真出现跨设备共享书架的需求再谈。
- **只做权限收紧、不拆文件**：那样用户备份仍是一份带 cookie 的 JSON。权限解决"同机他人"，拆文件解决"文件被分享"，
  两件事不能互相替代，所以两道都做。
- **把 `source.auth` 迁到宿主 per-source 的 grant record**：`GrantRecord.payload` 是不透明 JSON，装 cookie 合法，
  但同样要过上面那条 id 映射，还得放弃同步读。留作将来真接宿主时的形态。

## 后果

- `sources.json` / `tts-engines.json` 现在只含元数据，用户可直接拷贝 / 备份 / 贴进 issue；**迁移完成后**新写出的导出与 `.bak` / `.invalid.json` 也不再带登录态——迁移窗口内的坏行隔离与旧备份仍可能带（原文副本），故一并按 0600 收紧。
- 老数据根首次加载时做一次惰性迁移，幂等；迁移不成功就继续内嵌并在下次启动重试。
- `secrets.json` 与三份凭据文件一起进权限纠偏清单；卸载前的 `flush` 覆盖它（两个注册表的 `flush` 都等它）。
- 凭据文件的容器校验只判形状（`version` 与 `entries` 是对象），条目内容仍由各注册表自己的判据收——
  本文件不持有第二份凭据 schema。

锚点：`packages/server/src/services/cache/vault.ts` 的 `SecretVault`；`packages/server/src/services/sources/sources.ts` 的 `SourceRegistry.load` / `edit` / `persistedRows`；`packages/server/src/services/tts/tts-engines.ts` 的 `TtsEngineRegistry.load` / `persistedEngines`；`packages/server/src/services/cache/storage.ts` 的 `hardenDataDir` / `AtomicWriteOptions`；`packages/server/src/services/reading/reading-assembly.ts` 的 `loadReadingParts`（凭据层先于两个注册表加载）；`tests/server/services/cache/vault.test.ts`；`tests/server/services/sources/sources-secrets.test.ts`；`tests/server/services/tts/tts-engines-secrets.test.ts`；`ADR-0008`；`ADR-0013`；`ADR-0181`。
