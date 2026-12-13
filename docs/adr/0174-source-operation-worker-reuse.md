# 书源 JS 按「源操作」复用一枚 worker，不再按 eval 起一次性 worker

Status: accepted

书源 JS 的 `java.ajax` 需要同步语义，只能靠 worker + SAB 桥；但旧实现把 worker 的生命周期绑在**单次 eval** 上，
20 源搜索会起数百枚一次性 worker，worker 启动/编译把事件循环 p99 推到数百毫秒。决定：引入**源操作帧**
（`withSourceRuntime`），一次 search / probe / explore / 详情 / 目录 / 正文 / 登录内的所有求值共用同一枚 worker，
操作结束即 terminate；不跨源、不跨操作池化。

## 背景

`ADR-0005` 定的同步桥是对的：worker 里 `Atomics.wait`，主线程经 message 唤醒后服务 SAB。问题在**粒度**——
`SYNC_WORKER_RE` 只决定「这段脚本要不要进 worker」，而每次进来都 `new Worker(...)` 并把 bootstrap / jsLib / code
全塞进 `workerData`，求值完成即 `terminate()`。一次单源搜索里的列表页、逐条字段、详情补全可能触发几十次求值，
20 源并发就是几百枚 worker 的启停；这些启停全在主线程调度，长任务与 p99 都记在这一档上。

同时，普通 `@js`（不含 `java.ajax`）仍在主线程 `vm` 跑；CPU 密集脚本直接占住主线程（基线里单次求值墙钟
≈190ms）。这与「20 源并发不卡面板」的目标冲突。

## 决定

1. **操作的边界是服务动词，不是 eval**：`ReadingService` 的 `searchOne` / `probe` / `getDetail` / `getToc` /
   `getNavigation` / `getChapterContent` / `readChapter` 各自包一层 `withSourceRuntime`。嵌套动词（`readChapter`
   里的 `getToc`）复用外层帧；帧结束（含异常）立即 `dispose()`。
2. **帧内一切可过界的求值都进 worker**：`evalJsCore` 在帧内且 `depth === 0` 且没有 `resultHost` 时，把整段求值
   交给帧的 worker（不再只认 `java.ajax` 形态）；`init.syncAjax` 置 true，脚本语义不变。**每次求值仍新建 vm
   context**，只有 bootstrap / jsLib 的**编译**在 worker 内按文本缓存。
3. **重入不进同一枚 worker**：worker 服务宿主调用期间正阻塞在 `Atomics.wait`，不能再执行一段。`nestHostCall`
   在宿主调用期间把帧的 `depth` 加一；此时 `evalJsCore` 退回主线程/一次性 worker。`java.getString*`、
   `loginCheckJs`、动态头这些回调因此不会死锁。
4. **活宿主对象不过界**：`loginCheckJs` 的 `resultHost` 是带方法的宿主响应对象，过不了 worker 边界；这类求值
   留在主线程（`runtimeEligible` 显式排除），其余 `resultMap` / `resultLive` 等可序列化绑定照常进 worker。
5. **失败半径不变**：脚本层超时（worker 内 vm timeout）只废本次求值，worker 继续服务同操作后续字段；
   传输层超时/崩溃才 terminate，帧在下次求值时换一枚新 worker（`isDead()`）。错误分类仍是
   `JsSandboxError` / `RuntimeTimeoutError` 两个口，前缀映射沿用同一张表。
6. **传输层只留一份实现**：SAB 布局、RPC 服务、超时判定、worker 源码全部搬进 `worker-session.ts`；一次性路径
   与帧路径共用它。`runInContextVm` / `sanitizeForPost` 搬进闭包自由的 `vm-body.ts`，避免
   `js-sandbox ↔ worker-session` 的值环。

## 边界

- 不跨源复用、不池化到下一次操作：worker 只活在一次源操作里；并发容量由调用方（`searchParallel`）决定，
  engine 不 import services/config。
- 不用子进程：同步 `java.ajax` 依赖 `SharedArrayBuffer`，跨进程不成立（原判据见 `ADR-0005`）。
- worker 不是安全沙箱：它只给故障/资源隔离；JS 层防御仍靠 vm realm 与锁死的宿主入口。
- `resultHost` 求值（loginCheckJs）仍在主线程；本决定不把它改造成可过界的响应对象。
- 每枚活跃 worker 持有 4MB + 16MB 两块 SAB（外部内存，`resourceLimits` 管不到）；按操作复用意味着同一时刻
  最多「并发源操作数」枚 SAB 在场。

## 被否方案

- **全局 worker 池 / 跨源复用**：同进程 worker 之间没有语义隔离，A 源的脚本状态、cookie 垫片、jsLib 都可能
  带进 B 源；一次超时也会污染池。按操作拆开是隔离的最小代价。
- **per-eval 预热/复用单枚 worker**：启动成本仍在每次 eval 上，只是把 `terminate()` 挪后；且同一 worker 连续
  执行不同源操作会让失败半径跨源。
- **把工作线程换成子进程**：换不到同步 `java.ajax`，等于改书源契约。
- **只把 `java.ajax` 求值留在 worker，其余照旧**：CPU 密集 `@js` 仍占主线程，长任务目标不成立。

锚点：`packages/engine/src/source-runtime.ts` 的 `withSourceRuntime` / `SourceRuntimeFrame` / `nestHostCall`；
`packages/engine/src/worker-session.ts` 的 `RuntimeWorker` / `RuntimeTimeoutError` / `RuntimeWorkerError`；
`packages/engine/src/vm-body.ts` 的 `runInContextVm` / `sanitizeForPost`；
`packages/engine/src/js-sandbox.ts` 的 `evalJsInRuntime` / `evalJsInWorker` / `runtimeEligible`；
`tests/engine/source-runtime.test.ts`；`tests/engine/event-loop-gate.test.ts`；`ADR-0005`。
