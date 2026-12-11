# 决策索引

现行只保留 15 篇**难逆、影响全局架构**的裁决；其余 163 篇历史裁决在 [`docs/archive/adr/INDEX.md`](../archive/adr/INDEX.md)，只作回查，不参与门禁。

写作与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。新增 ADR 前先问：它是否真的不可逆、且会影响不止一个模块；局部交互与文案细节不进这里。

| 篇 | 管什么 |
| --- | --- |
| [`0009`](./0009-wire-single-owner.md) | 跨半契约只有一个主人（`packages/shared/src/wire.ts`），抄本由测试与构建期门删掉 |
| [`0013`](./0013-single-atomic-write-queue.md) | 落盘只有一条按文件名排队的原子写；同步小文件例外 |
| [`0016`](./0016-error-two-tier-and-origin-fence.md) | 错误→HTTP 两分法与同源 fence（Origin + Host） |
| [`0018`](./0018-server-side-jobs-and-progress.md) | 在途工作归服务端：写任务一槽、搜索一槽；进度以带游标快照为真相 |
| [`0020`](./0020-host-contract-boundaries.md) | 与宿主的关系：工具前缀、peer 区间、类型窄镜像 |
| [`0021`](./0021-platform-modules-intersection.md) | 平台模块表取交集；浏览器半纯度门在构建期 throw |
| [`0023`](./0023-client-disposable-projection.md) | 浏览器半只留可丢弃投影，反馈落在点击处 |
| [`0053`](./0053-typescript-strict-tiers-and-lint-ownership.md) | TypeScript 严格档位一次开齐，`any` 归 ESLint 管；标准库边界（zustand / wire 零依赖） |
| [`0061`](./0061-import-failure-radius-by-subject.md) | 导入失败的半径等于判据的主语，结构文档之外不整本拒收 |
| [`0063`](./0063-radius-declared-by-subject.md) | 失败半径由主语声明、由出口符号数得着 |
| [`0109`](./0109-host-contract-types-borrowed.md) | 宿主契约类型只借不依赖（type-only + devDependencies） |
| [`0114`](./0114-feature-first-directories.md) | 目录按特性归堆：client 按功能、services 按子域、测试镜像源码 |
| [`0144`](./0144-agent-tool-exposure.md) | agent 工具按需暴露：三档活值配置，缺省按需 |
| [`0145`](./0145-rule-frontend-cst-ir.md) | 规则前端三层：词法 → 无损 CST → 语义 IR，lowering 收口成 Plan |
| [`0170`](./0170-egress-gateway-and-header-scope.md) | 书源出站按调用方分策略：source 逐跳判目的地，trusted 只给用户端点 |
