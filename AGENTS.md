# dsh-novel — 给 agent 的工作须知

DeepSeek Harness（DSH）的「小说」插件：导入 legado 书源 → 聚合搜索 → 书架 → 连续滚动阅读，并给 AI 助手六个小说工具（全部锁 `dshnovel_` 前缀；宿主对工具重名直接抛错，前缀是硬边界，名字集合由 `tests/server/tools/tools.test.ts` 钉住）。双半产物：Node 半（Cordis 插件 + `/novel-api`，`packages/engine` + `packages/server/src/{services,api,tools}` + `packages/server/src/config.ts` 配置缝）与浏览器半（左侧栏「小说」全局面板：书架 / 书城 / 书源管理 / 设置四 tab，`packages/client/src`）。

## 反过度设计三法则

1. **三次法则**：同一段逻辑没出现 3 次，不提前抽 Adapter、Machine、抽象基类或通用框架。先写直白代码。
2. **文件密度**：业务文件尽量 150–400 行；不把连贯逻辑拆成若干 30 行微文件，不留 10–30 行纯转发壳，不为 1–2 个文件单开顶层目录。
3. **标准库优先**：请求 / 配置校验用 `zod` / `valibot`，跨组件状态用 `zustand`，样式用 `.css` / CSS Modules；不手写 Schema DSL、store 订阅脚手架或 CSS-in-TS 拼装。

重构期间对外 HTTP 路由契约、用户可见功能与数据存储格式保持向后兼容。

## 先读哪份

| 你要回答的问题                             | 读                                                                |
| ------------------------------------------ | ----------------------------------------------------------------- |
| 用户怎么装、怎么用、数据在哪、界面长什么样 | `README.md`                                                       |
| 系统分成哪几块、核心数据怎么流、改动先看哪 | `ARCHITECTURE.md`                                                 |
| 怎么构建、怎么验、怎么提交、有哪些环境坑   | 本文                                                              |
| 每个版本改了什么、升级注意                 | `CHANGELOG.md`                                                    |
| 当初为什么这么定、否掉了什么               | `docs/adr/`（全量索引；ADR 记决策当时，正文与锚点不回改）         |

**一条事实只住一个家**：代码与测试是最终真相；文档与代码冲突时改文档。写第二份之前先搜一遍仓内引用。

## 构建与本地调试

```powershell
pnpm install
pnpm build        # 构建 packages/plugin/lib/（Node 半 + 浏览器半 + 两份单文件声明）；改源码后、重启宿主前必须跑
pnpm dev          # = tsdown --watch，日常开发挂着
```

`packages/plugin/lib/` 是构建产物且不入库：任何从源码目录链进 profile 的安装方式都不会替你构建它——先 `pnpm build`，否则整个插件树拒绝挂载（`plugin tree failed to load` + `ERR_MODULE_NOT_FOUND`）。`dsh plugin add link:<路径>` 指向 `packages/plugin/`（发布包根），只建目录链接，pnpm 不会在对端执行 `prepare`。

改动生效分两半：**浏览器半**（`packages/client/src/`）由宿主 HMR 在 `packages/plugin/lib/client.js` mtime / size 变化时热推；**Node 半**必须重启宿主。

## 必须过的门

```powershell
pnpm typecheck     # tsc --noEmit；必须与 pnpm test 同批跑
pnpm lint          # 类型感知 ESLint + eslint-plugin-boundaries（分层/wire 纯度/前端方向/egress 白名单）
pnpm test          # node + client 两个 project
pnpm build         # tsdown 双产物 + 纯度门
pnpm format:check  # biome 排版检查
pnpm gates         # 一次跑完上面 + test:pack + test:compat；CI 与发版共用
pnpm test:e2e      # 需 DSH_BROWSER_GATE=1；e2e/ 真浏览器用户流程，不进默认门
```

1. **`pnpm test` 与 `pnpm typecheck` 同批跑**：tests 在 tsconfig 内而 vitest 不查类型；props 缝加宽而某个测试文件没跟上，只有 tsc 抓得住。`pnpm test` 全绿只证明引擎 / 服务 / 契约 / 前端逻辑：**不证明**任何真实站点可用性，也不证明安装链路。
2. **`pnpm lint`**：显式 `any`、`any` 扩散（`no-unsafe-*`）、悬浮 Promise、非空断言；仓内分层方向、wire 纯度、前端方向表与 trusted egress 白名单由 `eslint.config.ts` 的 boundaries 规则与核心 `no-restricted-imports` / `no-restricted-syntax` 把。值环与动态 import 白名单由 `tests/boundaries.test.ts` 随 `pnpm test` 把。
3. **`pnpm format:check`**：排版归 biome（2 空格 / 单引号 / 无分号 / 120 列）；ESLint 不管排版。豁免三类：`tests/legado-coverage/matrix.ts`（一行一记录的表）、`packages/engine/src/js-protocol.ts`（被证据门按字面引用）、`cordis.patch.yml`（被打包门钉引号形状）。
4. **真链路门控**：改动抓取 / 规则引擎 / 打包链路，或改相关性判据 / 按书归并时，按 `README.md`「验证」跑对应那条，并把结论**如实**写进汇报。`DSH_REPROBE` 只验搜索面；正文口径是 `DSH_CONTENT_AUDIT`；`DSH_SEARCH_FILTER_AUDIT` 唯一断言是判据自洽；`DSH_BROWSER_GATE` 不联网，跑 `e2e/` 用户流程与 `tests/browser/` 的本机渲染/几何。
5. **legado 兼容两门**（`pnpm test` 默认跑）：`status-evidence` 逐行验证据可回查；`bridge-surface` 核名册 / 沙箱 / 桩。格式字段覆盖读数由 `DSH_PARSE_CENSUS` 报告，不进默认门。
6. **取门的退出码，别看管道说了什么**：跑门与提交必须是两条命令。
7. **跑 `pnpm test` 前确认依赖装全**：缺 `jsdom` / `@testing-library/react` 会让前端测试文件假红。

## 测试分层

单元测试只给纯函数、算法、解析器、状态机与边界规则；集成测试从路由入口或整块 Feature 面板发起，配真实临时目录或仅网络边界 mock；端到端用户流程住 `e2e/`（Playwright，`DSH_BROWSER_GATE`），几何/布局门仍读 `tests/browser/`（真浏览器量渲染与几何）。不为薄 hook、胶水代码、纯转发组件写 1:1 镜像单测，也不断言私有函数的调用顺序。检查注释写法、文档锚点、术语表、文案字面量的元测试已退役，不要加回来。

目录口径：业务测试按 `tests/<包名>/<src 子目录>` 镜像源码；`tests/` 根目录只放跨模块横切门（`boundaries` / `packaging` / 各类 audit），不放业务逻辑。

集成主链路住 `tests/integration/`（书源 → 搜索 → 书架 → 阅读、书源管理、本地书、听书、导出、搜索聚合 / 游标、能力授权、任务 / 错误契约）与 `tests/client/integration/`（面板级读、书源、设置、书城、听书、导出、搜索、阅读偏好）；新增用户可见主流程时优先往这两处加一条完整链路，而不是给每个 hook 补镜像。

## 硬约束

- **wire 单点**：路由名、值形状与写路由的 body 形状（构造器 + 读口）只住 `packages/shared/src/wire.ts` 与同目录 `wire-` 前缀模块；`wire.ts` 是唯一入口（barrel），Node 半与浏览器半消费同一份。
- **书目字段集**：加 / 改书架元数据字段 = 改 `packages/shared/src/wire.ts` 的 `SHELF_META` + `pickShelfMeta`；工具面投影由 `tests/server/tools/schema-contract.test.ts` 的 `_ShelfWire` 逼你选投影或排除，别在各处写逐字段 `typeof` 筛键的抄本。
- **宁炸不猜**：认不出的规则语法在**解析期**抛 `UnsupportedRuleError`，带段级定位；空结果冒充失败是最高罪。判「不适用」必须写理由。
- **失败半径等于判据的主语**：一份文档 / 一条声明 / 一处资源读不出，后果只能作用在那一格，**每格都留痕**；判据只住 `packages/epub/src/findings.ts` 的 `FINDING_RADII`，整本拒收只走 `packages/epub/src/errors.ts` 的 `rejectBook` / `bookError` 两个具名出口（`tests/epub/epub-failure-radius.test.ts`）。
- **取值规约**：取位失败 → Miss、解析到空集合 → 空 List，两种值绝不折叠；唯一实现 `packages/engine/src/select.ts` 的 `reducePicked`。
- **纯度门**：`packages/client/src/**` 的运行时 import 只能来自平台模块表（`react`）或构建期内联的依赖（`zustand/vanilla`）；宿主契约类型只许 `import type` 借；读宿主可选服务只经 `ctx.get(名字)`——`ctx.<service>` 对未 inject 的服务会抛。`packages/shared/src/wire.ts` 与同目录 `wire-` 模块保持零**外部**运行时依赖。构建成败由 `packages/plugin/tsdown.config.ts` 的 `dsh-novel-bundle-purity` 把住。
- **兼容性事实单源**：宿主 peer 区间与实测名单的事实源是 `package.json`；README 与徽章是投影，由 `tests/packaging.test.ts` 与评审核对。
- **客户端文案单点**：`packages/client/src/**` 的可见文案只住 `packages/client/src/copy/**`，组件经 `useCopy()` 取词；宿主 locale 可选读（`ctx.get('locale')`），缺席回退中文。原 `copy-guard` 机器门已退役，靠评审把。
- **样式**：样式只住 `packages/client/src/styles/*.css`；`styles.tsx` 只做次序拼装、几何量代入与注入，不写规则。

## 提交 / PR / 发版

- **提交信息**用 conventional commits：`type(scope): 描述`；`type` ∈ `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `build` / `perf`；描述用中文、动词前置、不写句号；一个提交只做一类改动，正文讲为什么。过程计划、审查草稿、一次性采样脚本不入库（留本机 `.superpowers/`）；真链路审计与发版辅助脚本住 `scripts/`。
- **提交前**至少同批跑 `pnpm typecheck`、`pnpm lint`、`pnpm test` 并确认退出码；改抓取 / 规则引擎 / 打包链路时加跑对应真链路门；行为变化同步更新测试与文档；架构级决定写 ADR（格式 `docs/adr/ADR-FORMAT.md`）。
- **工单住 GitHub Issues**，用 `gh` CLI：`gh issue create/view/list/comment/edit/close`；仓库从 `git remote -v` 推断。**外部 PR 不是功能请求入口**，功能请求走 Issue；`#42` 先 `gh pr view 42`，失败再 `gh issue view 42`。
- **Triage 标签**：`needs-triage`（维护者评估）/ `needs-info`（等补充）/ `ready-for-agent`（可交 AFK agent）/ `ready-for-human` / `wontfix`。
- **发版边界**：版本号、tag 与 `npm publish` 由维护者执行，贡献者不要自行 bump 或发布。`V*` tag push 触发发版工作流（校验 tag = 版本 → `pnpm gates` → `pnpm pack` → 挂 GitHub Release）；`npm publish` 在 CI 外手动执行。发版前跑 `pnpm gates` 并更新 `CHANGELOG.md`（未发布改动不预写）；`files` 是精确清单，构建多出产物就同步加。贡献按 Apache-2.0。

## 文档与格式

- **只有四份文档**：`README.md`（用户）、`ARCHITECTURE.md`（开发者，≤200 行，只画模块关系与数据流）、`AGENTS.md`（本文）、`CHANGELOG.md`。`docs/DETAIL*.md` 与 `docs/preview*.svg` 是宿主插件详情页的插图资产（`locale/*.json` 的 `meta.detail` 点名，`package.json#files` 精确列出），不是文档。
- **ADR 准入门槛**：只记同时满足难逆、无上下文会让人惊讶、当初真有过替代方案的决策；不设篇数上限，也没有归档目录。被取代的篇目原地标 `Status: superseded by NNNN`、正文保留，不搬走；`docs/adr/README.md` 的编号表每篇恰好一行。别为按钮位置、局部交互、bug 修复或文案新建 ADR。ADR 记决策当时的位置，正文与锚点都不回改——现行结构与路径以 `ARCHITECTURE.md` 为准。
- **文档一致性靠评审**：改路径、符号或 ADR 编号时同批搜一遍引用；原 `docs-liveness` / `context-terms` / `doc-anchors` / `copy-guard` 元测试已退役，不要加回来。
- **排版**：新代码交给 `pnpm format`（biome）；ESLint 不管排版。

## 术语

命名新概念前先查这里；自造同义词会让同一概念长出第二份抄本。

| 词              | 含义                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 书源            | 一个 legado 规则包：某站点的搜索 / 详情 / 目录 / 正文取值规则与登录态载体（规则，不是站点本身）                           |
| 方言            | 书源导出的三种形态：legado 平铺 / legado 对象 / Native（android-ebook）                                                   |
| 规则字段表      | 书源规则字段的登记处，一个模型键一行；导入、方言映射、展平、配对都从它派生                                                |
| 存量收敛        | 已落盘书源按 raw 收敛到当前模型形状的唯一机械（触发点只有 `SourceRegistry.load`）                                         |
| 取值链          | `\|\|` 分支、组合符与终端（`@text` / `@href` / `@html`…）构成的链                                                         |
| 净化尾 / 片级尾 | `##pattern##replacement` 是净化尾；其后的 JS 区独立成「片」，按片序求值                                                   |
| Miss / 空 List  | 取位失败与解析到空集合是两种值，任何一处都不许折叠                                                                        |
| 段级定位        | 规则错误必须带段号与片段，不许只给一句「解析失败」                                                                        |
| 失败半径        | 一份文档 / 一条声明 / 一处资源读不出时，后果只作用在那一格（`FINDING_RADII`）                                             |
| 架位            | 书架上的一条记录，凭 `bookKey` 认；不是一本书的全局身份                                                                   |
| 参与集          | 一次聚合搜索/浏览被允许参与的源集合（界面 / 发现面 / AI 工具面各一个谓词）                                                |
| 作品视图        | 搜索结果按「书」归并后的呈现层视图；不碰书的身份与架位                                                                    |
| 可丢弃投影      | 客户端只为跨卸载存活的现场镜像；真相始终在 Node 半                                                                        |
| 现场            | 模块级的跨卸载状态（路由、筛选、任务镜像、播放会话），各自持 seq / 代际守卫                                               |
| 阅读场景        | 阅读器的当场面与注释载荷、返回句柄、Esc 命令、离开一问与入架写入（`ReaderScene`）                                         |
| 听书缺省        | 起播参数四格生效值的来源裁决：链序 = 优先级、读时求值、逐格失败半径                                                       |
| 段合成          | 听书一个播放单元的合成：缓存命中即回执、同键在途合并、取消位沿合并槽下传                                                  |
| 能力表          | 一个源被授予的外部能力：`net` / `cookie` / `webview` / `cpuMs` / `memoryMb` / `filesystem`                                |
| 同站 / PSL      | 同站 = 同一 eTLD+1；跨站 = 不同 eTLD+1 或端口不同（cookie 无端口维度，见 `ADR-0039`）                                     |
| DSH 组件        | `cordis.patch.yml` 的一条 `insert` row：独立 Loader entry / fiber，可单独启停；一个 npm 包可声明多条，不等于 workspace 包 |
| workspace 包    | `packages/*` 的构建期内部包；DSH 不可见；最终仍汇总成一个 npm 包                                                          |

## 实现前先验

- 宿主公开面以 `tsdown.config.ts` 的 `PLATFORM_MODULES` 与宿主发布物为准；不要从历史日志或旧 ADR 的路径抄平台模块名。
- 改动前先看 `docs/adr/` 有没有相关裁决；翻案按 `docs/adr/ADR-FORMAT.md` 落字。
- 命名新概念前先查上面的「术语」；输出里点名领域概念时用词表里的词。

## 环境坑

- **`packages/plugin/lib/` 是构建产物且不入库**：先 `pnpm build`，否则整个插件树拒绝挂载。
- **改动生效分两半**：浏览器半由宿主 HMR 热推，Node 半必须重启宿主。
- **出站代理**：DSH 的 Node 进程走 undici，**不读系统代理**；只有代理能到的站点必须在插件里配 `proxyUrl`，否则表现为「浏览器能开、插件打不开」。
- **运行时数据不在仓库**：书源 / 书架 / 缓存 / 本地书住 `$DSH_HOME/novel/`（缺省 `~/.dsh/novel/`；`dataDir` 可改）。
- **`tests/replay/report.md` 是跑门产物**：`pnpm test:compat` 每次覆盖写，已 gitignore；分母是 fixture，不是站点可用率。
- **测试环境的 Node 下限比插件高**：`jsdom@31` 的 engines 不含 23.x / 25.x；仓里跑 `pnpm test` 要走 24 线 ≥24.15、22 线 ≥22.22.2 或 26+。不要为一条 devDependency 抬高插件的 `engines`。
- **Windows 沙箱下 node 子进程 spawn 一律 EPERM**：vitest 起 esbuild 服务会撞上，换不受限环境。
- **冒烟启动宿主时日志里带 token 的 URL 是活凭据**：别留在日志或会话输出里，测完删文件。
- **`scripts/` 与 lint 配置入口都是 TS**：脚本靠 Node 原生类型剥离直接跑（不能写不可擦除语法）；`eslint.config.ts` 由 `jiti` 加载。

## Agent skills

- **Issue tracker**：GitHub Issues / `gh` CLI（约定见本文「提交 / PR / 发版」）。
- **Triage labels**：五角色标签串见本文同节。
- **Domain docs**：单上下文——本文「术语」+ `docs/adr/`；输出点名概念用词表里的词，别漂到自造同义词。与既有 ADR 矛盾时显式挑明，别静默覆盖。
