# 架构

本文约定结构、依赖方向、不变量与术语，以代码和测试为准。流程与门见 `AGENTS.md`，决策见 `docs/adr/`，用法见 `README.md`，线上契约见 `packages/shared/src/wire.ts` 与同目录 `wire-*` 模块。

本文的边界不是约定：「Node 半与依赖方向」「浏览器半」两节由 `eslint.config.ts` 的 `boundaries/dependencies` 判；值依赖环与动态 import 白名单由 `tests/boundaries.test.ts` 判；构建期纯度由 `packages/plugin/tsdown.config.ts` 的 `dsh-novel-bundle-purity` 判。

## 1. 双半与契约

```text
浏览器半（宿主前端）                  HTTP / JSON                Node 半（宿主进程）
packages/client/src            ───────────────────▶     packages/server/src
  书架 / 书城 / 书源管理 / 设置        /novel-api 前缀            api / services / tools
  只有视图与可丢弃投影                                          engine（规则） / epub（包解析）
             ▲
             └─ 契约：packages/shared/src/wire.ts（值形状 barrel）
                      wire-routes.ts（段名 / 方法 / query） · wire-bodies.ts（body 构造器）
                      body-readers.ts（zod 读口，只被 Node 半 import，不进浏览器 bundle）
```

- **契约单点**：路由名、方法、值形状与写路由 body **构造器**只住 `packages/shared/src/wire.ts` 与同目录 `wire-*` 模块；`wire.ts` 是唯一值形状入口（barrel），Node 半与浏览器半消费同一份。body **读口**（`zod`）住 `body-readers.ts`，只被 Node 半 import。
- **响应面**：常规 JSON 路由统一信封 `{ ok, value | error }`；`GET /export`、SSE、`/local/original`、`/local/resource`、`/tts/audio` 与整章导出音频直接返回流式或二进制响应，不套信封。
- **前缀**：路由、工具名、技能名、locale 命名空间与 DOM 标记一律带插件专属前缀（`/novel-api`、`dshnovel_`、`dshnovel-reading`）。
- **半隔离**：两半只在 `packages/shared/src` 相交；浏览器半零宿主客户端包的**值** import，宿主契约类型只许 `import type` 借。
- **契约升级**：两半同包发货，契约变化必须同批改两端；`wire` 家族保持零**外部**运行时依赖。

**包与发布形态**

```text
packages/
  shared/   wire 契约 + 跨半纯算法（book-identity / relevance / chapter-text / message …）
  engine/   规则串 → 值：纯函数、零 IO、零内部状态、段级定位；@js 沙箱在这层
  epub/     EPUB 包解析、失败半径、整本拒收的具名出口
  server/   Node 半：services（域门面 / 部件）· api（传输）· tools（agent 工具）· config（配置缝）
  client/   浏览器半：按特性切片，只依赖 shared
  plugin/   发布包：@xrn1997/dsh-novel；入口、cordis patch、locale、icon、tsdown 与两份单文件声明
```

`shared`、`engine`、`epub`、`server`、`client` 都是私有 workspace 包，由包清单与 tsconfig 锁定依赖方向。只有 `packages/plugin` 发布为 `@xrn1997/dsh-novel`，含 `lib/index.js`、`lib/client.js` 及 Node 侧工作线程。根包负责工具链与门禁。

**workspace 包 ≠ DSH 组件**：DSH 的「组件」是 `cordis.patch.yml` 里的一条 `insert` row（独立 Loader entry / fiber，可单独启停），一个发布包可声明多条；`packages/*` 是构建期内部拆包，DSH 看不到。

## 2. Node 半与依赖方向

```text
packages/engine/src/          规则串 → 值（纯函数、零 IO、零内部状态）
   ▲
packages/server/src/services/ 域门面 + 部件：sources / reading / local / tts / http / cache / jobs
   ▲
packages/server/src/api/ · .../tools/  ← 两个平行的投影面，不是上下两层
   ▲
packages/plugin/src/index.ts  组合根：配置解析 → 部件装配 → 三条注册
```

允许的 import 方向（唯一判据是 `eslint.config.ts` 的 `LAYER_DIRECTIONS`；下表是摘要）：

| from                                     | 允许 import                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `packages/shared/src`                    | shared（其余一律不可）                                                      |
| `packages/engine/src`                    | shared（engine 内部）                                                       |
| `packages/epub/src`                      | shared、engine                                                              |
| `packages/server/src/services`           | shared、engine、epub、services                                              |
| `packages/server/src/api`                | shared、engine、epub、services                                              |
| `packages/server/src/tools`              | shared、engine、epub、services（services 只许 `import type`）               |
| `packages/client/src`                    | shared（运行时另认平台模块表里的 `react` 与构建期内联的 `zustand/vanilla`） |
| `packages/plugin/src/index.ts`（组合根） | 全部                                                                        |

- **方向只向下**：`engine` 不认识服务与界面；`services` 不 import `api` / `tools` / 组合根；`api` 与 `tools` 互不 import，各自只消费服务门面。类型面反边同样算方向违例——「只是类型」不是绕过这张表的理由。
- **规则前端**：`packages/engine/src/rule/*` 是编译前端区，只许按 `ENGINE_FRONTEND` 登记表取兄弟与判据单点（`packages/engine/src/grammar.ts` / `mode.ts`）；前端区之外只许经 `packages/engine/src/compiler.ts` 取用。
- **两个投影面**：`packages/server/src/api/dispatch.ts` 只做传输关注点，路由身份与 body 形状从 wire 派生；`tools` 只 `import type` 门面，拥有工具声明、render、搜索结果派生与缺键投影。
- **工具授权** 由 `packages/shared/src/config-names.ts` 的 `AGENT_CAPABILITIES` 定义工具、动作、权限与默认值。`packages/server/src/tools/agent-surface.ts` 按授权注册；`packages/server/src/tools/write-gate.ts` 在宿主 `tools/pre-execute` 校验参数快照与动作必填项并给出 allow/deny/ask，`ctx.tools.guard` 在审批后复核当前权限与可见性。`packages/server/src/tools/exposure.ts` 以会话日志为技能加载事实源并按正文标记核验技能来源。`agentTools` 关闭或全部拒绝时撤下工具与技能。设置页由插件自绘，宿主设置服务可用时按插件实例退出自动建页，保留配置读写。
- **错误**：认不出的规则语法在解析期抛 `UnsupportedRuleError`，带段级定位（`packages/engine/src/errors.ts`）；服务层只做投影，不吞错。
- **校验**：配置 schema 由宿主 `schemastery` 提供（Cordis 装配契约）；HTTP body 由 `packages/shared` 的构造器与 `body-readers.ts` 成对保证。
- **取值规约**：取位失败 → Miss、解析到空集合 → 空 List，两种值绝不折叠；唯一实现 `packages/engine/src/select.ts` 的 `reducePicked`。
- **失败半径**见 I4，EPUB 判据住 `packages/epub/src/findings.ts`。
- **后台任务**：任务态、终态、取消与整轮结果都在本仓持有者（`packages/server/src/services/jobs`、`.../reading/search-run.ts`）；**不登记宿主 `ctx.jobs`**——这些任务由插件 UI 触发、没有会话归属，登记会被所有会话的任务面板看见；写任务一槽、搜索一槽、分类轮次一槽（后提交即替换），任务态不持久化；取消只走插件自己的 wire 路由。
- **数据根**：运行时数据全住 `$DSH_HOME/novel/`（未设 `DSH_HOME` 时 `~/.dsh/novel/`；`dataDir` 可改）：源清单、凭据文件（`secrets.json`）、书架与进度、页面缓存、本地书副本、听书音频缓存。
- **落盘**：源清单、书架与凭据文件是内存活体 + 按文件名排队的原子写；凭据写入确认后才报成功，业务清单按条剥 auth；「不存在」与「损坏」不折叠；删书先删本地副本，失败则架位保留可重试。卸载时拒绝新任务，书源注册表封闸后等已受理的编辑落盘。同一 Node 环境按真实目录交接，模块重载后也等交接完成再读盘；创建期同样登记占位，卸载信号取消未完成初始化。
- **缓存**：失效靠指纹入名，不做删除式失效——没有「清缓存」出口是设计而非缺失；旧条目按容量近似 LRU 淘汰。

## 3. 浏览器半

```text
packages/client/src/
  index.tsx   注册入口：左侧栏面板行、中央面板、shell.overlay 与听书迷你条都在这里注册
  app/        管线与会话外壳（HTTP 客户端、store、任务通道、工具函数）
  reader/     阅读会话、版式选择、滚动 / 翻页 / PDF 舞台
  shelf/      书架、书城与本地导入入口
  sources/    书源管理与设置表单（与听书共用宿主 configForms 快照，按编辑版本提交草稿）
  search/     聚合搜索与作品视图
  tts/        听书播放层、演员表与章节导演设置
  moyu/       摸鱼模式的伪装工作台
  ui/         无业务基础控件与浮层契约
  copy/       可见文案字典（`useCopy()` 取词）
  styles/     样式资产（`?inline` 进 bundle）；styles.tsx 只做次序拼装、几何量代入与注入
```

- **按特性归堆**：一个特性一处装它的模块与视图；跨特性共享件先归 `app` / `ui`，不在两处各写一份。
- **只有投影，没有真相**：书架、搜索轮次、任务态都以 Node 半为真相；跨卸载要活下来的现场（路由、筛选、勾选、任务镜像、播放会话）住各特性模块级 store，语义是「可丢弃」。
- **纯度**：运行时 import 只能来自平台模块表（`react`）或构建期内联的依赖（`zustand/vanilla`）；宿主契约类型只许 `import type` 借；读宿主可选服务只经 `ctx.get(名字)`——`ctx.<service>` 对未 inject 的服务会抛。
- **注册只在一处**：槽位注册只在 `index.tsx`；只挂官方已声明的槽位，不碰宿主私有 DOM。
- **文案单点**：可见文案只住 `packages/client/src/copy/**`，组件经 `useCopy()` 取词；宿主 locale 可选读（`ctx.get('locale')`），缺席回退中文。
- **样式单点**：样式只住 `packages/client/src/styles/*.css`；`styles.tsx` 只做次序拼装、几何量代入与 `<style>` 注入，`NOVEL_CSS` 是唯一注入串。

## 4. 核心契约（按流程）

只写触发、契约与不变量；段名、body 形状与动作名不抄在这里，事实源见「双半与契约」与 `packages/shared/src/wire*.ts`。

**书源导入与存量收敛**
`POST /sources/import` 起后台任务 → 按源地址去重（坏源 / 未验证源可被新条替换）→ 方言归一（legado 平铺 / legado 对象 / Native）→ 注册表落盘。已落盘书源在 `packages/server/src/services/sources/sources.ts` 的 `SourceRegistry.load` 按 raw 收敛到当前模型形状，导入与读取共用同一份规则字段表。

**能力授权与出站**
书源能力默认最小必要；`POST /sources/:id/capabilities` 是独立写口，导入 / 编辑带不动它。请求组装与出站各只有一个门口（`packages/server/src/services/http/request.ts` / `egress.ts`）：source 策略逐跳判目的地并钉 IP，trusted 策略只给用户配置的端点；WebView 默认关闭、逐源授予。

**聚合搜索与作品视图**
参与集（`packages/server/src/services/sources/participation.ts`）圈出本轮允许参与的源 → 后台搜索任务按并发与超时跑逐源搜索，失败逐家点名、不连坐 → 结果按（书名，作者）归并为**作品视图**，相关性分档只进呈现层。搜索是服务端后台任务：退出搜索页不中断，运行中归全局泳道、终态归书架轮次条。

**书架与阅读**
架位按 `bookKey` 区分（在线为命中 URL，本地为副本 id）。`BookNavigation.local` 随目录给出内容类型和 PDF 文字覆盖。`ReaderSession` 先定版式再恢复进度。`reading-layout.ts` 按架位记版式，按格式记文档偏好。各版式共用 Node 半的阅读进度，切换、缩放与恢复只定位。

**本地书导入**
`LocalBooks` 先认 PDF 签名和 ZIP 魔数，ZIP 预检后按包内结构区分 EPUB 与 DOCX。Markdown、HTML 按扩展名识别，普通文本走 TXT，坏容器不回退。TXT 按字符偏移读正文，EPUB 按章读文档树。`LocalDocuments` 在工作线程按 UTF-8 字节偏移建立正文索引。PDF 每页一章，按需渲染原页，听书取文字层。Markdown、HTML 和 DOCX 按章存图文树，小标题只扩展目录。听书、摸鱼、TXT 导出与助手共用 `chapter-text.ts` 的文字投影。损失经 `GET /local/warnings` 留痕。

**听书**
起播参数按来源链读时求值（链序 = 优先级），逐格失败半径；合成按缓存键命中即回执、同键在途合并、取消位沿合并槽下传。朗读源按真实能力位分 T0 / T1 / T2。演员表与跨源图谱按书籍身份共用，可选章节导演只做默认关闭的后台复核。
`SpeechRegistry` 统一发现与解析引擎，浏览器直出只列入目录。适配器按 `SpeechEngine` 提供目录、音色归属与合成计划，外部契约只在适配器借类型。角色锁和旁白按引擎、供应商及模型隔离，旧记录由首个能匹配音色的目录迁移。音频缓存另按实际合成请求或配置指纹区分。

**导出**
阅读器只为网络书提供章节范围，本地书整本下载。`GET /local/original` 按在架本地书的实际格式返回整本附件，原件不进阅读资源表。`GET /export` 流式输出 TXT。区间从 1 起含两端，缺省全本，倒置或 PDF 所选页全无文字层返回 422。只有网络书逐章限速，断连即停止抓取。

## 5. 不变量（I1–I10）

1. **I1 契约单源**：路由名 / 方法 / 值形状 / body 构造器只住 `wire.ts` 与 `wire-*`；body 读口只住 `body-readers.ts`；`wire` 家族零外部运行时依赖。
2. **I2 书目字段集**：加 / 改书架元数据字段 = 改 `packages/shared/src/wire.ts` 的 `SHELF_META` + `pickShelfMeta`；工具面投影由 `tests/server/tools/schema-contract.test.ts` 的 `_ShelfWire` 逼你选投影或排除，别在各处写逐字段 `typeof` 筛键的抄本。
3. **I3 宁炸不猜**：认不出的规则语法在解析期抛 `UnsupportedRuleError`，带段级定位；空结果冒充失败是最高罪。判「不适用」必须写理由。
4. **I4 失败半径等于判据的主语**：一份文档 / 一条声明 / 一处资源读不出，后果只能作用在那一格，**每格都留痕**；EPUB 判据只住 `FINDING_RADII`，整本拒收只走 `rejectBook` / `bookError` 两个具名出口。
5. **I5 取值规约**：取位失败 → Miss、解析到空集合 → 空 List，两种值绝不折叠；唯一实现 `reducePicked`。
6. **I6 两半隔离与纯度**：浏览器半运行时 import 只认平台模块表与构建期内联依赖；宿主契约类型只许 `import type`；读宿主可选服务只经 `ctx.get`；两半只在 `packages/shared/src` 相交。
7. **I7 前缀**：对外注册名一律带插件专属前缀（路由前缀 / 工具名 / 技能名 / locale 命名空间 / DOM 标记）；工具名字集合由 `tests/server/tools/tools.test.ts` 钉住。
8. **I8 兼容性事实单源**：安装闸 `engines.dsh`、同窗回退的 `@deepseek-ai/dsh-tools` peer 与实测名单的事实源是 `packages/plugin/package.json`；README 与徽章是投影，由 `tests/packaging.test.ts` 与评审核对。
9. **I9 客户端文案与样式单源**：可见文案只住 `copy/**`；样式只住 `styles/*.css`，`styles.tsx` 不写规则。
10. **I10 落盘纪律**：源清单、书架与凭据文件是内存活体 + 按文件名排队的原子写；「不存在」与「损坏」不折叠；凭据以 `secrets.json` 为唯一持久之家，写入 resolve = 已落盘，迁移期内嵌只作种子、store 有值即权威，业务清单按条剥 auth；缓存有效性靠指纹入名，不做删除式失效；本地副本发布与入架之间不建跨文件事务。

## 6. 结构判据（门）

- **分层与层序**：ESLint `boundaries/dependencies`（`eslint.config.ts`）；解析器适配住 `scripts/eslint-boundaries-resolver.cjs`。
- **值依赖无环、动态 import 白名单**：`tests/boundaries.test.ts`。
- **构建期纯度**：`packages/plugin/tsdown.config.ts` 的 `dsh-novel-bundle-purity`。
- **包形、发布面与兼容声明**：`tests/packaging.test.ts`。
- **测试布局、命令与真机验证**：见 `AGENTS.md` 的「编码与测试」「构建与门」「真机验证」三节；本文不重复。

## 7. 术语（canonical，含禁用词）

命名新概念先查本节；没有合适词就先在这里加一条（canonical + 禁用同义词），再写代码。

- **书源**：一个 legado 规则包——某站点的搜索 / 详情 / 目录 / 正文取值规则与登录态载体。禁用「源站」指它；站点是网络地点，不是规则包。
- **方言**：书源导出的三种形态：legado 平铺 / legado 对象 / Native（android-ebook）。
- **规则字段表**：书源规则字段的登记处，一个模型键一行；导入、方言映射、展平、配对都从它派生。
- **存量收敛**：已落盘书源按 raw 收敛到当前模型形状的唯一机械（触发点只有 `SourceRegistry.load`）。
- **凭据层**：书源与朗读引擎的登录态单独落 `secrets.json`（唯一持久之家）；加载时水合回内存 `auth` 供同步读，业务清单按条剥 auth，迁移期内嵌只作种子。
- **取值链**：`||` 分支、组合符与终端（`@text` / `@href` / `@html` …）构成的链。
- **净化尾 / 片级尾**：`##pattern##replacement` 是净化尾；其后的 JS 区独立成「片」，按片序求值。
- **Miss / 空 List**：取位失败与解析到空集合是两种值，任何一处都不许折叠。
- **段级定位**：规则错误必须带段号与片段，不许只给一句「解析失败」。
- **失败半径**：一份文档 / 一条声明 / 一处资源读不出时，后果只作用在那一格（`FINDING_RADII`）。
- **架位**：书架上的一条记录，凭 `bookKey` 认；不是一本书的全局身份。禁用「书」指代架位。
- **原版页图**是 PDF 某一页按需渲染的图片。资源标识只在所属架位内有效。文字重排、听书和 TXT 导出仍取同一章的文字层。
- **阅读版式**含小说排版、文档排版、PDF 原版和摸鱼。
- **单位律**：条 / 本 / 家三种身份不许互读——逐源行数条、作品视图数本、参与集数家。
- **参与集**：一次聚合搜索 / 浏览被允许参与的源集合（界面 / 发现面 / AI 工具面各一个谓词）。
- **作品视图**：搜索结果按「书」归并后的呈现层视图；不碰书的身份与架位。禁用「合并结果」指它。
- **可丢弃投影**：客户端只为跨卸载存活的现场镜像；真相始终在 Node 半。
- **现场**：模块级的跨卸载状态（路由、筛选、任务镜像、播放会话），各自持 seq / 代际守卫。
- **阅读场景**：阅读器的当场面与注释载荷、返回句柄、Esc 命令、离开一问与入架写入（`ReaderScene`）。
- **听书缺省**：起播参数四格生效值的来源裁决：链序 = 优先级、读时求值、逐格失败半径。
- **段合成**：听书一个播放单元的合成：缓存命中即回执、同键在途合并、取消位沿合并槽下传。
- **朗读源**：一类合成出处，按 id 判身份：内置（`builtin:`）、HTTP 订阅、浏览器直出（`browser:local`）、宿主 / 社区语音服务（`cordis:*`）。
- **语音服务**：宿主或社区插件经 cordis 暴露的合成服务，由适配器归一成 `SpeechEngine`；缺席 / 未就绪 / 在场读不出三态不折叠（`ADR-0083`）。
- **音色作用域**：角色锁与旁白的命名空间，由引擎 id、供应商与模型决定；换供应商即换作用域，旧记录按当前目录迁移。
- **能力表**：一个源被授予的外部能力：`net` / `cookie` / `webview` / `cpuMs` / `memoryMb` / `filesystem`。
- **同站 / PSL**：同站按 eTLD+1 判断。转发请求头还要比对端口（`ADR-0170`），脚本读取 Cookie 不比端口（`ADR-0172`）。
- **配置缝**：`packages/server/src/config.ts` 的默认值、归一与校验；归一后作为服务装配的输入。
- **组合根**：`packages/plugin/src/index.ts` 的装配与注册入口；服务层不许反向 import 它。
- **DSH 组件**：`cordis.patch.yml` 的一条 `insert` row：独立 Loader entry / fiber，可单独启停；一个 npm 包可声明多条，不等于 workspace 包。
- **workspace 包**：`packages/*` 的构建期内部包；DSH 不可见；最终仍汇总成一个 npm 包。
