# 架构与形状

这份文档只回答两个问题：**系统分成哪几块、为什么这么切；某条语义的主人在谁头上**。它是 explanation——给读懂代码提供地图，不给代码充当副本。

别处的家：真机读数与欠账在 `tests/legado-coverage/matrix.ts` 的行 `note`；决策与被否方案在 `docs/adr/`；用户可见事实在 `README.md`；构建、门控与发版在 `docs/development.md`；提交与发版边界在 `CONTRIBUTING.md`；发布历史在 `CHANGELOG.md`；术语定义在 `CONTEXT.md`；「怎么做」在代码自己。

## 设计词

- **module / interface / implementation**：有 interface 与 implementation 的任何东西（函数、类、包、跨层切片）。interface 是调用方要知道的全部——类型、不变量、顺序约束、错误形状、必需配置。
- **seam / adapter**：可以不改调用方就换掉行为的位置；满足某个 seam 的具体东西。说角色，不说里面是什么。
- **depth**：interface 上的杠杆——薄 interface 后面压着一大坨行为叫 deep。
- **locality**：改动、bug、知识与验证集中在一处。

## 1. 双半形态

同一个仓库产两半，运行在两个地方，靠一份契约对齐：

```
      浏览器（宿主前端）                     Node（宿主进程）
  ┌────────────────────────┐            ┌──────────────────────────┐
  │ src/client  全局面板   │  HTTP/JSON │  src/api    /novel-api   │
  │  书架 · 书城 · 书源管理 │ ─────────▶ │  src/tools  六个 agent 工具│
  │  只有视图与可丢弃投影   │            │  src/services domain 门面 │
  └────────────────────────┘            │  src/engine 规则引擎(纯)   │
           ▲                            └──────────────────────────┘
           │  值形状与路由名：src/shared/wire.ts（两半 import 同一份）
```

- 浏览器半是 CJS 单文件闭包工厂，经宿主的模块装载器进场，bundle 内每个 `require` 由宿主**冻结的平台模块表**解答——它不能带运行时依赖出去（`ADR-0021`）。
- Node 半是 Cordis 插件：入口导出配置 schema 与 `apply`，在 `apply` 里挂三条注册（prefix 路由、工具、常驻 effect）；装配声明与安装许可由宿主的兼容闸把关（`ADR-0020`）。
- 改动生效分两条路：浏览器半靠宿主的 HMR 热推；Node 半必须重启宿主。契约升级要**两半同批**上线（`ADR-0019`）。

## 2. Node 半的分层与依赖方向

```
engine/    规则串 → 值。纯函数、零 IO、零内部状态、段级定位；@js 沙箱在这层
   ▲
services/  domain 门面 + 部件：抓取 / 书源注册表 / 书架 / 缓存 / 本地书 / 后台任务
   ▲
api/  ·  tools/        ← 两个平行的**投影面**，不是上下两层
   ▲
index.ts 组合根：配置解析（config.ts）→ 部件装配 → 三条注册
```

- **`api` 与 `tools` 各拥有什么**：`api/dispatch.ts` 只做传输关注点（信封、流式与响应头、错误到状态码的落点）；路由身份由 `shared/wire.ts` 的路由表派生（`api/routes.ts` 的 `matchRoute`），body 形状判据是 wire 的 `readBodies`；`shelfPut` / `authRoute` 两处 body 分派的家在 `dispatch.ts` 末尾那条注；导出区间判据归 `services/reading/reading.ts` 的 `exportRange`（`ADR-0052`）。`tools` 只 `import type` 门面，拥有工具声明、render、搜索回执派生与缺键投影（`ADR-0051`）。
- **书内容读面**：门面 → `BookContent` → `LocalBooks` / `OnlineReading`；读动词只委托，分流与文字规约见本文 §4。
- **`services/` 内部按子域分目录**（`ADR-0114`）：`http/`、`sources/`、`reading/`、`local/`、`cache/`、`tts/`、`jobs/`；`bridge.ts` / `engine-fetch.ts` / `types.ts` 是跨域胶水，留在顶层。目录只表达归堆，不新增层：依赖方向对子目录同样成立（`tests/layering.test.ts` 仍按一级目录判层）。
- **本地书副本 ⇄ 架位**：门面 → `LocalLifecycle` → `LocalBooks` / `Shelf`；次序与补偿由它拥有（见本文 §4）。
- **绕过门面在类型上不可表达**：门面的部件全是构造期的私有成员。
- 两处刻意破例：选项切分常量放引擎侧（桥不能 import 服务层）；`services/http/url.ts` 是 URL 纯工具的唯一住处。
- 反向依赖的硬约束：`services` 不 import `api`；EPUB 子树不认识书架与 HTTP。持久化模型不另立形状：`services/types.ts` 把状态枚举与书目形状反向 re-export 自 wire。

### 2.1 引擎：层间只走两种值

词法与文法（零 IO）→ 求值 → 宿主层（沙箱 / 协议表 / 纯工具 / DOM）。层间流通的只有 `EngineValue` 五态（`engine/types.ts`）与**带段级定位的错误**（`engine/errors.ts`）。**面（`Facet`）不改变求值语义**，只进错误定位与 trace；**用途（`RuleUsage`）改变形状**，且是唯一允许改变形状的轴（`ADR-0007`）。

链语义是单点：一条链只有一份 generator，两个驱动器对链本身零知识；js 段是唯一需要跨 `await` / 跨线程的段，所以它是唯一的 `yield` 点（`ADR-0005`）。服务层跑脚本只走 `js-sandbox.ts` 的 `runScript` 一扇门，入参**就是 `EvalContext`**（逐字段抄一份，同一段脚本从这扇门进就会少能力）；超时预算一个缺省主人（`DEFAULT_JS_BUDGET_MS`）+ 两条派生闸（`ASYNC_GRACE_MS`、worker 内 RPC 死线）；用户正则另有独立预算（`ADR-0050`，单点 `engine/regex-guard.ts`）。递归求值口的用途判据只有 `engine/compiler.ts` 的 `subRuleOf` 一处（`ADR-0007`）。

文法区域（`{{…}}` / `@put:{…}` / `<js>`）先于任何切分被整体剥离，判据只住 `engine/grammar.ts`。构词与解析同属一处，方言拼串走 round-trip 自校验。脚本可见面只有一张清单（本文 §4）。引擎能离线跑：网络、二进制、UA 全是注入函数，解析面普查因此能拿真入口跑全库规则串。

## 3. 浏览器半：槽位贡献与可丢弃投影

- **目录形状（feature-first，`ADR-0114`）**：`src/client/<特性>/` 一处装该特性的模块与视图——`app/` 应用管线与会话外壳、`reader/`、`moyu/`、`shelf/`、`sources/`、`search/`、`tts/`、`ui/`；特性内的视图住 `views/`。跨特性资产（`copy/`、`styles/`）与入口 `index.tsx` 留顶层。新文件先问「它属于哪个特性」，只有真跨特性的才进顶层。
- **测试镜像源码**：`tests/client/<特性>/`、`tests/services/<子域>/`；整树守卫（`layering` / `host-dom-guard` / `host-inject-guard` / `panel-registration` / `copy-guard` / `packaging` 等）留 `tests/` 根与 `tests/client/` 根。
- **槽位注册**：`src/client/index.tsx` 注册 `sidebar.panellist` 的面板行、`main` 同 id 同 key 的中央面板、`shell.overlay` 的全局状态层与听书迷你条（同一次 inject、两枚条目）。运行参数是面板内的第四个 tab，不再注册 `plugins.bundle.config`；宿主设置面经 `app/settings-surface.ts` 可选交接（`ADR-0137`）。**只挂官方已声明的槽位**。
- **宿主 DOM 不碰**：样式的作用域只有 `.novel-root` 与 `[data-novel-scope]` 两棵树，不按宿主私有 `data-*` 去藏或改宿主布局；面板与 Conversation 的互斥由 `main` 的 keyed 语义保证（门 `tests/client/host-dom-guard.test.ts`）。
- **浏览器半没有 served 配置路由、也不需要 API base**：同源根相对 fetch，前缀由 wire 单点持有。运行时读数只有一处例外——听书缺省经来源链读时求值（`CONTEXT.md`「听书缺省」）：链序即优先级，每格独立取链上第一个读得出的；宿主两条来源都是可选能力，缺席 / 读失败都落下一来源。
- **可丢弃投影**：书架读取面与落架账住 `panel-shelf.ts` 的 `panelShelf`，搜索轮次的页面现场是 `search-job.ts` 的挂载期状态、它的全局读数（离开搜索页之后的那一格）住 `search-surface.ts` 的 `searchSurface`，任务快照住 `app/jobs.ts` 的模块级 store；四者都以 Node 半为真相。
- **模块级现场跨卸载存活**：现场语义住各自模块，latest-wins 是各现场自持的 seq / 代际守卫；具体有哪些现场见 `docs/ui-spec.md` §1。
- **客户端可见文案单点**：`src/client/copy/` 的命名空间字典，经 `useCopy()` / `Translate` 取词；宿主 locale 服务可选读（`ctx.get('locale')`），缺席回退中文（`ADR-0038`）。
- **界面现在长什么样住 `docs/ui-spec.md`**：本文只给归属与依赖方向，不抄状态清单；§4 只回答某条语义归谁。

## 4. 唯一主人清单

某条语义"该去哪改"的对照表。写第二份之前先查这里。

| 语义 | 唯一主人 | 它不回答什么 |
| --- | --- | --- |
| 常驻约束（判据句的落笔处：取值规约、失败半径、兼容性事实单源、纯度门等；门清单同住） | 根 `AGENTS.md` 的「必须过的门」与「硬约束」 | 判据的实现符号（本表逐行给）、判据的论证与被否决方案（`docs/adr/`） |
| 路由身份（method + path）/ 值形状 / body 形状 | `shared/wire.ts` 的 `ROUTES` / `paramOps` / `bodies` + `readBodies` / `queries`；参数路由的 `:id` 模板在 `api/routes.ts` 的 `PARAM_PATTERN_PATHS`（漂移由 `tests/api/routes.test.ts` 现形，`ADR-0051`） | 业务判据 |
| 书目元数据字段集 | `shared/wire.ts` 的 `SHELF_META` + `pickShelfMeta` | 读取面投影（`sourceName` 刻意不进表）、数值位归一化（归 `Shelf`） |
| 架位（书架上的一条记录，凭 `bookKey` 认） | `services/local/shelf.ts` 的 `Shelf`；客户端算式 `client/search/search-view-model.ts` 的 `shelfSeats` / `isSeatLanded` / `newlyLandedSeats` / `addAllReceipt` | 逐源行怎么认（那是 `rowId`）、元数据字段集（`SHELF_META`） |
| 工具面书架投影（字段、schema、picker） | `tools/shelf-item.ts` 的 `SHELF_ITEM_FIELDS` / `SHELF_ITEM_EXCLUDED` / `pickShelfItem` | 书目字段集、缺键投影（`tools/project.ts`） |
| 工具声明（一工具一声明、一 action 一行） | `tools/tools.ts` 的 `buildTools`（`shelfRows` / `sourceRows` 派生 enum 与描述）+ `tools/render.ts` 的纯 render | 业务判据、缺键投影、书架字段集 |
| 工具暴露档（always / on-demand / off）与内嵌 skill 打标 | 判据 `tools/exposure.ts` 的 `NOVEL_TOOL_SKILL` / `installExposure` / `visible` / `headerDeclaresNovelTools` + `config.ts` 的 `AGENT_TOOLS_MODES` / `agentTools`；投递面 `tools/agent-surface.ts` 的 `installAgentToolSurface`（新宿主逐 agent 可见集、旧宿主逐 step 判据）；注册形状 `tools/tools.ts` 的 `registerToolDefinitions` | 工具声明与 render、skills 服务本身、工具执行、宿主工具根的选择（`ADR-0144`、`ADR-0163`） |
| 工具面搜索回执的三条派生（未答话源逐家点名 / 超上限说明 / AI 候选为 0 的配置指引） | `tools/search-value.ts` 的 `failedSources` / `truncationNotice` + `tools/render.ts` 的 `renderSearch` | 轮级计数与分区（`shared/round-summary.ts`）、按书归并、相关性判据、AI 候选数（`services/reading/reading.ts`）、披露三件套的组装（`dshnovel_search` execute） |
| 加架动作（路径 + body + 成败形状） | `src/client/shelf/shelf-action.ts` 的 `addShelfSeat`（`ShelfSeatInput` / `ShelfAddOutcome`；路径与 body 由 `paramOps.shelfPut.path` + `bodies.shelfAdd` 给） | 回执位置与措辞（各视图；阅读器的成败泳道归 `client/reader/reader-scene.ts`，`ADR-0045`）、加架排队（`client/search/search-landing.ts`）、落架账（`client/shelf/panel-shelf.ts`）、架位真相与字段集 |
| 规则编译、OOP 求值分发与三段识别（整条规则模式 / 段识别与切分次序 / 空态裁决） | `engine/compiler.ts` 的 `RuleCompiler`；`engine/evaluator.ts` 的 `RuleEvaluator` / `EvaluationSession` / `SegmentRegistry`（兼容门面 `engine/evaluate.ts`）；`engine/mode.ts` 的 `isJsonRule`；`engine/rule/semantic.ts` 的 `classifySegment`；`engine/select.ts` 的 `reducePicked` / `applyExclude`（排除条目含区间，`ExcludeSpec` 形状在 `engine/types.ts`） | 组合符语义（`engine/combine.ts`）、服务层的值收口 |
| 选择步的命中集（自身在前、后代在后、整体去重；简单复合选择器在池上一次遍历，其余形状落回 cheerio） | `engine/select.ts` 的 `selectStepWithSelf`（批量路径 `parseCompound` / `collectCompound`） | 组合符语义（`engine/combine.ts`）、选择器文法本身（cheerio/css-select）、取值终端、取位与排除（`reducePicked` / `applyExclude`，上一行） |
| 同一条目的多字段求值（片段只解析一次：懒解析的 `EvalContext.dom` 句柄 + `subEval` 按原文串缓存；换片段由句柄原文绑定失效） | 句柄形状与失效判据 `engine/types.ts` 的 `DomHandle`；构造口 `engine/dom.ts` 的 `domHandleOf`；消费 `engine/evaluator.ts` 的 `$()`；装配与缓存 `services/sources/source-eval.ts` 的 `subEval` | 片段怎么产出（`services/bridge.ts` 的 `itemContextsOf`）、单条规则的语义、谁算一个新片段（调用方） |
| JSONPath 子集与过滤器编译求值 | `engine/jsonpath.ts` 的 `JsonPathEngine` / `JsonPathParser` / `FilterParser` / `JsonPathEvaluator` | 正则死线实现（`engine/regex-guard.ts`）、服务层值收口 |
| 对称加解密、繁简转换与沙箱脚本预编译 / Rhino 重写 | `engine/crypto.ts` 的 `SymmetricCryptoEngine`；`engine/chinese-convert.ts` 的 `ChineseConverter` / `defaultChineseConverter`；`engine/js-compiler.ts` 的 `ScriptCompiler` / `rewriteRhinoParamShadowLet`；执行通道 `engine/js-sandbox.ts` 的 `SandboxExecutor` | 密钥存储策略、协议表挂载（`engine/js-protocol.ts`）、包阴影面（`engine/host-surface-pkg.ts`） |
| 规则文法（构词 + 解析 + 区域） | `engine/grammar.ts` | 求值 |
| 片级尾（`##` 尾之后的 JS 区成片、逐片求值） | `engine/grammar.ts` 的 `splitRulePieces`（片边界切分）+ `engine/evaluator.ts` 的 `RuleEvaluator`（逐片求值循环：`ruleGen` / `extendedGen`） | 片内段 kind 判定（`engine/rule/semantic.ts`）、组合符语义（`engine/combine.ts`）、compat 解析期拒收 |
| 规则段切分的词素单点（段界排除、索引后缀、隐式 CSS 判据、尾配对） | `engine/rule-lexeme.ts` 的 `splitExclude` / `splitBracketSuffix` / `splitIndexSuffix` / `parseIndexSuffix` / `isImplicitCss` / `isCssWordChain` / `pairTailSlices` | 段 kind 判定（`engine/rule/semantic.ts` 的 `analyze`）、选择器求值（`engine/select.ts`） |
| 规则前端分词与语法（受保护区原子性、无损 CST、段界错误恢复） | `engine/rule/lexer.ts` 的 `lex` / `Token` / `LexMode`；`engine/rule/parser.ts` 的 `parseCst` / `CstNode` | 组合符语义（`engine/combine.ts`）、规则文法的区界与拼串（`engine/grammar.ts`）、求值 |
| 规则 IR v1 与 Plan（`RuleIR` / `BranchIR` / `SegmentIR` 的镜像与反向投影） | `engine/rule/ir.ts` 的 `RuleIR` / `BranchIR` / `SegmentIR` / `irOfParsed` / `wholeSpan`；`engine/rule/lowering.ts` 的 `lower` | 段 kind 判定（`engine/rule/semantic.ts`）、组合符语义（`engine/combine.ts`）、求值 |
| 规则语义判定与诊断 code 名册（模式/段判定收单点、severity 与失败半径三档） | `engine/rule/semantic.ts` 的 `analyze` / `HEURISTIC_SYMBOLS`；`engine/rule/diagnostics.ts` 的 `DIAG_CODES` | 失败半径的执行（`services/bridge.ts` 的投影与条目隔离）、求值、错误 → HTTP |
| 规则双模式打印（无损回写 / 规范打印） | `engine/rule/printer.ts` 的 `printLossless` / `printCanonical` | AST/IR 形状（`engine/rule/ir.ts`）、求值 |
| 编译缓存键与唯一编译入口、用途与 put-only 判据 | `engine/compiler.ts` 的 `compileRulePlan` / `RuleCompiler`（`RULE_VERSION` 与共享键的用途 / 模式 / 方言 / 版本四维）/ `compileExtendedRule` / `subRuleOf` / `usageOfChain` / `isPutOnlyRule` | Plan 字段语义（`engine/rule/lowering.ts`）、求值分发（`engine/evaluator.ts`） |
| extended 组合符前端（opt-in 的 `||`/`&&` 嵌套、优先级与规范打印） | `engine/rule/extended.ts` 的 `parseExtended` / `lowerExtended` / `printExtended` / `COMBINE_PRECEDENCE`；独立入口 `engine/compiler.ts` 的 `compileExtendedRule` | compat 的解析与拒收（`engine/compiler.ts` 的 `compileRulePlan`）、产品路径接线与缓存（刻意不接）、求值树（`engine/evaluator.ts` 的 `evaluateExtended`） |
| 判定用的子树文本（含脚本/样式文本、不含注释） | `engine/dom.ts` 的 `rawTextOf`（消费点：`select.ts` 的 `textOf` / `extract` 与 `xpath.ts` 的谓词文本） | 正文产出文本（`nodeText`）、直系文本（`directText`） |
| 取值终端（html 外层且剥脚本样式 / all 外层 / 整组无分隔符单串） | 提取在 `engine/select.ts` 的 `isValueTerminal` / `extract` / `outerHtmlWithoutScriptStyle`；整组多元素收口在 `engine/evaluator.ts` 的 `joinHtmlAllTail` | 正文可见文本转换（`services/reading/content.ts` 的 `contentToText`）、css-select 选择语义 |
| 组合符形状与驱动长度 | `engine/combine.ts`（读 `usage`） | 链衔接 |
| 子规则求值用途（`java.getString*` / 模板 `{{…}}` / `@put` 的 value/list 判据） | `engine/compiler.ts` 的 `subRuleOf`（`SubRule`；取值终端判据 `engine/select.ts` 的 `isValueTerminal`）；入口 `engine/evaluator.ts` 的 `EvaluationSession` / `interpolateTemplate` / `engine/js-protocol.ts` 的 `evalRule` | 主链用途（`engine/rule/semantic.ts` 的 `classifyDefault` / `ParsedRule.usage`）、组合符语义 |
| 行模板的判定与绑定 | `engine/regex-row.ts`（同一份文法的两面） | 模板字面段 |
| 用户正则的**构造与归一化**（版首 Java 行内标志并入 flags）以及死线求值 | `engine/regex-guard.ts` 的 `compileUserRegex` / `normalizeUserRegex` / `INLINE_FLAG_RE` 与 `deadlineFor`、五条 `vm.Script`（死线裁决 `ADR-0050`） | 书源/订阅侧各用户正则的**消费语义**（`##` 替换尾、AllInOne、CSS 文本与属性正则、JSONPath 过滤器、`bookUrlPattern`、TTS `contentType`）、规则语法解析、超时落成哪条带定位的错误（各调用点转 `RuleEvalError`，见 `engine/errors.ts` 的 `RegexDeadlineError` 归属）、js 沙箱那条预算（`config.ts` 的 `jsTimeoutMs`） |
| `EngineValue → 单串` | `engine/js-utils.ts` 的 `engineValueToString` | 业务字段语义 |
| 宿主方法面与三条内部桥（元素 `__elem.*` / 包 `__pkg.*` / URL 选项钩子头表 `__hmap.*`） | `engine/js-protocol.ts` 的协议表（async 行另带 `bridge`；`ADR-0004` / `ADR-0005`）；`engine/host-surface-elem.ts` 的 `ELEM_OPS` / `elemHostOp` / `elemWrapperSource`；`engine/host-surface-pkg.ts` 的 `PKG_OPS` / `pkgHostOp` / `pkgWrapperSource`；`engine/js-sandbox.ts` 的 `HMAP_OPS` / `makeHostCall`（`materialize` 的 `liveHeaderMap` 镜像） | 真实网络；协议表与影子面的次序 |
| 脚本可见面（`EvalContext` 字段 → init 键 → 全局名 / excluded；`java.url` / `java.headerMap` 是 URL 选项钩子的上下文条件绑定，走 excluded + `evalJs` 显式 init 键） | `engine/script-surface.ts` 的 `SCRIPT_FIELDS` / `scriptInitOf` / `scriptGlobals`（消费点 `js-sandbox.ts` 的 `initOf` 与 BOOTSTRAP） | `result` / `mounts` 等求值期字段、book/chapter/source 的自定义物化 |
| 引擎进程内缓存上限与 `__host` 描述符 | `engine/stores.ts` 的 `createFileStore`（条数 + 单文件字节两道闸；消费点 `js-protocol.ts`）与 `createRuleVarStore` / `ruleScopeKeys` / `wireSessionVars`（四级作用域内存 LRU；消费点 `js-sandbox.ts` / `evaluator.ts` / `services/sources/source-session.ts`）；`engine/host-object.ts` 的 `ResponseHost`（`__host:'map'` 由 BOOTSTRAP 内部物化） | 按源隔离的持久化四表、jsLib URL 缓存、宿主函数直接过界 |
| 选项语义（模板 → 请求计划）与出站（超时 / 代理 / 解码 / 状态） | `services/http/request.ts` 的 `assembleRequest` + `fetchInitOf`（含 `js` 键的解析与计划位）；`services/sources/source-request.ts` 的 `applyUrlOptionJs`（`js` 钩子的**执行**点，需要求值缝故不在 `assembleRequest`）；`services/http/fetcher.ts`（`@js` 复用同一出口） | 网络与解码细节、缓存与业务 |
| 源请求执行（动态头 / URL 选项 `js` 钩子 / 限速 / webview / loginCheck / cookie 桥；只按计划选 charset） | `services/sources/source-request.ts` 的 `createSourceRequest` / `SourceRequest` / `applyUrlOptionJs`；loginCheck 判据归 `services/sources/login-check.ts` 的 `applyLoginCheck` | 模板解析、解码（`services/http/fetcher.ts` 的 `decodeBody`）、动态头求值（`resolveHeaders`）、探针判据 |
| 调用方取消（工具/任务的 `AbortSignal`） | `src/tools/tools.ts` 的 `ToolExec` / `checkAbort`；`services/http/fetcher.ts` 的 `FetchInit.signal` 分支；`services/reading/search-run.ts` 的 `SearchRunner.run` 与 `services/reading/reading.ts` 的 `probe`；`source-request.ts` 的 `ReadFetchOptions` | 超时预算、任务停止与终态词汇（`shouldStop` / `HostTie`，`ADR-0018`）、浏览器导航执行期中断 |
| 源脚本求值（能力面装配 / 动态头 / 非递归与回退 / `book` 镜像；书源 fetcher 与活预算的配对） | 配对唯一入口 `services/sources/source-request.ts` 的 `SourceRequest.evalFor`；能力面 `services/sources/source-eval.ts` 的 `createSourceEval` / `engineContextOf` / `resolveHeaders` / `bookMirrorOf`；测试工厂形状 `services/sources/search-template.ts` 的 `ScriptEvalFactory` | 面枚举与 `EvalContext` 形状、抓取与限速、逐面身份字段与 `chapter` 形状（调用方）、朗读引擎自己的 URL 求值（`services/tts/tts-request.ts`，不是书源） |
| HTTP cookie jar（域/路径/过期/Secure/容量闸；跨源共享） | `services/http/cookies.ts` 的 `CookieJar`；Set-Cookie 吸收/回带归 `services/http/fetcher.ts` | 脚本侧按源 cookie 垫片、浏览器 cookie 桥；跨源共享裁决见 `ADR-0039` |
| 源状态会话（脚本可见四张按源表；写只标脏，求值边界与卸载成批落盘；删源当场落盘且此后在途句柄不再写回） | `services/sources/source-session.ts` 的 `FileSourceSession`（`forget` / `flush`）；接口 `engine/session.ts` 的 `SourceSession` | 页面缓存、登录态 `SourceAuth`；同步写例外见 `ADR-0013` |
| 真浏览器运行时（启动 Edge/Chrome、上下文、超时、关闭）与源级限速 | `services/http/webview.ts` 的 `WebViewRuntime`；`services/http/rate-limit.ts` 的 `parseConcurrentRate` / `RateLimiter` | 限速与 cookie 桥、规则求值、出站时序与按源装配 |
| 书源失败回执（unknown → 码 + 完整 message；显示层按需截首行） | `services/sources/failure.ts` 的 `searchErrorCodeOf` / `failureMessageOf` / `failureReceiptOf`；显示层 `shared/message.ts` 的 `firstLineOf`（客户端搜索结果、书城失败行、错误横幅） | 错误到 HTTP 的状态码与信封（`api/wire.ts`）、各面的重试与 verdict、工具 render（保留全文） |
| 探针 verdict → status 的写回（五态；网络类进待复核、规则类才 `broken`、已 `verified` 保留结论；复核退避 10 分钟 / 60 分钟、两轮上限后停排期；`probeReview` 随 `sources.json` 落盘） | `services/sources/probe.ts` 的 `probeSource` / `beginProbe` / `abortProbe` / `reviewDueOf` / `applyProbeResult`（list 形态交 `services/bridge.ts` 的 `hitsOfContexts`；info 形态交 `detailFieldsOf`）；门面 `services/reading/reading.ts` 的 `probe` 交 `ProbeOutcome`，两个投影面只翻/投影——`api/dispatch.ts` 写 `result`、`tools/tools.ts` 投影 `status` | 探针关键词与取消、verdict→status 的算式（不在投影面第二遍）、条目装配判据（`bridge.hitFieldsOf`） |
| 一次搜索请求的完整语义（含嗅探） | `services/sources/search-face.ts` | 聚合与游标 |
| 读一页条目（模板 + 变量 + 列表规则 → 条目上下文；搜索面与发现面共用） | `services/sources/list-page.ts` 的 `readListPage` | 模板来源与规则缺失判据、抓取执行、逐条装配（`hitsOfContexts`） |
| `searchUrl` 的 JS 形态模板（`@js:` / `<js>`）求值 | `services/sources/search-template.ts` 的 `resolveSearchTemplate` | 一次搜索的编排与嗅探、URL 模板通用组装 |
| 值投影（`EngineValue` → 业务串） | `services/bridge.ts` 的三种投影 | 空态判定；条目装配面怎么消费 |
| 文字输出 | `services/reading/content.ts` + `shared/chapter-text.ts` | 图文排版 |
| 缓存「放在哪」与容量账 | `services/cache/cache.ts` 的 `PageCache`；字节账 `size-ledger.ts` 的 `SizeLedger` | 何时有效（`cache-epoch.ts`）、每种缓存自己的上限与目录 |
| 进程内有界 LRU 的读升与淘汰次序 | `services/http/lru.ts` 的 `lruGet` / `lruSet` | 磁盘缓存字节账、跨重启的源状态 |
| 缓存「还有效吗」 | `services/cache/cache-epoch.ts`（代际 + 槽位），消费点 `online-reading.ts` | 清理策略 |
| 在线目录 / 正文管线（进程内目录缓存、磁盘缓存优先、在途去重、翻页跟进、subContent、空正文异常） | `services/reading/online-reading.ts` 的 `OnlineReading`（`toc` / `chapterText`） | 本地 / 在线分流（`book-content.ts`）、缓存有效性算式、翻页判据、出站执行 |
| 导入失败的半径与后果表（痕按名字发；`item` 级剪除归 `parseSpine` / `pruneDeadTargets`，其余后果归 `import.ts`；整本拒只从 `rejectBook` / `bookError` 出来） | `services/epub/findings.ts` 的 `FINDING_RADII`；`services/epub/package.ts` 与 `services/epub/import.ts` 执行；`services/epub/errors.ts`（`ADR-0061` / `ADR-0063`） | 包结构与归档读取、本地书落盘与入架、运行期读到损坏产物 |
| EPUB 包结构读面（manifest / spine / 导航 / 加密 / 路径索引与归档名册） | `services/epub/package.ts` 的 `readEpubPackage` / `parseSpine` / `pruneDeadTargets`；编排 `services/epub/import.ts`（`ADR-0120`） | 本地书落盘与入架、正文投影、失败半径的后果分配 |
| 本地书读取面的进程内缓存（元数据表与 TXT 全文各一张、按书 LRU；删书即失效） | `services/local/localbooks.ts` 的 `LocalBooks`（`metaOf` / `metaCache` / `textCache`） | 落盘形状与版本读 codec（`local-meta.ts`）、导入发布、原子写、EPUB 包内解析 |
| 本地书生命周期（一本本地书 = 磁盘副本 + 一个架位） | `services/local/local-lifecycle.ts` 的 `LocalLifecycle` | 副本发布与回收、架位真相与落盘调度、本地 / 在线分流 |
| 本地导入的书目投影与旧条目补数 | `LocalLifecycle` 的 `importBook` / `backfillChapterCounts` | 导入结果本身（`LocalBookMeta`）、字段名与落盘归一化（`SHELF_META` / `applyPatch`） |
| 书内容读面（目录 / 导航 / 正文的本地与在线分流 + 文字规约） | `services/reading/book-content.ts` 的 `BookContent`；文字规约 `shared/chapter-text.ts` 的 `normalizeChapterText` | 在线缓存 / 翻页 / 空正文、EPUB 包内解析、越界错误归类、门面一行委托 |
| 朗读引擎订阅注册表与可编辑字段集（`contentType` / `header` / `jsLib`） | `services/tts/tts-engines.ts` 的 `TtsEngineRegistry`（`list` / `get` / `put` / `remove` / `importJson`）；`shared/wire.ts` 的 `TTS_ENGINE_TEXT_FIELDS` | 合成请求求值、音频缓存、对外投影形状、降级后果（`requireEngines`，`ADR-0077`）、各字段值域与落盘整体替换 |
| 听书能力分档与预置音色画像（四类源 → T0 / T1 / T2、同语音色计数、指令种类与稳定指纹） | `services/tts/profile.ts` 的 `profileOf` / `profileFingerprintOf`；`services/tts/voice-presets.ts` 的 `lookupVoicePreset` / `inferVoiceLanguage` / `countVoicesForLanguage` | 合成请求与缓存键、候选模式按钮按引擎能力档收敛（`cast-tier.ts` 的 `engineTierOf`） |
| 跨源书身份（归一书名 + 归一作者 → `identityKey`；占位作者 → 弱身份） | `shared/book-identity.ts` 的 `normalizeBookIdentityParts` / `isPlaceholderAuthor` / `BOOK_IDENTITY_SCHEMA_VERSION`；Node 侧 `services/tts/book-identity.ts` 的 `identityOf` | 书目字段集（`SHELF_META`）、搜索归并（`merge-by-book.ts`）、图谱落盘的 `storageKey` |
| 段合成（缓存命中即回执；同键在途合并后按引擎源分流；取消位沿合并槽下传，最后一员退场才中止上游，`ADR-0082`；`appliedRate` 由各支产出，`ADR-0081`） | `services/tts/tts.ts` 的 `TtsService`（`synthesize` / `coalescedProduce` / `sourcesView` / `openAudio`）与 `TtsSynthesisPlan` | 请求模板与「响应必须是音频」判据（`tts-request.ts`）、宿主语音服务适配（`tts-cordis.ts`）、注册表、音频缓存、浏览器直出 |
| 听书章节规划与实体解析（无损切分 / 提及 / 说话人归因 / 可重放并查集 / 情绪 / 停顿） | `services/tts/planner/chapter-planner.ts` 的 `planChapter`（T0 旁路）；`splitter.ts` / `mention.ts` / `constraints.ts` / `emotion.ts`；`graph/entity-resolver.ts` 的 `resolveEntities` / `excludedEntityIds`（`exclude-entity` 按连通分量剔除）/ `userProtectedKeys`（用户表态的保护集，写侧、视图与重放侧共用）/ `effectiveEntityOverrideLookup`（视图与导演名册共用的有效性别 / 年龄覆盖）；`shared/cast-gender.ts` 的 `genderOfCastScore` / `castGenderScoreOf`（性别投影分与三值阈值的唯一换算） | 计划的缓存与落盘（`plan-store.ts`）、选角（`casting/`）、导演复核、播放层怎么把分片排上时间轴 |
| 书级角色图谱、选角与计划缓存（跨源共享一条图谱、按引擎锁音色、碰撞预算、计划键） | `services/tts/graph/book-graph-store.ts` 的 `BookGraphStore` / `storageKeyOf`；`graph/cooccurrence.ts` 的共现图谱；`graph/entity-admission.ts` 的 `isAdmittedEntity`（名册准入是投影判据，不落存储）；`casting/slot-caster.ts` 的 `SlotCaster`；`casting/km-matcher.ts` 的 `matchVoicesKm`；`plan-store.ts` 的 `PlanStore` / `buildPlanKey` | 说话人归因本身、能力位分档（`profile.ts`）、导演复核、删书触发点 |
| 宿主朗读服务健康（不在场 / 在场未就绪＋原因码 / 就绪；与源清单同出一次能力读数） | 形状 `shared/wire.ts` 的 `HostSpeechHealth` / `TtsSourcesView`；读数 `tts-cordis.ts` 的 `readinessOf` 与 `tts.ts` 的 `sourcesView`；路由 `dispatch.ts` 的 `ttsSources` 臂 | 源清单本身、合成期具名失败、管理面文案分叉（`engine-rows.ts`）、原因码本身（`ADR-0083`） |
| 段音频缓存（键 = 引擎 + 实际请求 identity + 文本；headers 不入键，`ADR-0069`；数据根 `cache/tts`；先字节后侧车；侧车存 `appliedRate`） | `services/tts/tts-cache.ts` 的 `TtsAudioCache` / `ttsCacheKey` / `AudioMeta`（`ADR-0081`） | 合成与上游请求、页面缓存、浏览器直出；分片与整段共用这一层缓存 |
| 异步章节导演（可选、默认关闭、零首句阻塞的后台压缩剧本复核 + 显式按需「AI 整理」；模型由用户显式选择，不做自动路由） | `services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin`（`schedule` / `organize`）；`llm-bridge.ts` 的 `normalizeDirectorLlm`（显式 `DirectorLlmRoute`）/ `readDirectorModels`（配置页目录读面）；`schema.ts` 的 `parseDirectorResponse`；`prompt.ts` 的 `buildDirectorPrompt` / `selectDirectorCandidates`；目录与整理路由 `dispatch.ts` 的 `ttsDirectorModels` / `ttsCastOrganize` 臂 | 规则版计划、用户约束与音色锁的优先级、五格活配置的值域、宿主模型目录与凭据（宿主 `llm` 服务）、客户端怎么替换未合成尾部与 N+1 预解析时机 |
| 整章有声剧导出（离线后台任务：分片规划 → 合成 → 停顿拼接 / 格式门 → 下载键） | `services/tts/drama-export.ts` 的 `DramaExporter` / `planDramaSegments` / `assembleDramaAudio` / `buildVoiceDesignPrompt`；路由臂 `dispatch.ts` 的 `ttsDramaExport*` | 实时逐片播放、段音频缓存、任务槽登记机械、界面轮询 |
| 听书音频图无缝调度与解码降级（WebAudio 排期、片间停顿、解码失败退回 `HTMLAudioElement`、暂停只记内存位置） | `client/tts/audio-graph.ts` 的 `AudioGraphOutput` / `AudioGraphPlayer`；契约 `client/tts/output-contract.ts` 的 `FragmentPlayback` | 分片是什么、合成与缓存、章内进度条、连败计数与停播 |
| 听书播放层（常驻状态机：推进 / 预取 / 定时 / 连败暂停 / 两条出声分支 / 位置落盘 / 取消位）与段进度 | `client/tts/listen-session.ts` 的 `ListenSession`（`ListenPlatform` 注入；`readerPresent` 决定是否补 `progress`，`ADR-0093`；起播 `ADR-0095`；跨章预取交接 `ADR-0102`；取消位 `ADR-0082`）；分支策略 `playback-branches.ts` 的 `BytesBranch` / `DirectBranch`；单例 `player.ts` 的 `ttsPlayer`（`ADR-0092`） | 播放单元切分（`shared/chapter-text.ts`）、`ListenState` 形状、共用消费位置与阅读时序、可见文案、浮窗进度环 |
| 听书上屏读数（段读数 / 定时 / 章内进度算式 / 语速 / 说话人胶囊 / 整块投影：可否暂停、停因、有无段读数、音色面） | `client/tts/listen-readout.ts` 的 `listenFaceOf` / `isPlayBusy` / `segmentLabel` / `timerReadout` / `chapterProgressOf` / `rateLabel` / `castCapsuleOf` / `emotionLabelOf`；展示胶囊 `client/tts/TtsCastCapsule.tsx`；停因由 `listen-session.ts` 的 `halt` 发布 | 计时现场与落盘 |
| 跟读高亮与视口跟随（命中块换字色并在段首画小三角；跟随开启时播放推进带视口，读者手动滚动 / 目录 / 内链 / 翻页 / 摸鱼跳章让位） | 起段号 `shared/chapter-text.ts` 的 `playUnitStarts`；命中判据 `client/reader/reader-paragraph.ts` 的 `paragraphSlotOf` / `listenParagraphElement`；策略 `client/tts/follow-controller.ts` 的 `createFollowController` / `classifyFollow`；视图接线 `ReaderView.tsx` 的 `locateListen`；落位 `reader-session.ts` 的 `reveal`（`ADR-0076` / `ADR-0096` / `ADR-0115`） | 滚动与共用位置落盘、三条数据路的采集 |
| 正文选区起播（选中正文 →「从本段听」浮钮 → 从该段起播） | `client/reader/views/listen-from-selection.ts` 的 `useListenFromSelection`；浮钮与接线 `ReaderView.tsx` | 段号口径、起播动作（`player.ts` 的 `startFromReadingPosition`）、正文渲染 |
| 共用消费位置与听书细节（章 + 章内比例；段号 + 引擎 / 音色 / 语速 / 音量） | 形状 `shared/wire.ts` 的 `ShelfProgress` / `ListenState`；写口 `Shelf.updateProgress` / `updateListen`；客户端写者 `reader-session.ts` 的 `commit` 与 `listen-session.ts` 的 `writePosition`；读口谓词 `shared/reading-position.ts` 的 `hasProgress` | 段内计时现场（`ttsProgress`）、播放队列、书架卡片展示 |
| 迷你条浮窗现场（两形态共享块中心；位置与尺寸记意图、呈现时夹取不回写；落位以可达区为界 = 视口减宿主窗控带） | `client/tts/mini-bar-state.ts`（`miniBarLayout` / `snapMiniBarToEdge` / `clampMiniBarIntoReachableArea` / `frameTopInsetOf`，`ADR-0100`） | 两个形态的呈现、播放会话与读数、在场判据、阅读器顶条的遮挡读数 |
| 听书路由面的传输落点（源清单＋健康 / 分片计划与演员表纠错 / 有声剧导出 / 段合成 / 音频读口 / 订阅 CRUD 的回包、错误码与二进制头） | `api/dispatch.ts` 的 `ttsSources` / `ttsPlan` / `ttsCast*` / `ttsDramaExport*` / `ttsSynthesize` / `ttsAudio` / `ttsEngines*` 臂 | 路由身份与 body 形状、合成业务、音频缓存、取消语义（`ADR-0082`） |
| 章节范围导出的区间语义（缺省全本 / 越界裁剪 / 裁剪后倒置，以及两条 422 的来源） | `services/reading/reading.ts` 的 `exportRange`（`ExportOutcome` / `ExportPlan`） | 逐章抓取、章间节流与失败即停、参数形态校验、422 文案与状态码 |
| 删书顺序（单删 / 批删 / 本地删共用「先删本地副本，失败则架位保留可重试」） | `services/local/local-lifecycle.ts` 的 `LocalLifecycle`（`removeBook` / `removeBooks` / `removeLocalBook`）；派生缓存清理 `reading.ts` 的 `cleanupRemovedBookStorage` | 本地副本删除（`localbooks.ts` 的 `remove`）、架位移除（`shelf.ts`） |
| tocUrl 规则求值（null 回退 bookUrl / 静态短路 / 详情上下文过引擎） | `services/reading/online-reading.ts` 的 `tocUrlOf` | 静态短路与上下文求值判据（`bridge.ts`）、详情页抓取 |
| 入库规则（什么算同一本书源） | `services/local/intake.ts` | 呈现与计数 |
| 源清单与落盘调度（变更口 / 防抖 / 阈值 / flush 失败） | `services/sources/sources.ts` 的注册表（`edit` / `flush`）；`services/cache/storage.ts` 的 `createDebouncedWriter`（窗口 `PERSIST_WINDOW_MS`） | 任务节流、阈值（`PERSIST_EVERY`）、`Shelf` 的私有 `edit(recipe)` |
| AI 搜索源标记（与启停正交的用户偏好：导入缺省关闭、重导入保留、存量缺键收敛为关闭） | `services/sources/sources.ts` 的 `setAiSearch` / `toPublic`；迁移 `normalize.ts` 的 `rehydrateStoredSource` | 参与集判据（`participation.ts`）、AI 工具搜索（`searchForAi`）、书源管理界面 |
| 存量收敛（已落盘源按 raw 收敛） | `services/sources/normalize.ts` 的 `rehydrateStoredSource`（触发点只有 `SourceRegistry.load`） | 何时加载 / 何时落盘 |
| 规则字段集（模型键 × 两方言路径 × 隐式终端 × 落位方式 × 存量覆盖模式 × 配对目标 / 整套闸 / 段序） | `services/sources/rule-fields.ts` 的 `RULE_FIELD_SPECS` | 方言判别与展平、发现面整套落位、条目装配侧整套切换、值怎么收口 |
| 原子写与 JSON 读的两分判别 | `services/cache/storage.ts` | domain 的合并写策略 |
| 翻页何时停 | `services/sources/pagination.ts` 的 `followPages` | 站点结构解析 |
| 本地书身份（`bookKey` 的 `local:<uuid>` 形态） | `services/local/localbooks.ts` 的 `BOOK_KEY_RE` / `isLocalBookKey` | 本地 / 在线内容分流、EPUB 包内解析 |
| 阅读门面的总装（生产 `create` 的目录→部件、直装 `from` 的部件袋、共享调参袋） | `services/reading/reading.ts` 的 `ReadingService.create` / `from` / `ReadingServiceOptions` / `ReadingServiceParts` / `ReadingTuning` / `tuningOf` / `ReadingServiceInternals`（`ADR-0123`） | 部件内部语义、启动补数、路由与 body 形状 |
| 聚合搜索的参与集 | `services/reading/participation.ts` 的 `participates`（界面）、`exploreParticipates`（发现面）、`aiParticipates`（AI 工具面） | 源清单读写、AI 标记写口与呈现 |
| 聚合搜索的编排（参与集过滤、UI / AI 空集约定、分批完成序、停止与取消） | `services/reading/search-run.ts` 的 `SearchRunner`；单源求值 `reading.ts` 的 `searchOne`（`ADR-0122`） | 参与集谓词、单源错误回执（`failure.ts`）、任务身份与槽位 |
| 写动词的缺席语义（按 key 点的目标不存在：更新是错误、删除是幂等成功） | 更新路径 `services/http/errors.ts` 的 `BookNotOnShelfError` 与 `reading.ts` 的三个书架更新动词；删除路径 `removeSource` 与本地删的计数 | HTTP 状态与可行动文案、幂等回执形状、探针 outcome |
| 错误类目 → HTTP，与同源 fence 的四步判据（远端 → Host → Origin → Referer）及本机 Host 名单 | `services/http/errors.ts` + `api/wire.ts` 的 `fenceDenialOf` / `fenceAllowlist` / `LOOPBACK_HOSTNAMES`；别名 `config.ts` 的 `apiAllowHosts`（`ADR-0016`） | 路由自检错误、路由身份与 body 形状、错误 → 状态码的两分法 |
| 调用者身份（谁可以调 `/novel-api`：带凭据只放 owner，无凭据按本机调用；`admit` 必须经注入了 `connection` / `connection.authentication` 的子作用域调解） | `src/index.ts` 的 `identityVerdict` / `connectionOf` / `bareConnectionOf`（`ADR-0103`、`ADR-0164`） | 来源判据（上一行）、错误 → 状态码的两分法 |
| 听书缺省（四格生效值的来源裁决：链序 = 优先级、读时求值、判读单点、逐格失败半径） | `src/client/tts/tts-defaults.ts` 的 `createTtsDefaults`（判读 `READABLE` 同住，`ADR-0104`）；宿主名字表与来源 adapter `tts-defaults-host.ts` | 播放层回退链的前两环、值域（schema / clamp）、草稿 |
| 起播参数解析链（显式入参 > 本书 `ListenState` 存档 > 生效缺省；音色只跟存档引擎走） | `client/tts/listen-prefs.ts` 的 `resolveListenPrefs`（播放层起播与摸鱼待机卡同源） | 缺省来源链（`tts-defaults.ts`）、值域与 clamp、起播定位 |
| 听书动作面的公共判据（播放/暂停切换、异步动作失败上报、错误码 → 文案） | `client/tts/listen-actions.ts` 的 `toggleListenPlayback` / `runListen` / `listenErrorReporter`；翻译口 `client/tts/tts-error.ts` 的 `ttsErrorMessage` | 各表面的 markup 与可点区域、播放层状态机、文案键本身（`copy/tts.ts`） |
| cookie 串的 `k=v;` 解析（登录脚本产出与登录面板手工输入同一条语法） | `shared/cookies.ts` 的 `parseCookieString` | 登录态往哪落盘（`reading.ts` 的 `saveAuth` / `login`） |
| 登录执行（源存在性、loginUrl 形态判别、脚本执行 → outcome 判别联合） | `services/reading/reading.ts` 的 `login`（`LoginOutcome` 单点） | 登录态落盘形状与应用、按钮动作、body 形状、outcome → 状态码与文案 |
| 日志前缀与级别出口 | `services/http/log.ts` 的 `log` / `setLogSink`；例外 `engine/rejection-guard.ts` 的 `consoleGuardSink`（`ADR-0059`） | 日志往哪投 |
| 任务过程行与「本轮状态变了」信号 | `services/jobs/job-tail.ts` 的 `JobTail` / `readFrom`；`job-holder.ts` 的 `HostTie`；`ChangeSignal` | 整轮结果与业务明细、状态形状与槽政策、快照形状与游标推进 |
| 浏览器半任务观察通道的仪式（timer / SSE 优先 + 轮询兜底 / 任一时刻只一条通道 / 代际作废在途帧） | `client/app/job-channel.ts` 的 `createJobChannel`（消费点 `search-job.ts` / `explore-job.ts` / `app/jobs.ts`） | 快照形状、累积器与游标、恢复策略、节拍与文案 |
| 搜索的整轮结果 / 轮的开始与归属 | `services/sources/search-job.ts`（Node 半持有）；`client/search/search-job.ts` 的 `submit` | wire 形状、服务端单槽与跟随最近一轮（`ADR-0046`）、轮级派生 |
| 搜索轮的全局读数（离开搜索页之后「还在不在跑、跑到哪、停不停得掉、回不回得去」） | `client/search/search-surface.ts` 的 `searchSurface` / `useSearchPolling` / `cancelSearchRound` / `SEARCH_IDLE_POLL_MS`（轮询单实例住常驻状态层、空闲退避，`ADR-0139`）；两处呈现 `client/search/views/SearchLane.tsx`（在跑）与 `SearchRoundBar.tsx`（终态） | 整轮分组与游标（`search-job.ts`）、停止的服务端语义（`search-job.ts` 的 `cancel`）、终态后的保留期（wire） |
| 搜索呈现派生：跨源归并 / 轮级计数与分区 / 结果页行身份与架位 | `shared/merge-by-book.ts` 的 `mergePartitioned`；`shared/round-summary.ts` 的 `summarizeRound`；`client/search/search-view-model.ts` 的 `deriveRound` | 不替用户判该用哪家读、不服务书籍详情浮层、不改架位与进度（`ADR-0033`） |
| 搜索落架排队（逐本「都加架」在途、两条加架入口的排队） | `client/search/search-landing.ts` 的 `useSearchLanding` | 落架账与书架读取面、写口语义、架位与回执算式、回执措辞 |
| 相关性判据（一条命中与本轮关键词的关系档位） | 形状 `Relevance` 在 `shared/wire.ts`；判据 `shared/relevance.ts` 的 `relevanceOf` / `partitionByRelevance` / `RELEVANCE_RANK` | 不判书架、不判发现面 |
| 分类浏览：`exploreUrl` 形态判据与入口解析 / 一次分类页请求 / 分类清单 / 单源一页执行 | `services/sources/explore-url.ts` 的 `parseExploreKinds`；`explore-face.ts` 的 `fetchKindPage`；`explore.ts` 的 `deriveExploreSources` / `fetchExploreGroup` | 落位与平铺优先、整轮编排与快照写回、点名与页码、轮次状态 |
| 整轮分类结果 | `services/sources/explore-job.ts`（Node 半持有，读面给全量快照） | wire 形状 |
| 书城进入判据（自动那条路的源 / 分类回落与提交决策） | `client/shelf/city-entry.ts` 的 `decideCityEntry` / `resolveCitySelection` | 分类轮次持有与续页、分类清单派生、手点提交 |
| 书城选中态（源 + 分类 + 本挂载 one-shot） | `client/shelf/city-selection.ts` 的 `useCitySelection` / `rememberedCitySelection` | 进入判据、分类轮次、提交回包闸 |
| 跨源那一次的关键词构造（有作者就带作者） | `client/shelf/city-view-model.ts` 的 `sheetKeyword` | 是不是同一本书（归并那一行）；浮层维持逐源轴 |
| 逐条目取值装配（源 + 规则来源档 + 一个条目上下文 → 一条命中） | `services/bridge.ts` 的 `hitRuleOf` / `hitFieldsOf` | 读不出来归成哪类错（各自调用侧） |
| 分类快照的存放与时效 | `services/sources/explore-cache.ts` 的 `KindCache` + `cache-epoch.ts` 的 `exploreEpoch` | 目录 / 正文文件缓存 |
| 配置口径（名字 / 类型 / 缺省 / 值域 / 是否活值）与面板设置页表单 | `config.ts` 的 `CONFIG_FIELDS` / `resolveConfig` / `VOLATILE_CONSUMERS`；表单 `client/sources/config-page.tsx` 的 `NovelConfigCard` / `NovelConfigPageView`；面板入口 `client/app/views/SettingsView.tsx` 与设置面交接 `client/app/settings-surface.ts` 的 `setSettingsSurface`；草稿机 `config-draft.ts` | 运行时环境探测、启动期 `dataDir`、HTTP 路由 |
| 缺省值 | 各消费模块一个主人（`tests/services/defaults.test.ts` 钉常量） | 第二处字面量 |
| 浏览器视图内路由与跨卸载现场 | `client/app/store.ts` + 各模块级现场 store（含设置面 `client/app/settings-surface.ts`） | 业务真相 |
| 面板期书架投影（书架读取面 + 落架账 + 筛选 / 关键字） | `client/shelf/panel-shelf.ts` 的 `panelShelf`（`NovelView` 卸载时清空） | 搜索轮次与任务快照、书架真相 |
| 模态契约（Esc / 入场焦点 / Tab 圈 / 关后还焦 / scrim 与 dialog 标记） | `client/ui/dialog.tsx` 的 `Dialog` 与 `useDialogContract` | 几何档位、标题与动作行文案 |
| 客户端可见文案与错误展示 | `client/copy/index.tsx` 的 `ZH` / `EN` / `useCopy` / `CopyProvider` + `client/copy/search.ts` / `search-summary.ts`；`client/app/api.ts` 的 `describeError` | 服务端错误原文、AI 工具描述、插件卡片的 `locale` 元信息 |
| 阅读时序（视口喂入合帧、排版前采点与复位、提交信号 `state.domRevision`） | `client/reader/reader-session.ts` | DOM 测量、监听安装、帧泵与端口刷新（`reader-binding.ts`）、视图标记结构 |
| 模式切换锚点（切换瞬间从旧模式采章 + 段；取走即清，章号不符不消费） | `client/reader/reader-session.ts` 的 `paragraphAt` / `takeModeAnchor` / `takeModeAnchorFor`；视图读口 `ReaderView.tsx`（`ADR-0116`） | 阅读位置落盘、排版复位、探针本身怎么量 |
| 阅读器几何（锚点 / 视口偏移 / 目标偏移 / 当前节点） | `client/reader/reader-geometry.ts` 的 `createReaderGeometry` / `currentNodeOf`；落项判据 `viewport-top.ts` 的 `crossedIndex`；短语词表 `shared/content-tags.ts` 的 `PHRASING_TAGS` | 阅读时序、事件监听安装、合帧判据 |
| 翻页阅读（单 / 双页几何与分栏、页码、点击区、键盘 / 滚轮 / 触摸翻页、跨章落位、段落锚定重排、页内探针、纯 CSS 动效） | `client/reader/reader-pagination.ts` 的 `computeSpreadLayout` / `computePageCount` / `classifyClickZone` / 三个 `DOUBLE_PAGE_*` 常量；舞台 `BookStage.tsx`；会话 paged 路径 `reader-session.ts` 的 `setPaged`（`ADR-0101` / `ADR-0105` / `ADR-0116`） | 滚动阅读的锚点 / 回补 / 拍点、听书播放层、可见文案与像素档位 |
| 摸鱼舞台的 Esc 层源与 props 依赖 | `client/moyu/stage-chrome.ts` 的 `deriveMoyuEscState` / `escLayerOf` / `MoyuLayerSource`（舞台模块 re-export，`ADR-0124`） | 舞台壳的层序装配（`views/MoyuStage.tsx` 的 `handleStageEsc`）、浮层状态归属、听书跟章让位（`ADR-0115`） |
| 摸鱼输入卡的宿主命令弹窗：显示哪些行、行序与选中落点 | `client/moyu/popup-nav.ts` 的 `popupRows` / `popupNavOf` / `PopupRow.baseIndex`；视图接线 `views/moyu-command-menu.tsx`、输入框键盘 `views/MoyuStage.tsx`（`ADR-0165`） | 弹窗选项的加载、动作执行、风险确认与错误（宿主命令面） |
| 摸鱼模式（第三种阅读方式、宿主色对话流与文件坞、流式揭示、`lastNormalMode` 往返、按章推进策略） | 纯投影 `client/moyu/stream.ts`；舞台 `MoyuStage.tsx`；章轮正文叶 `views/MoyuBody.tsx`（揭示预算 → 可见块 → 排版节点）；文件坞渲染叶 `views/MoyuDock.tsx`（props 驱动，状态仍在舞台）；Esc 层序 / 几何 / 计时件 `stage-chrome.ts`；偏好 `store.ts` 的 `ReadingMode` / `lastNormalMode` / `moyuStyle` / `moyuReveal`（`ADR-0110`） | Node 半业务、宿主左侧栏、第二套进度通道、阅读浮层状态 |
| 摸鱼工作区会话草稿（隐藏租约、宿主附件 / 命令 / 引用管线、chip 安全编辑、发送后精确导航、假时钟与状态坞读数、文档预览） | 租约 `client/moyu/draft.ts`；宿主窄口 `host.ts`；坐标适配 `input.ts`；token 区间 `tokens.ts`；假时钟 `clock.ts`；揭示台账 `reveal.ts`（`ADR-0113`）；坞读数 `metrics.ts`（`ADR-0129`）；预览 `markdown.ts` / `moyu-preview.tsx`（`ADR-0112`） | 后续轮次与审批（交宿主原生会话界面）、第二套上传 / 命令 / 队列、坞面取数、舞台行形态 |
| 阅读渲染后拍点（落位 → 重测锚点 → 结算滚动补偿 → 预取 / 回溯补载） | `client/reader/reader-session.ts` 的 `afterRender`（`reader-binding.ts` 在测量帧里调） | DOM 测量、滚动 / 排版事件、单次提交的测量排帧 |
| 阅读浮层在场与互斥（至多一角、换角退场语义、哪面带遮罩、模态同场时 Esc 归谁） | `client/reader/reader-surfaces.ts` 的 `openSurface` / `maskFor` / `escOwner` | 阅读位置与返回栈、带遮罩模态 |
| 阅读场景（当场面与注释载荷、返回句柄、Esc 命令、离开一问与入架写入） | `client/reader/reader-scene.ts` 的 `ReaderScene`（写口以 `addSeat` 注入） | 阅读时序、至多一角判据、模态契约与焦点、DOM 测量、导出编排、文案 |
| 章节窗口的向前判据（边界哨兵 + 两屏 → 视口章之后第一个未载章） | `client/reader/reader-load.ts` 的 `nextLoadTarget` / `nextChapterIndex` | 会话状态、已载窗口保留深度、滚动补偿与回溯补载 |
| 章内位置 codec（像素 / 段数）与段落号 ⇄ 屏上块 | `client/reader/progress.ts` 的 `locateChapter` / `ratioWithin` / `paragraphRatio` / `estimateParagraphIndex`；`reader-paragraph.ts` 的 `paragraphSlotOf` / `listenParagraphElement` | 落盘时机、三条数据路各自的采集；段号口径归 `playUnitStarts` |
| 视口顶判据（给定项的文档序与区间及判据线，谁是当前项；块间空档归下一项）与顶条遮挡读数 | `client/reader/viewport-top.ts` 的 `crossedIndex`（消费点 `progress.ts` 的 `locateChapter`、`reader-geometry.ts` 的 `currentNodeOf` / `readingPositionAt`；空档口径 `ADR-0106`）与 `clampTopInset`（阅读器取 `ReaderView.tsx` 的 `topInset`，浮窗取 `mini-bar-state.ts` 的 `frameTopInsetOf`，语义见 `CONTEXT.md`「窗控带与安全顶」；`ADR-0089`） | 三条数据路的采集与性能取舍、顶条标记结构、落位与落盘时序 |
| 视觉 token 与标度 | `client/styles/tokens.ts` 的 `TOKENS_CSS`；暗层 `.novel-dark` 在 `client/styles/shell.ts`；`client/styles.tsx` 只是拼装点 | 视图局部布局、块间次序（次序即行为） |
| 兼容读数与裁决 | `tests/legado-coverage/matrix.ts` 的行 | 复述进文档 |
| 已知桥缺口名册（脚本在调、本仓没挂的 `java.*` 名字与归属行） | `tests/legado-coverage/bridge-gaps.ts` 的 `KNOWN_BRIDGE_GAPS` | 源侧新名字的发现（`DSH_PARSE_CENSUS`）、该记在哪一行 |

## 5. seam：可测性怎么落

- **纯函数面**直接单测，不造宿主替身：`compileRulePlan`、`reducePicked`、`evalCss`、`evalXPath`、`evalJsonPath`、`applyReplaces`、`interpolateUrl`、`appendTail`、`bindRegexRow`、`engineValueToString`，以及客户端的 `source-list-view` / `shelf-view-model` / `city-view-model` / `city-entry` / `search-view-model` / `source-inbox` / `reader-load` / `progress`。
- **规则字段表的完备性**由 `tests/services/sources/rule-fields.test.ts` 守：`satisfies` 抓漏键，运行时断言抓重复/多余行；两方言通用容器映射与隐式终端清单由同一批行派生；落位列是「进不进平铺循环」的唯一事实（`RULE_FIELDS` 与 `SPECIAL` 互为补集），展平入口按同一批表行现派生容器全集。派生读口的期望值在测试侧独立写死，另钉「实现派生 == 钉住字面」。
- **其余各自的门**：轮级派生预算值（`tests/client/search/search-view-model.test.ts`）、源求值缝的账（`tests/services/sources/source-eval.test.ts`）、搜索落架排队（`tests/client/search/search-landing.test.tsx`）、面板书架投影（`tests/client/shelf/panel-shelf.test.ts`）、阅读器几何与视口顶（`tests/client/reader/reader-geometry.test.ts` / `viewport-top.test.ts`）、绑定拍点（`tests/client/reader/reader-binding.test.ts`）、工具 render（`tests/tools/render.test.ts`）、阅读场景交互律（`tests/client/reader/reader-scene.test.ts`）。
- **注入垫片**是测试进出的口子（不是换模块替身）：引擎侧 `EvalContext` 的 fetch 族 / `evaluateRef` / `subEval` / `SourceSession` / 超时预算；服务侧 fetcher 与注入的时钟/目录；在线阅读管线用假 `SourceRequest` 驱动；客户端按读者分的依赖束 + `ReaderPort` + `ReaderBindingHost`，浏览器位置用例走仓内最小宿主壳。
- **两条求值路必须同口径**（主线程与 worker），由按 fetch 计数自证的跨路钉子守（`ADR-0005`）。
- 客户端的测试手法是**假 adapter 驱动真实组件**，不是渲染快照；服务端路由测试用真 HTTP server 承载。
- **门的分工别混**：解析面普查管「能不能解析」，重探只证搜索面，正文审计是报告不设通过率，compat 回放的分母是 fixture，真浏览器门只跑本机与本地书，安装门控不起宿主。各自承诺写在 `docs/development.md` 的「门（自动）」，不在这里复述。
- **回放数据住自己的家**：`tests/replay/fixtures` 与 `tests/replay/sources` 喂离线回放集（默认被 `vitest.config.ts` exclude；`sources` 是人工投放口，未脱敏的人类输入不进 `tests/`）。兼容判据不冻结外部格式快照（`ADR-0099`）。

## 6. 数据与生命周期

- 运行时数据全部住数据根（默认 `$DSH_HOME/novel/`，未设置 `DSH_HOME` 时 `~/.dsh/novel/`；`dataDir` 可改）：源清单、书架与进度、页面缓存、本地书副本。构建产物 `lib/` 不入库；`tests/replay/report.md` 是跑门产物。
- 读面与写面：源清单与书架都是**内存活体 + 按文件名排队的原子写**；「不存在」与「损坏」绝不折叠（`ADR-0013`）；本地发布与入架之间不建跨文件事务（`ADR-0014`）。
- 缓存有效性靠指纹入名而不是删除式失效，所以**没有清缓存出口是设计而非缺失**（`ADR-0012`）。
- 任务生命周期：身份与终态在宿主注册表，业务明细与整轮结果在本仓持有者；写任务一槽、搜索一槽、分类轮次一槽（后提交即替换）；任务态不持久化（`ADR-0018`）。

## 7. 改动面 → 先读什么

表只指路，不复制口径：真正的主人在第 4 节、ADR 与代码注释。

| 改动面 | 先读 |
| --- | --- |
| 规则文法 / 求值 / 链语义 | 第 2.1 节；`ADR-0001`、`ADR-0002`、`ADR-0005`、`ADR-0006`、`ADR-0007`、`ADR-0029`；矩阵 `a-*` 行 |
| 脚本求值 / 动态头 / `book` 镜像 / 登录态投影 | 第 4 节的 `createSourceEval`、`resolveHeaders`、`bookMirrorOf` 行；`ADR-0042`、`ADR-0015`；矩阵 `b-header-js`、`h-book-mirror-fields` 行 |
| 书源导入 / 两方言展平 / 存量收敛 | 第 4 节的 `RULE_FIELD_SPECS`、`rehydrateStoredSource` 行；`ADR-0044`；`services/sources/normalize.ts`、`services/sources/rule-fields.ts` |
| 请求组装 / 出站 / cookie / 限速 / webview | 第 4 节的 `assembleRequest`、`fetcher`、`CookieJar`、`RateLimiter` 行；`ADR-0015`、`ADR-0016`、`ADR-0039`；矩阵 `b-*` 行 |
| wire / 路由 / 工具面 | 第 2 节；`ADR-0009`、`ADR-0019`；`shared/wire.ts` |
| 工具声明 / render / 暴露档 | 第 4 节的工具声明行、工具面搜索回执行与工具暴露档行；`ADR-0019`、`ADR-0144`、`ADR-0163`；`tools/tools.ts`、`tools/render.ts`、`tools/search-value.ts`、`tools/exposure.ts`、`tools/agent-surface.ts`；`tests/tools/render.test.ts`、`tests/tools/exposure.test.ts`、`tests/tools/agent-surface.test.ts` |
| 书架 / 存储 / 缓存 / 本地书 | 第 6 节；`ADR-0010`、`ADR-0011`、`ADR-0012`、`ADR-0013`、`ADR-0014`；`services/local/shelf.ts`、`services/cache/storage.ts`、`services/cache/cache.ts`、`services/local/localbooks.ts` |
| 书架读取面 / 落架账 / 筛选 | 第 4 节的面板期书架投影行；`ADR-0046`；`client/shelf/panel-shelf.ts`、`client/search/search-landing.ts` |
| 聚合搜索 / 相关性 / 按书归并 | 第 4 节的 `search-face.ts`、`mergePartitioned`、`relevanceOf` 行；`ADR-0032`、`ADR-0033`；矩阵 `d-*` 行 |
| 书城 / 分类浏览 | 第 4 节的 `fetchKindPage`、`explore-job.ts`、`decideCityEntry` 行；`ADR-0027`、`ADR-0028` |
| 客户端视图 / 文案 / 模态 / 阅读浮层 | 第 4 节的 `copy/index.tsx`、`ui/dialog.tsx`、`reader-surfaces.ts` 行；`ADR-0037`、`ADR-0038` |
| 阅读器 / 章节窗口 / 进度 / 阅读交互 | 第 4 节的 `reader-session.ts`、`reader-geometry.ts`、`reader-scene.ts`、`reader-load.ts`、`progress.ts` 行；`ADR-0022`、`ADR-0045` |
| 在线目录 / 正文 / 缓存有效性 | 第 4 节的 `OnlineReading`、`BookContent`、`tocUrlOf` 行；`ADR-0047`、`ADR-0012`；矩阵 `c-toc-*` / `f-toc-*` / `g-content-*` 行 |
| 后台任务 / 过程行 / 宿主观察 | 第 4 节的 `HostTie`、`JobTail`、`ChangeSignal` 行；`ADR-0018`、`ADR-0034` |
| 宿主接入 / 打包 / 设置页 | 第 1 节；`ADR-0020`、`ADR-0021`、`ADR-0035`、`ADR-0137`；`docs/development.md` 的「宿主兼容与实测名单」 |
| legado 兼容判据 / 新写法 | 先查 `tests/legado-coverage/matrix.ts` 有没有那一行；`ADR-0003`、`ADR-0099`、`ADR-0025`；`docs/development.md` 的「兼容判据与桥面自证」 |
| 文档 / ADR / 发布流程 | `docs/AGENTS.md`；`docs/adr/ADR-FORMAT.md`、`ADR-0098`、`ADR-0049`；`CONTRIBUTING.md`、`CHANGELOG.md`；`docs/development.md` |
