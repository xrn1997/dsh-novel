# 编辑独占，凭据写失败才回滚内存

Status: accepted

每个注册表的 `edit` 现在串行执行；配方仍同步跑，提交（凭据 `sync` / 提交点前的强制业务写）在同一把锁内完成。只有凭据提交失败才回滚内存；普通元数据写失败仍按 `ADR-0011` 由写队列报告，不新增回滚。

## 背景

`ADR-0181` 只撤销同步配方通过变更句柄做的修改，写盘失败不回滚，理由是「后续编辑可能已读到新值」。凭据层需要相反的保证：`secrets.json` 写失败时若把新 `auth` 留在内存、只报一个错，下一次防抖写就可能把未确认的登录态写进业务清单——这正是要修的 P0。要安全回滚，必须先消除 0181 担心的交错。

## 决定

1. **每个注册表一把异步编辑锁。** `SourceRegistry.edit` / `TtsEngineRegistry.edit` 用同一条 `exclusive` 尾巴；配方在锁内同步执行，提交（凭据 `sync`、legacy 删除的强制业务写）也在锁内 `await`。前一次 edit 的提交与撤销完成前，下一次 edit 的配方不会开始。
2. **只有凭据提交失败才回滚。** 凭据 `sync` 失败、或提交点前的强制业务写失败 → 逆序撤销内存并抛出；元数据写失败仍由 writer 记账、在 `flush` 如实抛，不新增回滚（`ADR-0011`）。
3. **提交点之后不回滚。** 实体删除的业务写成功即提交；之后的孤儿清理失败只告警（`ADR-0186`）。
4. **读者可见未提交的 `auth`，但不许锁外 RMW。** 提交窗口内 `get` / `list` / `toPublic` 可能看到尚未落盘的 `auth`（一次抓取或一次 UI 刷新），随后可能被回滚；这是只读观察，不产生持久副作用。禁止的是「锁外读 `prev = s.auth` 再进 `edit`」：`saveLoginInfo` / `runLogin` 改走 `tx.updateAuth`，在配方内读当前活体。

## 边界

- 不是跨文件事务：只有 legacy 登出这一处有界的「先业务写、再 store 删」排序；其余两文件各自原子。
- 不让读者等待，也没有 MVCC；锁只串行化编辑。
- 不改元数据的防抖窗口与阈值（`ADR-0011`）；TTS 订阅批量导入合并为一次 edit，避免 N 次凭据确认（书源导入仍逐条 edit，保逐条失败半径）。

## 后果

- 凭据写失败对调用方是明确的失败，内存回到编辑前，不再出现「动词成功、事实没写成」。
- 同一注册表的编辑串行；TTS 批量导入一次提交，删除一批一次强制写。
- 锁内 `await` 期间读者可能看到一次未提交值；该窗口已在 `ADR-0186` 与测试中记录。

## 被否方案

- **不加锁、照 0181 只撤销配方抛错**：凭据写失败无法回滚，就是 P0。
- **staging / 整表复制后再提交**：`ADR-0181` 已否过——破坏行与列表的活体身份，逐源探测会反复复制所有规则。
- **凭据写失败保留内存、只报错**：错误被下一次写「补写」成事实，或重启后凭空消失，两个方向都不诚实。
- **让读者也拿锁**：读路径在 fetcher / 投影 / 工具面里是同步热路径，锁会把一次凭据写放大成整条阅读链的等待。

锚点：`packages/server/src/services/sources/sources.ts` 的 `SourceRegistry.edit` / `exclusive` / `SourceEdit.updateAuth`；`packages/server/src/services/tts/tts-engines.ts` 的 `TtsEngineRegistry.edit` / `exclusive`；`packages/server/src/services/reading/source-admin.ts` 的 `saveLoginInfo` / `runLogin`；`tests/server/services/sources/sources-secrets.test.ts`；`tests/server/services/tts/tts-engines-secrets.test.ts`；`ADR-0011`；`ADR-0181`；`ADR-0186`。
