# 架构

只回答两个问题：系统分成哪几块、为什么这么切；核心数据怎么流。某条语义「该去哪改」看代码注释与 `docs/adr/`，本文不维护逐文件主人清单。

## 1. 双半形态

同一个仓库产一个发布包、两半产物，运行在两个地方，靠一份契约对齐：

```
      浏览器（宿主前端）                     Node（宿主进程）
  ┌────────────────────────┐            ┌──────────────────────────┐
  │ packages/client/src    │  HTTP/JSON │  packages/server/src/api  │
  │  书架 · 书城 · 书源管理 │ ─────────▶ │  .../tools 六个 agent 工具│
  │  只有视图与可丢弃投影   │            │  .../services domain 门面 │
  └────────────────────────┘            │  packages/engine 规则引擎  │
           ▲                            └──────────────────────────┘
           │  值形状与路由名：packages/shared/src/wire.ts（两半 import 同一份）
```

- **浏览器半**是 CJS 单文件闭包工厂，经宿主模块装载器进场；bundle 内每个 `require` 由宿主**冻结的平台模块表**解答（值只认 `react` / `react/jsx-runtime`，宿主私有包只许 `import type`）。构建期 `packages/plugin/tsdown.config.ts` 的 `dsh-novel-bundle-purity` 把这条钉死。
- **Node 半**是 Cordis 插件：入口导出配置 schema 与 `apply`，在 `apply` 里挂三条注册（`/novel-api` 路由、工具、常驻 effect）。
- **契约单点**：路由名、值形状、写路由 body 形状只住 `packages/shared/src/wire.ts` 与同目录 `wire-` 前缀模块；`wire.ts` 是唯一入口（barrel），且零外部运行时依赖——它被 inline 进浏览器 bundle。
- **改动生效**：浏览器半走宿主 HMR；Node 半必须重启宿主。契约升级两半同批上线。

## 2. 包与目录

```
packages/
  shared/   wire 契约 + 跨半纯算法（book-identity / relevance / chapter-text / message …）
  engine/   规则串 → 值：纯函数、零 IO、零内部状态、段级定位；@js 沙箱在这层
  epub/     EPUB 包解析、失败半径、整本拒收的具名出口
  server/   Node 半：services（域门面/部件）/ api（传输）/ tools（agent 工具）/ config（配置缝）
  client/   浏览器半：按特性切片，只依赖 shared
  plugin/   发布包：@xrn1997/dsh-novel；入口、cordis patch、locale、icon、tsdown 与两份单文件声明
```

**为什么这样拆、仍然只发布一个包**：`shared` / `engine` / `epub` / `server` / `client` 都是 `private: true` 的 workspace 包，用 `package.json` + `tsconfig` 锁方向；只有 `packages/plugin` 是发布包，它把 Node 半与浏览器半分别打成 `lib/index.js` / `lib/client.js`，npm 上仍只有一个 `@xrn1997/dsh-novel`。根 `package.json` 只是 workspace 工具链与门禁入口。

**workspace 包 ≠ DSH 组件**：DSH 的“组件”是 `cordis.patch.yml` 里的一条 `insert` row（独立 Loader entry / fiber，可单独启停），一个发布包可声明多条；`packages/*` 是构建期内部拆包，DSH 看不到。内部包拆得再细，只要最终只进一条 patch row，DSH 仍只看到一个组件；反之，一个包用子路径 export + 多条 patch row 就能提供多个可选组件（浏览器半仍只挂在包名那条 row 上）。

## 3. Node 半的分层

```
packages/engine/src/          规则串 → 值（纯函数、零 IO）
   ▲
packages/server/src/services/ 域门面 + 部件：抓取 / 书源注册表 / 书架 / 缓存 / 本地书 / 任务 / 听书
   ▲
packages/server/src/api/ · .../tools/  ← 两个平行的投影面，不是上下两层
   ▲
packages/plugin/src/index.ts  组合根：配置解析 → 部件装配 → 三条注册
```

- **方向**：`packages/server/src/services` 不 import `api` / `tools` / 组合根；`engine` 不 import `server`；浏览器面只能经 wire 与 Node 半对话。方向表、wire 纯度、`tools` 只许 `import type` 门面、trusted egress 白名单都由 `eslint.config.ts` 的 `eslint-plugin-boundaries` 规则把；值环与动态 import 白名单在 `tests/boundaries.test.ts`。
- **`api` 与 `tools` 各拥有什么**：`packages/server/src/api/dispatch.ts` 只做传输关注点；路由身份与 body 形状从 wire 派生；`tools` 只 `import type` 门面，拥有工具声明、render、搜索结果派生与缺键投影。
- **错误**：认不出的规则语法在解析期抛 `UnsupportedRuleError`，带段级定位（`packages/engine/src/errors.ts`）；服务层只做投影，不吞错。
- **校验标准**：配置 schema 由宿主 `schemastery` 提供（Cordis 装配契约）；HTTP body 由 `packages/shared` 的 `bodies`（浏览器半构造器）与 `body-readers.ts`（Node 半，`zod` 校验）成对保证；`wire` 值形状模块仍保持零外部运行时依赖，`zod` 只在 Node 半读口模块里出现，不进客户端 bundle。新增字段仍只改字段表或成对构造器一处。
- **取值规约**：取位失败 → Miss、解析到空集合 → 空 List，两种值绝不折叠；唯一实现在 `packages/engine/src/select.ts` 的 `reducePicked`。
- **失败半径**：一份文档 / 一条声明 / 一处资源读不出，后果只作用在那一格；判据只住 `packages/epub/src/findings.ts` 的 `FINDING_RADII`，整本拒收只走 `rejectBook` / `bookError`。
- **后台任务**：身份与终态在宿主注册表；业务明细与整轮结果在本仓持有者（`packages/server/src/services/jobs`、`.../sources/search-job.ts`）；写任务一槽、搜索一槽、分类轮次一槽（后提交即替换），任务态不持久化。

## 4. 浏览器半

- **feature-first**：`packages/client/src/<特性>/` 一处装该特性的模块与视图；当前特性 = `app`（管线与会话外壳）/ `reader` / `moyu` / `shelf` / `sources` / `search` / `tts` / `ui`。跨特性资产 `copy/`、`styles/` 与入口 `index.tsx` 留顶层。
- **只有投影，没有真相**：书架、搜索轮次、任务态都以 Node 半为真相；跨卸载要活下来的现场（路由、筛选、勾选、任务镜像、播放会话）住各特性模块级 store，语义是「可丢弃」。
- **槽位**：`packages/client/packages/plugin/src/index.tsx` 注册左侧栏面板行、中央面板、`shell.overlay` 状态层与听书迷你条；只挂官方已声明的槽位，不碰宿主私有 DOM。
- **文案单点**：可见文案只住 `packages/client/src/copy/**`，组件经 `useCopy()` 取词；宿主 locale 可选读，缺席回退中文。
- **样式**：`packages/client/src/styles/*.css` 是样式资产（`?inline` 进 bundle），`packages/client/src/styles.tsx` 只做次序拼装、几何量代入与 `<style>` 注入；`NOVEL_CSS` 是唯一注入串。
- **测试镜像源码**：`tests/client/<特性>/`、`tests/server/services/<子域>/`；整树守卫留 `tests/` 根。端到端用户流程住 `e2e/`，布局/几何门住 `tests/browser/`。

## 5. 数据与生命周期

- 运行时数据全住数据根（默认 `$DSH_HOME/novel/`，未设 `DSH_HOME` 时 `~/.dsh/novel/`；`dataDir` 可改）：源清单、书架与进度、页面缓存、本地书副本、听书音频缓存。
- 源清单与书架是**内存活体 + 按文件名排队的原子写**；「不存在」与「损坏」不折叠；本地副本发布与入架之间不建跨文件事务。
- 缓存有效性靠指纹入名，不做删除式失效——所以没有「清缓存」出口是设计而非缺失。
- 删书顺序：先删本地副本，失败则架位保留可重试。

## 6. 测试与门

- **单一 Vitest 配置**：`vitest.config.ts` 的五个 project——`node` / `client`（jsdom）/ `compat`（回放，显式选跑）/ `pack`（构建产物自检）/ `e2e`（真浏览器用户流程，显式选跑）。只此一份配置。
- **重心**：单元测试只给纯函数、算法、解析器、状态机与边界规则；集成测试从路由入口或整块 Feature 面板发起，配真实临时目录或仅网络边界替身；不为薄 hook、胶水代码、纯转发组件写镜像单测。
- **集成主链路**：`tests/integration/`（书源 → 搜索 → 书架 → 阅读、书源管理、本地书、听书、导出、搜索聚合/游标、能力授权、任务/错误契约）与 `tests/client/integration/`（面板级读、书源、设置、书城、听书、导出、搜索、阅读偏好）。
- **门**：`pnpm typecheck`（tsc --noEmit）、`pnpm lint`（类型感知 ESLint + boundaries）、`pnpm test`（node + client）、`pnpm build`（tsdown 双产物 + 纯度门）、`pnpm format:check`（biome）；`pnpm gates` 另含 `test:pack` / `test:compat`。
- **格式**：排版归 `biome`（2 空格 / 单引号 / 无分号 / 120 列），ESLint 只管逻辑与类型。仅三处豁免：`tests/legado-coverage/matrix.ts`（一行一记录的表）、`packages/engine/src/js-protocol.ts`（被证据门按字面引用）、`cordis.patch.yml`（被打包门钉引号形状）；源文件全量纳入。

## 7. 改动面 → 先读什么

| 改动面                                | 先读                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 规则文法 / 求值 / 链语义              | `packages/engine/src/`（`grammar.ts` / `compiler.ts` / `evaluator.ts` / `select.ts`）              |
| 书源导入 / 规则字段 / 存量收敛        | `packages/server/src/services/sources/rule-fields.ts`、`normalize.ts`、`intake.ts`                 |
| 抓取 / 出站 / cookie / 限速 / WebView | `packages/server/src/services/http/`（`fetcher.ts` / `egress.ts` / `cookies.ts`）                  |
| 搜索 / 书架 / 阅读管线                | `packages/server/src/services/reading/`、`.../sources/search-*.ts`、`.../local/`                   |
| 听书 / 选角 / 导出                    | `packages/server/src/services/tts/` + `packages/client/src/tts/`                                   |
| 契约 / 路由 / body                    | `packages/shared/src/wire.ts` 与 `wire-` 模块                                                      |
| 面板与交互                            | `packages/client/src/<特性>/`；界面状态与层级见 `README.md`「界面」                                |
| 打包 / 宿主兼容 / 发布                | `packages/plugin/package.json`、`.../tsdown.config.ts`、`.../cordis.patch.yml`；流程见 `AGENTS.md` |
| 裁决与被否方案                        | `docs/adr/`（全量索引；ADR 记决策当时，锚点不回改）                                                |

## 8. 文档

四份：`README.md`（用户）、`ARCHITECTURE.md`（本文，开发者）、`AGENTS.md`（AI 协作与门禁）、`CHANGELOG.md`（发布历史）。`docs/DETAIL*.md` 与 `docs/preview*.svg` 是宿主插件详情页的插图资产，不是文档。ADR 只记难逆、影响全局、当初真有过替代方案的决策（`docs/adr/` 全量索引，篇数不设上限、无归档目录；旧篇锚点按决策当时的布局，不回改）。
