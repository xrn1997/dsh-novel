# dsh-novel — Agent 与贡献者工作须知

DeepSeek Harness（DSH）的「小说」插件：导入 legado 书源 → 聚合搜索 → 书架 → 连续滚动 / 翻页 / 摸鱼阅读，并给 AI 助手六个 `dshnovel_` 工具。双半产物：Node 半（Cordis 插件 + `/novel-api`）与浏览器半（左侧栏「小说」面板：书架 / 书城 / 书源管理 / 设置四 tab）。

## 0. 权威与规则写法

**优先级** `[人工]`：代码 / 测试 / `package.json` > `ARCHITECTURE.md`（结构与不变量）> 本文件（流程）> `README.md`、`CHANGELOG.md`（投影）。冲突时改低优先级那份。ADR 不在链上：它记 why 与决策当时的事实，现行事实以代码与 `ARCHITECTURE.md` 为准。

**规则写法** `[人工]`：一条规则一行、祈使句；约束类规则标 `[门]` 或 `[人工]`；**写规则不写位置**——落点、符号与数值都住事实源（结构与契约落点去 `ARCHITECTURE.md`，命令去根 `package.json`、兼容窗口去 `packages/plugin/package.json`，局部口径去代码头注与测试，why 去 ADR），本文件只留规则、必须调用的 API 名与可执行命令。

**文档预算** `[门]`：常驻文档的行数与字符数预算由 `tests/doc-budget.test.ts` 守；超限先删重复、再压缩，提额理由写进提交。

## 1. 去哪读

| 想知道                       | 去哪读                                    |
| ---------------------------- | ----------------------------------------- |
| 命令与门入口                 | `package.json` 的 `scripts`               |
| 兼容窗口与真机账本           | `packages/plugin/package.json`            |
| 结构、依赖方向、不变量、术语 | `ARCHITECTURE.md`                         |
| 决策的 why 与被否方案        | `docs/adr/`（先看导读与 `ADR-FORMAT.md`） |
| 流程、门与环境约束           | 本文件                                    |
| 读数与局部口径               | 测试与代码头注                            |
| 用户可见变化                 | `CHANGELOG.md`                            |
| 用法与安装                   | `README.md`                               |

动手前按 `docs/adr/README.md` 导读查相关决定，翻案也先判断是否需要新篇。命名新概念前查 `ARCHITECTURE.md` 的「术语」一节。

## 2. 构建与门

- **唯一门入口** `[门]`：`pnpm gates`；脚本清单以 `package.json` 为准，本文件不抄全表。CI 与发版共用这条入口。
- **构建顺序** `[门]`：先出 JS，再出类型声明；`pnpm build` 已封装，改源码后、重启宿主前必须跑。
- **构建产物** `[人工]`：`packages/plugin/lib/` 是构建产物且不入库；从源码目录链进 profile 前先 `pnpm build`，否则整个插件树拒绝挂载（`plugin tree failed to load` + `ERR_MODULE_NOT_FOUND`）。
- **link 安装** `[人工]`：`dsh plugin add link:<路径>` 指向 `packages/plugin/`（发布包根），只建目录链接；pnpm 不会在对端执行 `prepare`。
- **生效边界** `[人工]`：浏览器半（`packages/client/src/`）由宿主 HMR 在 `packages/plugin/lib/client.js` mtime / size 变化时热推；Node 半必须重启宿主。
- **开发挂载** `[人工]`：日常改代码挂 `pnpm dev`（`tsdown --watch`）；它只出 JS，要类型声明再跑 `pnpm build`。
- **同批跑类型与测试** `[门]`：`pnpm test` 与 `pnpm typecheck` 同批跑。tests 在 tsconfig 内而 vitest 不查类型；props 缝加宽而某个测试文件没跟上，只有 tsc 抓得住。
- **工具分工** `[门]`（`ADR-0053`）：`tsc` 管类型形状；ESLint 管显式 `any` / `any` 扩散 / 悬浮 Promise / 非空断言与 `boundaries` 分层；biome 管排版；行为、契约与集成归 vitest；值依赖环与动态 import 白名单归 `tests/boundaries.test.ts`；构建期纯度归 `packages/plugin/tsdown.config.ts` 的 `dsh-novel-bundle-purity`；包形与兼容声明归 `tests/packaging.test.ts`。
- **扩展名** `[门]`：`packages/*/src/**` 的相对 import 写 `.js`、不写 `.ts`；`scripts/**` 写 `.ts`（Node 原生类型剥离直接跑）。
- **退出码** `[人工]`：跑门看退出码，别被管道吞掉；跑门与提交分两条命令。
- **全绿的边界** `[人工]`：`pnpm test` 全绿只证明引擎 / 服务 / 契约 / 前端逻辑，**不证明**任何真实站点可用性，也不证明安装链路。
- **依赖装全** `[人工]`：跑 `pnpm test` 前确认依赖装全；缺 `jsdom` / `@testing-library/react` 会让前端测试文件假红。
- **legado 兼容两门** `[门]`（`pnpm test` 默认跑）：`status-evidence` 逐行验证据可回查；`bridge-surface` 核名册 / 沙箱 / 桩。格式字段覆盖读数由 `DSH_PARSE_CENSUS` 报告，不进默认门。

### 真链路门控命令

不进 CI，开发机上手动跑（PowerShell 口径）。报告类门只出读数、不设通过率断言，结论靠人判。

```powershell
$env:DSH_REPROBE='1'; pnpm vitest run tests/reprobe.test.ts                       # 搜索面
$env:DSH_CONTENT_AUDIT='1'; pnpm vitest run tests/content-audit.test.ts           # 正文审计（报告）
$env:DSH_SEARCH_FILTER_AUDIT='1'; pnpm vitest run tests/search-relevance-audit.test.ts  # 相关性（判据自洽）
$env:DSH_PARSE_CENSUS='1'; pnpm vitest run tests/engine/parse-census.test.ts      # 解析面普查（报告）
$env:DSH_WEBVIEW='1'; pnpm vitest run tests/server/services/http/webview.test.ts  # 真浏览器 WebView
$env:DSH_INSTALL_CHECK='1'; pnpm vitest run tests/packaging-install.test.ts       # 真装载链路
$env:DSH_CAPABILITY_GATE='1'; pnpm vitest run tests/server/services/sources/capability-gate.test.ts  # 能力关门（默认拒 → 授予 → 撤销）
$env:DSH_IMPORT_PERF='1'; pnpm vitest run tests/server/services/local/import-longtask-gate.test.ts    # 大 TXT / EPUB 导入长任务
$env:DSH_BROWSER_GATE='1'; pnpm vitest run tests/browser   # 本机渲染/几何
pnpm test:e2e                                              # e2e（同会话 env 仍生效）
```

其余本机审计门（`DSH_EVENT_LOOP` / `DSH_RULE_*` / `DSH_EPUB_CORPUS` / `DSH_AUDIT_*`）同样是显式开启的报告门，开关注释住对应测试文件；维护脚本 `scripts/tts-live.ts` 按 `--help` 使用。

## 3. 硬约束

- **不变量** `[人工]`：动写路径（导入 / 搜索 / 书架 / 阅读 / 本地书 / 听书 / 导出）前逐条核对 `ARCHITECTURE.md`「不变量」的 I1–I10；任何改动不得破坏。
- **改通道先改契约** `[人工]`：增改 HTTP 段先改共享契约（段名、值形状、body 构造器，I1），再改两端；body 读口只被 Node 半 import，不进浏览器 bundle（落点见 `ARCHITECTURE.md` 的 I1）。
- **浏览器半激活** `[人工]`：读宿主可选服务只经 `ctx.get(名字)`；迟到服务走 `ctx.inject([...])`；`ctx.<service>` 对未 inject 的服务会抛并带走整个 client fiber。
- **注册落点** `[门]`：槽位注册只在组合根一处（落点见 `ARCHITECTURE.md`「浏览器半」）；只挂官方已声明的槽位，不碰宿主私有 DOM。
- **宿主类型边界** `[门]`：宿主契约类型只许在 `devDependencies` 精确钉版并以 `import type` 借（禁值 import，禁进 `dependencies` / `peerDependencies`）；`declare module` 只在 `ADR-0109` 给的理由下使用，没有类型包的面继续本地窄镜像。
- **前缀与名单** `[门]`：对外注册名带插件专属前缀；工具名字集合由门钉住（I7）。
- **书目字段集** `[人工]`：加 / 改书架元数据字段时同批更新字段集、取值投影与工具面投影，并让工具面显式选择或排除；别在各处写逐字段 `typeof` 筛键的抄本（I2）。
- **宁炸不猜** `[人工]`：认不出的规则语法在解析期抛 `UnsupportedRuleError`，带段级定位；空结果冒充失败是最高罪。判「不适用」必须写理由（I3）。
- **失败半径** `[人工]`：一份文档 / 一条声明 / 一处资源读不出，后果只能作用在那一格；整本拒收只走 `rejectBook` / `bookError`（I4）。
- **兼容性事实单源** `[门]`：安装闸 `engines.dsh`、同窗回退的 peer 与实测名单的事实源是 `packages/plugin/package.json`；README 与徽章是投影，由包形门核对（I8）。
- **客户端文案与样式** `[人工]`：可见文案只住客户端文案字典，组件经 `useCopy()` 取词；样式只住 `.css`，注入器不写规则（I9）。
- **落盘** `[人工]`：源清单与书架只走按文件名排队的原子写；「不存在」与「损坏」不折叠；不为将来预造存储层（I10）。

## 4. 编码与测试

- **内聚与栈** `[人工]`：同一段逻辑没出现 3 次，不提前抽 Adapter、Machine、抽象基类或通用框架；业务文件尽量 150–400 行，不拆成 30 行微文件，不留纯转发壳，不为 1–2 个文件单开顶层目录。
- **标准库优先** `[人工]`：请求体与线上值形状用 `zod`，配置 schema 走宿主 `schemastery`（Cordis 装配契约）；跨组件状态用 `zustand`，样式用 `.css`；不手写 Schema DSL、store 订阅脚手架或 CSS-in-TS 拼装。
- **测试布局** `[人工]`：单一 vitest 配置，`node` 与 `client`（jsdom）是默认门的两条腿，`compat` / `pack` / `e2e` / `bench` 显式选跑；业务测试按 `tests/<包名>/<src 子目录>` 镜像源码，`tests/` 根目录只放跨模块横切门（`boundaries` / `packaging` / 各类 audit）与基准（`bench/`），不放业务逻辑。
- **测试重心** `[人工]`：单元测试只给纯函数、算法、解析器、状态机与边界规则；集成测试从路由入口或整块 Feature 面板发起，配真实临时目录或仅网络边界 mock。
- **集成主链路** `[人工]`：住 `tests/integration/`（书源 → 搜索 → 书架 → 阅读、书源管理、本地书、听书、导出、搜索聚合 / 游标、能力授权、任务 / 错误契约）与 `tests/client/integration/`（面板级读、书源、设置、书城、听书、导出、搜索、阅读偏好）；新增用户可见主流程时优先往这两处加一条完整链路。
- **e2e 运行** `[人工]`：`pnpm test:e2e` 需 `DSH_BROWSER_GATE=1`；不带时整门跳过，CI 不跑本层。
- **界面测试边界** `[人工]`：只判用户可见后果与语义契约（role / 可访问名 / `data-*` 钩子），不判类名、CSS 文本、DOM 包裹层与截图；界面焕新不该让测试红，只有行为、安全或可及性变化才改测试。
- **不为薄层写镜像** `[人工]`：不为薄 hook、胶水代码、纯转发组件写 1:1 镜像单测，也不断言私有函数的调用顺序。
- **不写元测试** `[人工]`：检查注释写法、文档锚点、术语表、文案字面量的元测试已退役，不要加回来。
- **覆盖矩阵 note** `[人工]`：`tests/legado-coverage/matrix.ts` 每行的 `note` 只写本仓当前口径、注意事项与挂在读数上的时效锚；取证经过、复核轮次与未实测推论是日志，不入库。

## 5. 真机验证

1. **隔离 home 启动**：把 `DSH_HOME` 指向临时目录，用临时 profile 启动宿主（`dsh --profile <名>`；Web 端启动 flag 以宿主发布物为准）；确认页面加载、四个 tab 与侧栏入口注册、控制台零 error / warn。
2. **书源链路**：导入一个脱敏书源 → 验证 → 搜索 → 打开详情 → 读一章；失败源必须逐家点名错误码与原文，不能折成空结果。
3. **本地书链路**：分别导入 TXT 与 EPUB；核对有损导入的「导入说明」逐条留痕，坏容器整本拒收并点名原因；删除本地书确认磁盘副本同步清理。
4. **听书链路**：内置朗读起播 → 切段 / 跳章 / 停止；离开阅读器后浮窗续播；有订阅引擎时核对 T0 / T1 / T2 档位与演员表纠错。
5. **能力关门**：WebView 源默认报「未获授权」→ 设置页授予 → 请求放行 → 撤销后下一次请求立即拒绝；局域网能力同口径。
6. **代理**：只有代理可达的站点必须配 `proxyUrl`；不配时应表现为网络错误，而不是静默空结果。

冒烟启动宿主时日志里带 token 的 URL 是活凭据；别留在日志或会话输出里，测完删文件。

## 6. 宿主换代复核

- **公开面** `[人工]`：宿主公开面以 `packages/plugin/tsdown.config.ts` 的 `PLATFORM_MODULES` 与宿主发布物为准；不要从历史日志或旧 ADR 的路径抄平台模块名。
- **类型面** `[人工]`：编译所依的 `@deepseek-ai/dsh-tools` 与实测宿主同号（精确钉版）；宿主换代时先核 `engines.dsh` 窗口（peer 同窗回退）、工具投递与连接准入三条契约。
- **准入面** `[人工]`：`/novel-api` 的身份判据经注入子作用域取宿主准入句柄；裸读只作旧宿主后备（`ADR-0164`）。
- **工具投递** `[人工]`：新宿主按逐 agent 可见集投递，旧宿主退回逐 step 判据；两条都从同一份 `exposure.visible` 答案派生（`ADR-0163`）。
- **可选服务** `[人工]`：宿主 `locale` / `skills` / `llm` / `speechSynthesis` 等缺席时必须显式降级并留日志，不能留下永远不可达的入口。
- **清单落账** `[人工]`：真机账本与支持地板住 `packages/plugin/package.json`；包形变化同步 `tests/packaging.test.ts`。

## 7. 提交与协作

- **提交格式** `[人工]`：conventional commits `type(scope): 描述`；`type` ∈ `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `build` / `perf`；描述用中文、动词前置、不写句号；一个提交只做一类改动，正文讲为什么。
- **过程工件** `[人工]`：计划、审查草稿、一次性采样脚本只在本机（`.superpowers/`），不入库；真链路审计与发版辅助脚本住 `scripts/`。
- **工单与标签** `[人工]`：工单走 GitHub Issues（`gh` CLI），仓库从 `git remote -v` 推断；**外部 PR 不是功能请求入口**。Triage 标签：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。
- **发版权限** `[人工]`：版本号、tag 与 `npm publish` 由维护者执行，贡献者不要自行 bump 或发布。

## 8. 发版

1. 跑 `pnpm gates`，退出码 0；对照 `packages/plugin/package.json` 人工对齐 `README.md` 的兼容窗口、真机名单与徽章。
2. UI 有改动时重拍截图并同步 README 与详情页插图；README 的本地插图由 `tests/packaging.test.ts` 的「README 的本地插图随包发布」门校验。
3. 在 `CHANGELOG.md` 追加本版（新增 / 变更 / 修复 / 升级注意）；条目与版本号在同一次发版提交里写。
4. 提升 `packages/plugin/package.json` 版本 → 提交 → 推送 annotated tag `Vx.y.z`（release 工作流校验 tag = 版本、跑 `pnpm gates`、构建并挂 Release 资产）。
5. `npm publish`（`prepack` 跑构建与文档同步）；新增随包产物同步进 `files`。

## 9. 文档与 ADR

- **常驻文档 4 份** `[人工]`：`README.md`（用户投影）、`ARCHITECTURE.md`（结构、依赖、不变量与术语）、`AGENTS.md`（流程）、`CHANGELOG.md`（发布日志）。`packages/plugin/docs/DETAIL*.md` 与 `preview*.svg` 是宿主插件详情页的插图资产，不是文档。
- **一条事实只住一个家** `[人工]`：以「去哪读」表为准；其他文档只链接，投影处标「事实源：X」。
- **现在时** `[人工]`：现行文档只写现在时；ADR 保留决策当时的正文与锚点，移除旧篇时按 `docs/adr/ADR-FORMAT.md` 处理链接。
- **文档卫生** `[人工]`：现行文档点名仓内路径必须真实存在、不写行号、不抄会腐烂的计数；改名或删除时同批改，或改指还活着的家。
- **文档链接** `[门]`：引用仓内文件一律写文件相对路径，服务页（徽章、Actions、npm、Issues）才用绝对地址；目标存在性、大小写与自指 `blob`/`tree`/`raw` 地址由 `tests/doc-links.test.ts` 守。
- **新文档** `[人工]`：不新增常驻文档。**默认不新建 ADR**，UI 调整、单函数语义、局部重构与常规修复走提交正文、代码头注或测试。准入与取代见 `docs/adr/ADR-FORMAT.md`。

## 10. 已知环境坑

- **`packages/plugin/lib/` 是构建产物且不入库**：先 `pnpm build`，否则整个插件树拒绝挂载。
- **改动生效分两半**：浏览器半由宿主 HMR 热推，Node 半必须重启宿主；页面仍跑旧 bundle 时硬刷新。
- **出站代理**：DSH 的 Node 进程走 undici，**不读系统代理**；只有代理能到的站点必须在插件里配 `proxyUrl`，否则表现为「浏览器能开、插件打不开」。
- **运行时数据不在仓库**：书源 / 书架 / 缓存 / 本地书住 `$DSH_HOME/novel/`（缺省 `~/.dsh/novel/`；`dataDir` 可改）。
- **`tests/replay/report.md` 是跑门产物**：`pnpm test:compat` 每次覆盖写，已 gitignore；分母是 fixture，不是站点可用率。
- **测试环境的 Node 下限比插件高**：`jsdom@31` 的 engines 不含 23.x / 25.x；仓里跑 `pnpm test` 要走 24 线 ≥24.15、22 线 ≥22.22.2 或 26+。不要为一条 devDependency 抬高插件的 `engines`。
- **Windows 沙箱下 node 子进程 spawn 一律 EPERM**：vitest 起 esbuild 服务会撞上，换不受限环境。
- **只读 home 的沙箱**：打包预检向 npm 缓存目录写临时文件时若 `$HOME` 不可写会报 `EROFS`，把 `npm_config_cache` 指到可写目录即可。
- **同版本重装**：pnpm 会静默跳过同版本 tarball，真机换包先 `remove` 再 `add`。
- **随包文本换行**：`.gitattributes` 只约束检出，打包读工作树；随包文本出现 CR 会让 npm 与 Release 产物字节分叉。
- **冒烟启动宿主时日志里带 token 的 URL 是活凭据**：别留在日志或会话输出里，测完删文件。
- **`scripts/` 与 lint 配置入口都是 TS**：脚本靠 Node 原生类型剥离直接跑（不能写不可擦除语法）；`eslint.config.ts` 由 `jiti` 加载。
