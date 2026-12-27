# 源状态机为什么分五态：网络类失败进待复核，规则类才判坏

Status: accepted

三态状态机加每次探针无条件覆盖，把一次网络抖动写成 `broken`，坏源被洗白、好源被误杀两个方向都出现过；现在把源状态固定为五态，verdict 按失败归因分档写回——网络类进待复核并按两档退避复验，规则类才判坏，已 `verified` 的源遇网络类失败保留结论。理由是站点抖动与规则腐烂是两种不同事实，落成同一个持久状态就再也分不开。

## 背景

三态（`unverified` / `verified` / `broken`）与「探针说什么就写什么」的无条件覆盖，让超时、503、解码失败与规则腐烂都落成 `broken`。误杀方向：好源被一次网络抖动永久判坏，用户丢掉可用源；洗白方向：坏源偶发一次成功就被改回 `verified`，用户拿它去搜出空页。`probeSource` 是网络函数，只认识一次请求的成败，不认识注册表里的「上次结论」——分档塞进它，要么把它改成认识注册表（跨层），要么在调用点再抄一份 verdict→status 的算式。

## 决定

1. **五态值集与顺序只住 `src/shared/wire.ts` 的 `SOURCE_STATUSES`**：`unverified → probing → review → verified → broken`，`SourceStatus` 由它派生；持久化形状、wire 投影与客户端过滤维都读这一份。`probing` 是持久化的瞬态（加载期归一为 `review`）；`review` = 复核退避中，`probeReview` 记排期。

2. **verdict→status 迁移表（唯一口径）**：

   | 上次状态 \ 本次 verdict | `ok` | 规则/站点类（`PROBE_ERROR_KINDS='rule'`） | 网络类（`'network'`，含未知 `Error`） |
   | --- | --- | --- | --- |
   | `unverified` / `probing` / `review` | `verified` | `broken` | `review` |
   | `verified` | `verified` | `broken` | **`verified`（结论保留）** |
   | `broken` | `verified` | `broken` | `review` |

   失败码 → 归因只读 `PROBE_ERROR_KINDS`：`UnsupportedRuleError` / `RuleEvalError` / `JsSandboxError` / `RuleMissing` → `rule`；`FetchError` / `DecodeError` / `Error` → `network`。**未知 `Error` 兜底归网络**：分类表漏一码时宁可进待复核，也不把一次未知失败写成永久坏源。落 `review` 时持久键名用 `attempts`（已完成的复核轮数）与 `nextAt`：首次网络类失败 `attempts=0`、`nextAt=probedAt+10 分钟`；已在复核则 `attempts=min(旧值+1, 2)`、`nextAt=probedAt+60 分钟`；两轮用尽 `nextAt=null`。任何 `ok` 或规则类落定都清 `statusDetail` 与 `probeReview`。

3. **已 `verified` 遇网络类失败保留结论**：状态仍是 `verified`，`statusDetail` 写「沿用上次可用结论（网络类失败）：`<code>：<message>`」留痕，`probeReview` 不动（不写排期）。理由：上一次可用结论没有被新证据推翻，这次失败只说明这一发探针没问出来。

4. **`probing` 持久化与取消回退**：`beginProbe` 在 `edit` 的同步 recipe 里写 `probing`、保留旧 `statusDetail`、盖 `lastProbedAt`，并交回启动前快照；探针抛错/取消时 `abortProbe` 只在源仍停在自己这代的 `probing` 时退回该快照（`lastProbedAt` 不回退——这次探针确实发起过），同源另一路已落定的结论不被旧快照覆盖。加载期把盘上陈旧 `probing` 归一为 `review` + `probeReview = { attempts, nextAt: 0 }` + detail「上次探针中断，待复核」，归一即落盘。

5. **复核退避两档**：`REVIEW_BACKOFF_MS` 为 10 分钟 / 60 分钟，`REVIEW_MAX_ROUNDS` 由档数派生（两轮），`nextAt=null` 即停自动排期。批量验证按 `reviewDueOf` 尊重复核到期判据——未到期或已停排期的 `review` 源跳过（不调探针、不写状态、记 warning）；显式单源探针（人工重试）绕过这条。

6. **写回唯一出口 `applyProbeResult`**：`decideProbe` 是纯函数，读-判-写全在 `registry.edit` 的同步 recipe 内完成，同源并发末写胜、无字段混写；「上次状态」必须来自调用方手里的 `beginProbe` 快照（`beginProbe` 之后注册表只剩 `probing`）。`probing` 与回退的落盘失败只转 `retainWriteFailure`、不中断探针——磁盘失败不冒充站点判据。批量验证在 `applyProbeResult` 落定状态**之后**按落定状态记账：`review` 记 warning，`broken` 才记 failed。单源探针的 HTTP 回执带落定 `status`（`SourceProbeReply`）：客户端徽章只读这个值，不从 verdict 推第二遍。

## 边界

- 不自动起定时器或调度器：两档退避只是把 `nextAt` 写进 `sources.json`，到期由用户点的批量验证消费；`nextAt=null` 后不再自动复探，恢复要人工行内试跑。
- 不改 `probeSource` 的请求语义与关键词序列（单源内串行、关键词逐词重试、空命中换词）；它只产 verdict，不读写注册表。
- `probeReview` 是 `sources.json` 的可选字段，wire 不投影；待办卡仍只收 `broken` 与 `unverified` 两态（`review` 的处置是批量重验/行内试跑，不进待办派生）。
- 显式单源探针不受退避门约束：手动重试是人工裁决，不是自动复探。

## 后果

- 客户端：状态过滤维与状态带派生按 `Record<StatusFilter, number>` 穷尽五态（加一态 tsc 逼补槽）；状态带对外只报 `unverified` / `review` / `broken` 三态读数，`probing` 是瞬态不计数（既有裁定），`verified` 只在过滤派生里算。徽章 `SOURCE_STATUS_LABEL` 是五态穷尽映射；试跑卡徽章读服务端落定的 `status`（单源回执带 `SourceProbeReply.status`），不从 verdict 推第二遍。
- 工具面：`status` / `statusDetail` 的词汇同五态，`detail` 写失败或复核原因。
- 对账：`review` 落定计 warning 不计 failed，`verified` 沿用结论同样不算失败。

## 被否方案

- **网络类一律 `broken`**：一次超时或 503 就永久判坏，用户先丢可用源；对「坏源洗白」也没有帮助，只是把两向误差压到一向。
- **`verified` 一律转 `review`**：网络失败会把已拿到的可用结论丢进待办，用户明知源刚还能用却被要求重验；`review` 更不该覆盖 `verified` 的结论。
- **退避排期写 `source-state.json`**：那是脚本侧按源状态的第二张持久表，排期放进去就等于第二个持久 owner，两处状态互相漂移；`sources.json` 已是源清单的唯一载体。
- **状态机塞进 `probeSource`**：网络函数不认识注册表，塞进去不是把它改成认识注册表（跨层），就是在调用点再抄一份算式。

## 代价

- `sources.json` 多一个可选字段 `probeReview`；旧库缺键即无排期，读侧按 `undefined` 处理，不写迁移脚本。
- `verified` 保留结论意味着「刚失败但结论仍可用」的源不进待办，用户要看见这次失败得看 `statusDetail`。
- `verified` 源在探针窗口内进程终止：盘上只剩 `probing`，加载期归一为 `review`（`attempts` 保留）——上次的可用结论不保留，恢复要按复核排期重验。
- 两轮后批量不再自动复探，需人工行内试跑；这是两档上限换来的确定性。
- 任务态计数（`src/shared/wire.ts` 的 `JobState.counts`）带 `review` 槽：试跑卡直接读它，`done − ok − failed − review` 只是未归类余量、不再是 review 的上界。
- `ProbeSnapshot` 不带 `lastProbedAt`：取消回退读注册表现值，快照只保管上一代状态与代次。
- `broken` 遇网络类失败转 `review` 这一格在 `tests/services/sources/probe-state.test.ts` 有逐格断言，不只靠共用分支。

锚点：`src/shared/wire.ts` 的 `SOURCE_STATUSES` / `SourceStatus` / `ProbeErrorKind` / `PROBE_ERROR_KINDS`；`src/services/types.ts` 的 `ProbeReview`；`src/services/sources/probe.ts` 的 `probeSource` / `beginProbe` / `abortProbe` / `reviewDueOf` / `applyProbeResult` / `REVIEW_BACKOFF_MS` / `REVIEW_MAX_ROUNDS`；`src/services/sources/sources.ts` 的 `SourceRegistry.load` 与 `setStatus`；`src/services/local/import-job.ts`；`src/services/reading/reading.ts` 的 `probe`；`src/client/sources/source-list.ts` 的 `filterByStatus`；`src/shared/wire.ts` 的 `SourceProbeReply`（`src/api/dispatch.ts` 的 `sourceProbe` 回执）；`src/client/copy/sources.ts` 的 `SOURCE_STATUS_LABEL`；`tests/services/sources/probe-state.test.ts`；`tests/services/sources/sources.test.ts`；`tests/services/local/import-job.test.ts`；`tests/api/dispatch-sources.test.ts`；`tests/client/wiring-shelf.test.tsx`；`tests/shared/wire-builders.test.ts`；`tests/legado-coverage/matrix.ts` 的 `k-source-status`；`ADR-0013`；`ADR-0017`。
