# dsh-novel

[![CI](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@xrn1997/dsh-novel.svg)](https://www.npmjs.com/package/@xrn1997/dsh-novel)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Tested with DSH 0.1.7-rc.1 … 0.2.3-alpha.4](https://img.shields.io/badge/DSH-0.1.7--rc.1%20%E2%80%A6%200.2.3--alpha.4-brightgreen)](#兼容性)

**在 DeepSeek Harness（DSH）里读网络小说与本地书。** 支持导入 [legado](https://github.com/gedoor/legado) 书源、聚合搜索与按源逛书城；提供**连续滚动、翻页阅读、摸鱼模式**三种阅读方式，支持**多角色有声剧听书**（能力分档、演员表纠错、可选章节导演、整章导出）与 **TXT / EPUB** 本地导入，并附带按需暴露的六个 `dshnovel_` AI 助手工具与中英双语界面。

![书城：四 tab 顶栏与满高双栏平铺工作台（示意数据）](docs/screenshots/screenshot-01.png)

_书城：左栏搜索书源并展开该源自己声明的分类，右侧是按源顺序展示的自适应书卡（书源与书目均为示意数据）。_

- **要求**：DSH（兼容窗口见[兼容性](#兼容性)）· `Node.js >= 24`
- **数据**：书源 / 书架 / 缓存 / 本地书住本机 `$DSH_HOME/novel/`（默认 `~/.dsh/novel/`）；除你显式启用的朗读引擎与章节导演外，不上传书源、书架、阅读进度或本地书内容

## 目录

- [安装](#安装)
- [快速上手](#快速上手)
- [功能](#功能)
- [界面与交互](#界面与交互)
- [AI 助手工具](#ai-助手工具)
- [本地书格式（TXT / EPUB）](#本地书格式txt--epub)
- [兼容哪些书源](#兼容哪些书源)
- [HTTP API](#http-api)
- [兼容性](#兼容性)
- [数据存储与安全](#数据存储与安全)
- [可调项](#可调项)
- [常见问题](#常见问题)
- [文档](#文档)
- [贡献与许可](#贡献与许可)

## 安装

插件装进哪个 profile，就在那个 profile 里生效；不绑定宿主的发行形态。运行与源码构建要求 `engines.node >= 24`（事实源住 `packages/plugin/package.json`）。

```powershell
dsh plugin --profile <profile> add @xrn1997/dsh-novel
```

重启宿主后，左侧栏出现「小说」全局面板入口，点击在中央面板打开 **书架 / 书城 / 书源管理 / 设置** 四个并列 tab。侧栏入口需要宿主提供 `slots` / `layout` 界面 bundle；不带界面 bundle 的 profile 只挂 Node 半与 AI 工具。

三种安装渠道：

- **npm 安装**（推荐）：使用预构建产物，无需构建工具链。
- **GitHub Release 预构建包**：发版工作流在 `V*` tag 上产出自带 `lib/` 的 tarball，不碰 npm registry：
  - 最新版：`dsh plugin --profile <profile> add https://github.com/xrn1997/dsh-novel/releases/latest/download/dsh-novel.tgz`
  - 指定版本：`dsh plugin --profile <profile> add https://github.com/xrn1997/dsh-novel/releases/download/V<版本>/xrn1997-dsh-novel-<版本>.tgz`
- **从源码安装**：本包没有 `prepare`，直接安装远端源码（`github:` / `git:`）不会自动构建，缺 `lib/` 会被宿主拒绝挂载。请先克隆仓库执行 `pnpm install && pnpm build`，再用 `dsh plugin --profile <profile> add link:<克隆目录>/packages/plugin` 挂载。

卸载：

```powershell
dsh plugin --profile <profile> remove @xrn1997/dsh-novel
```

**宿主兼容声明分两层**：安装许可由 `peerDependencies` 决定，`dsh plugin add` 校验不满足时直接拒绝安装（`installation rejected`）；实测名单只列真机跑过的版本。两层的事实源与完整名单见[兼容性](#兼容性)（`ADR-0020`）。

## 快速上手

1. **导入并验证书源**：打开「书源管理」tab，拖入 / 多选 `.json` 文件或粘贴 legado 书源 JSON；导入在后台运行并按地址自动去重。随后在顶部**待办收件箱**一键验证未验证或坏源（并发 5 路限流）。
2. **找书或导书**：在「书架」顶部搜书名 / 作者聚合全部启用源；或去「书城」按源浏览分类；也可点击书架末位卡片直接导入本地 **TXT / EPUB**。
3. **开始阅读或听书**：点书进阅读器，进度自动保存。点右上角 **Aa** 可切换连续滚动 / 翻页阅读 / 摸鱼模式、字号栏宽与纸张色；点顶条 **听书** 或选中正文 **从本段听** 即可开始朗读。
4. **调整参数与引擎**：切到「设置」tab 调整搜索超时、缓存上限、代理、AI 工具暴露档位、听书默认引擎、章节导演与朗读订阅。
5. **让 AI 助手协同**：在「书源管理」把常用可靠书源勾选进 **AI 搜索**，之后直接在对话里说「帮我搜一本《XX》读第三章」或「排查 XX 书源为什么坏了」（默认 `on-demand` 下模型会先加载内置 `novel-reading` skill）。

## 功能

左侧栏「小说」面板包含 **书架 / 书城 / 书源管理 / 设置** 四个并列 tab；界面、探针与 AI 工具共用同一套服务端实现。

### 书架与找书：聚合搜索、后台泳道与满高书城

![书架：四 tab 顶栏、最近阅读排序、筛选与本地导入入口（示意数据）](docs/screenshots/screenshot-03.png)

_书架：按最近阅读排序，支持在读 / 未读 / 本地筛选与批量管理，末位常驻本地书导入入口（示意数据）。_

- **书架管理**：按最近阅读排序，支持在读 / 未读 / 本地筛选与多选批量删除（删除本地书同步清理磁盘副本）。封面底左标注来源书源或「本地」，不在架的书离开阅读器时会先询问是否加入。
- **聚合搜索与全局泳道**：在书架顶部一次搜遍所有启用源，结果按（书名，作者）归并、相关结果优先、失败源逐家点名。搜索是服务端后台任务——切走界面**不中断**本轮搜索：运行中会在全局状态层展示常驻**搜索泳道**（任意界面可见可停），结束后书架顶部保留「本轮搜索」条以便回到结果页。
- **满高书城工作台**（见首图）：左栏吸顶搜索框与按源展开的分类树（带类数胶囊），右区自适应多列图文书卡（不跨源合并，顺序跟随书源）。点击书卡打开详情抽屉，可查看封面与简介、直接试读/加架，或发起「在其他源找这本」。

### 三种阅读方式：连续滚动、翻页阅读与摸鱼模式

阅读器支持**连续滚动**、**翻页阅读**与**摸鱼模式**三种方式，在 **Aa** 面板随时切换，快捷键 `Alt+M` 在摸鱼与上次常规方式间往返，`Esc` 逐层收起浮层并返回。

![阅读器：翻页阅读模式与自适应纸墨排版（示例正文）](docs/screenshots/screenshot-04.png)

_翻页阅读：宽屏双页对开、窄屏单页，自动记忆字号 / 行距 / 栏宽与纸张配色（示例正文）。_

- **连续滚动与翻页阅读**：
  - 连续滚动自动预取下一章、裁剪过远的历史章节并补偿滚动位置；翻页模式按舞台宽度自适应双页或单页，支持拟真翻书 / 平移 / 直切三种动效（尊重系统减少动态效果），点击左右侧、`←`/`→`、`Space`、滚轮或触屏横滑均可翻页。
  - **Aa** 面板支持字号、行距、像素栏宽、预设纸色 + 带实时对比度提示的 HSL / Hex 自定义纸色取色器，以及控制器层强制深色。
  - 目录抽屉支持关键词即时过滤与定位当前章；顶部「下载」支持整本 / 当前章起 / 仅当前章范围流式导出纯文本。

![摸鱼模式：伪装会话流、状态坞真读数与右侧文件坞（示意数据）](docs/screenshots/screenshot-08.png)

_摸鱼模式：把阅读伪装成会话工作台——上方是伪装对话流，底部输入卡选择工作区后可绑定宿主空白会话，状态坞显示真实阅读与听书读数，右侧文件坞充当伪装目录（示意数据）。_

- **摸鱼模式**：
  - **伪装会话流**：只呈现当前章，正文按宿主原生 Markdown 规则分组（支持流式揭示或即时直出、三种呈现风格、EPUB 插图资源条）；底部状态坞四格始终展示**真实读数**（章进度 / 本章剩余 / 全书进度 / 听书控制），点击各格弹层查看目录、明细、统计或控制听书。
  - **绑定宿主空白会话**：输入卡可选择工作区并绑定空白宿主会话，支持文字、文件 / 图片附件、粘贴与拖放；`+`、`/`、`@` 与命令弹窗复用宿主输入管线，发送成功后清空草稿并精确打开同一会话交接给宿主（目标已有草稿或附件时拒绝覆盖）。
  - **右侧伪装文件坞**：可拖拽调宽（窄屏收成覆盖抽屉），点击章节文件即跳章，点击 `README` 等布景文件可打开带行号与 Markdown 渲染的预览标签，支持快速打开与轨迹台账视图。

### 听书与有声剧：多角色配音、跨界面续听与整章导出

![听书与有声剧：正文跟读高亮、底部听书条与就地演员表抽屉（示例正文）](docs/screenshots/screenshot-06.png)

_听书与有声剧：正文逐段跟读高亮并带段首三角；T1/T2 引擎在条上亮出「说话人 · 情绪」胶囊，点开即可就地打开演员表与纠错抽屉（示例正文）。_

![跨界面续听：书架封面顶左「正在听」角标与展开态浮窗边栏（示意数据）](docs/screenshots/screenshot-07.png)

_跨界面续听：离开阅读器后，浮窗边栏带着当前进度继续播放；书架封面顶左标出「正在听」，底左保留来源或「本地」标记（示意数据）。_

- **起播、跟读与进度统一**：
  - 点击阅读器顶条「听书」从当前可见段起播，或选中正文任意文字点击「从本段听」。听书推进时正文换字色、段首标小三角并自动跟随可视区；读者手动滚动 / 翻页 / 点目录后跟随让位，点击「定位到正在念的段」重新接上。
  - 翻页模式下听书条收敛为底部居中浮岛；摸鱼模式下收进状态坞第四格弹层（段推进只高亮、跨章才同步章节）。离开阅读器后，屏幕浮窗继续播放（胶囊 / 展开边栏两态，支持拖移、贴边吸附与调整宽高）。
  - 听书与阅读共用同一条书架消费进度（摸鱼模式仅跨章同步章节），音色、语速、音量按书记住。
- **四类朗读引擎源**：
  - **内置朗读**（开箱即用，仅合成中文、无音色选择）
  - **浏览器本地语音**（调用设备系统语音直接出声，不走网络合成）
  - **legado HttpTTS 订阅**（在「设置 → 听书 → 朗读引擎与订阅」粘贴 JSON 或从 URL 拉取，坏条逐条剪除；登录态仅存本机且导出剥离，订阅自带 `header` 原样保留）
  - **`dsh-xiaomi-tts`**（独立第三方插件，见 [npm](https://www.npmjs.com/package/dsh-xiaomi-tts)；仅在安装且配好供应商时列出，未就绪时在引擎管理灰显并附原因码）
  - 语速由服务端能力与播放端补速协作兑现，滑杆数值即实际听感速度；跳段、停止与关页会立即中止在途合成。
- **能力分档（按源真实能力位判定，不按品牌硬编码）**：

| 档位   | 适用引擎                                                                                  | 实际听感与功能                                                     |
| ------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **T0** | 内置朗读、浏览器本地语音、缺少足够同语音色的订阅源，以及无稳定同语音色的 VoiceDesign 模型 | 单声整段朗读；VoiceDesign 类模型仅在整章有声剧导出里按角色生成声线 |
| **T1** | 声明至少两枚同语音色且模板消费音色的订阅源，或宿主语音服务的多音色模型                    | 旁白 / 对白 / 内心独白分块配音，支持按角色锁音色与试听             |
| **T2** | 在 T1 之上还支持自由文本或枚举型语气指令的模型                                            | 角色音色之外叠加上下文情绪 / 语气指令（枚举型仅发声明的指令 id）   |

- **演员表、跨源图谱与章节导演**：
  - **就地演员表与纠错**：在设置卡内原地切入演员表（不另开浮层）——支持改派当前句、锁定角色音色、试听、合并别名、逐条撤销已生效纠错；只出现一次且无对白的候选词收进**未确认角色**折叠区，支持「非角色」逐条或批量剔除、一键切换角色性别；若已配置导演模型，可直接点 **AI 整理**清理非角色词、合并别名、修正性别并复核当前句（进行中可取消）。某片被上游退回旁白音色时，胶囊旁亮黄标提示原因。
  - **跨源书身份与图谱**：同一本（归一书名 + 作者）在多个源各有一条架位时，进度各自独立，但共用一份角色名册、别名与音色锁（落在 `dataDir/tts-graph/` 与 `dataDir/tts-plans/`）。仅当书架上再无任何条目指向同一身份键时才清理图谱。
  - **可选章节导演（默认关闭）**：开启后仅把当前章压缩剧本（对白 + 邻近旁白，不整章外送）交宿主 `llm` 服务后台复核，规则版先返回、不阻塞首句起播，超时或无服务时 100% 退回规则版。必须在「设置 → 听书 → 章节导演」显式选齐服务商与模型后才能保存启用，不做自动路由。
  - **整章有声剧导出**：在阅读器或摸鱼台听书设置卡内发起，Node 半后台合成整章并提供下载（支持进度、取消、告警与失败原因上屏）。

### 书源管理：后台导入、五态体检与登录态

![书源管理：待办收件箱、五态读数与 AI 搜索标记（示意数据）](docs/screenshots/screenshot-02.png)

_书源管理：待办箱置顶坏源与未验证源，下方列表统一承载五态过滤、AI 搜索勾选、试跑、登录态与启停控制（示意数据）。_

- **后台导入与去重**：支持拖放 / 多选 `.json` 文件或粘贴 JSON 文本，导入在后台执行不因切页中断，按地址自动去重（已有可用源跳过，坏源 / 未验证源被新条替换）。
- **待办收件箱与五态状态机**：顶部待办将坏源与未验证源置顶成任务卡，一键发起 5 路并发验证。网络类失败进入「待复核（`review`）」并按 10 分钟 / 60 分钟两轮退避，未到点的源在批量验证时跳过，可通过行内「试跑」手动立即复核；已 `verified` 的源遇网络失败保留可用结论并留痕。规则类失败则标记为「不可用（`broken`）」。
- **AI 搜索与登录态**：行内与批量条可独立勾选 **AI 搜索**（与启停正交）；支持录入 cookie、执行 `loginUrl` 与 `loginUi` 表单/按钮登录脚本。

## 界面与交互

面板挂在宿主左侧栏「小说」一行，打开是四个平级 tab：**书架 / 书城 / 书源管理 / 设置**；搜索与阅读是 tab 之下的沉浸流，返回固定落书架。跨 tab 的现场（筛选、勾选、任务、搜索轮次、播放会话）是模块级的，切 tab 不丢；真相都在 Node 半，客户端只持可丢弃投影。

- **基础状态**：加载给骨架，空态只在「干净跑完」时出现；读面失败落「不可用 / 加载失败」并保留重试，**不折成空**。错误分两条泳道：场景内联 `ErrorBanner`（留在出事的块里）与常驻状态层的全局状态条（sticky 错误可带锚点定位）。
- **书架**：封面卡按最近阅读排序，头上有搜索框、筛选（全部 / 在读 / 未读 / 本地）与多选；搜索框那一行之下是「本轮搜索」条——退出搜索页后回到终态那一轮的唯一入口（在跑的那一轮归常驻状态层的搜索泳道）。本地导入在网格末位给引导卡。
- **书城**：满高双栏工作台，左栏选源并就地展开它自己的分类（选源选类立即提交），右区是按源的自适应书卡；详情抽屉给封面、简介与本源 / 跨源动作。空态只认干净跑完，无源是独立空态。
- **书源管理**：待办收件箱 + 任务槽 + 源列表 + 导入弹层。列表有七读数（总数 / 启用 / 停用 / AI 搜索 / 未验证 / 待复核 / 坏源）、状态与分组过滤、七列表格；行内「⋯」给验证 / 试跑 / 登录态 / 权限 / 删除，最右是启停开关。权限（局域网 / WebView）走独立写口，导入与编辑带不动它。
- **搜索**：一轮是 Node 半的后台任务，退出搜索页不停；结果默认按书归并、逐源行 + 「都加架」，失败源折在页尾并点名错误码与原文。
- **阅读器**：连续滚动只渲染已载章节、向后预取 + 往回补载；Aa 面板可切翻页阅读（单 / 双页、页码、点击区、键盘 / 滚轮 / 触摸翻页）与摸鱼模式（按宿主会话界面拼的伪装工作区：对话流、状态坞、文件坞）。进度按顶条下方第一行算，存 / 取 / 复位同一口径。
- **听书**：阅读器顶条「听书」pill 起播（位置取此刻看得见的那一段），正文选区另有「从本段听」；听书条给上一段 / 播放暂停 / 下一段 / 语速 / 定时 / 定位 / 设置 / 停止；设置卡内可切分角色（单声 / 多声 / 入戏）与演员表纠错、整章有声剧导出。离开阅读器后迷你条挂在 `shell.overlay`，可展开成边栏，位置与尺寸记意图。
- **浮层**：带遮罩的是危险 / 表单动作（删书、删源、离开一问、导入、详情、引擎编辑）；目录、注释、听书设置等无遮罩浮层复用同一套 Esc / 焦点 / Tab 圈契约，同场多层按打开顺序只收最上面一层。
- **设置**：面板第四个 tab，满高双栏（左导航 + 右表单 + 底边保存条），值走宿主设置面；宿主没有设置面时明确报不可用而不是空白。字段说明常显、非法值留在草稿里并标 `aria-invalid`，保存即写活配置、不重载插件。

像素值、断点、文案键与组件结构的唯一定义在 `packages/client/src/` 与 `tests/client/`，这里不抄读数。

## AI 助手工具

六个 `dshnovel_` 工具与界面、探针共用同一套服务层实现（命名硬边界见 `ADR-0020` 与 `AGENTS.md`）。

| 工具                     | 用途                                                                                                                                                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dshnovel_search`        | 在用户标记为 **AI 搜索**的已启用文本书源中聚合搜索：按（书名，作者）归并逐源列行，`failed` 逐家点名，`searched`/`answered`/`filtered`/`eligible` 自报本轮账目（`eligible` 为 0 表示尚未勾选 AI 搜索源）。返回的 `url` 即后续工具的 `bookKey`，调 `read` / `toc` 需同时带 `sourceId` |
| `dshnovel_read`          | 取指定书第 N 章（0 起）的纯文本正文（含章名）；图文书插图转为 `[图片：替代文字]` 或 `[图片]` 占位                                                                                                                                                                                   |
| `dshnovel_toc`           | 取书籍目录，返回章名、0 起 `chapterIndex` 与章节 URL；超 1000 章时规范值返回前 1000 章，`total` 仍为全书章数且 `chapterIndex` 可读任意章                                                                                                                                            |
| `dshnovel_shelf`         | 书架与进度管理：`list` / `add` / `save_progress` / `remove`                                                                                                                                                                                                                         |
| `dshnovel_source`        | 书源管理：`list` / `probe`（真实请求 + 段级失败定位）/ `enable`·`disable` / `ai-enable`·`ai-disable` / `remove`                                                                                                                                                                     |
| `dshnovel_import_source` | 导入 legado 书源 JSON 文本（对象或数组），规范化落盘不探针，逐条结果见 `outcomes[]`                                                                                                                                                                                                 |

工具返回的源可控文本（书名、作者、章节名、错误正文）都包在**外部数据围栏**里交给模型——围栏 id 每次调用随机，内容里伪造的闭合标记收不了口；写动作（导入、删源、启停、AI 标记、加书/移出/存进度）在宿主有审批服务时会先问你一次，没有审批服务的老宿主上直接放行并记一条日志。

工具暴露策略由配置 `agentTools` 控制（在面板「设置」tab 改完即生效）：

- **`on-demand`（缺省）**：六个工具默认不占上下文工具表；模型在需要读小说时加载内嵌 `novel-reading` skill，**下一步**起工具进入可见集（也可在输入框打 `/novel-reading` 预载，对**下一条消息**生效）。
- **`always`**：六个工具随每次请求常驻工具表。
- **`off`**：六个工具在任意请求中均不声明、不可调用。

<details>
<summary>关于会话恢复与宿主能力退化的详细说明</summary>

- 恢复或 fork 的会话：若上一份请求头已保留工具声明（native 路线），工具继续可见无需重载；PTC 路线请求头只记 `run_code`，恢复后需要重新加载 `novel-reading` skill。
- 宿主代际兼容：新宿主按逐 agent 可见集即时重算；不支持该能力的旧宿主退回逐 step 判据，或按常驻生效。
- 宿主 `skills` 服务缺席时：`on-demand` 自动退回常驻并在日志点名（服务出现后自动恢复）；若 `skills` 在场但模型侧未挂载 `skill` 工具，请改用 `always` 或 `off`。

</details>

## 本地书格式（TXT / EPUB）

书架末位「导入本地书籍」收 `.txt` 与 `.epub`，服务端严格**按文件内容分流**（ZIP 魔数按 EPUB 解析，其余走 TXT 解码），不互相兜底。

| 格式                       | 支持范围                                                                                                                                                       | 明确边界                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| **TXT**                    | BOM 优先 → UTF-8 严格探测 → GBK 回退；内置标题行切章（第X章 / 卷 / 回 / 节 / 番外等）                                                                          | 固定内置标题行正则；拒绝含 NUL（`U+0000`）或全空白文件；入口按魔数点名拒收 PDF / MOBI / UMD                                |
| **EPUB 2 / 3**（流式排版） | 按 spine 主序列计章；原书目录树（nav / NCX 含章内锚点）；封面；正文插图（JPEG / PNG / GIF / WebP 与静态整页单图 SVG）；基础排版标签与表格；脚注 / 附录补充面板 | **不加载出版方 CSS 与字体**；不支持固定版式、DRM 加密、脚本交互与音视频；剥离正文装饰内联 `<svg>` 并留说明；不加载远程图片 |

- **持久化「导入说明」与细粒度失败半径**：有损导入（某文档读不出正文、某条目录/锚点失效、某张图片缺失等）只作用于受损那一处，并在 `GET /local/warnings` 持久化留痕——书架就地显示，阅读器内可随时回看「导入说明」（带告警的导入不自动跳入阅读器）。仅当容器损坏、缺可读主序列或声明封面读不出等书级故障时才整本拒收并点名原因（`ADR-0061`）。
- **纯文字出口**：插图只在 EPUB 阅读器内渲染；TXT 导出与 `dshnovel_read` 将插图投影为 `[图片：替代文字]` 占位，不提供 EPUB 或图片导出。

## 兼容哪些书源

兼容 legado 书源的**声明式子集**：

- **规则与选择器**：取值链、组合符（`||`、`&&`、`%%`）、`##` 与 `###` 尾配对替换（含 JS 片级尾）、AllInOne 单段整页正则、JSONPath（含 `.*` 通配与过滤器）、XPath 子集、隐式 CSS 选择器、`!` 与方括号区间排除、`@html` / `@all`、`@put` / `@get`、对象形态方言（含 `ruleBookInfo.init` 详情上下文初始化）、URL 模板与 `charset` 双用途、`url,{json}` POST 请求及相对 URL。
- **脚本与状态面**：`@js` 沙箱（脚本完成值语义 + 顶层 `return`/`await` 回落，`eval`/`Function` 可用，Rhino 形参遮蔽重写、宽松 JSON 对象）、`jsLib` 源级函数库、`searchUrl` 的 `@js`/`<js>` 形态、宿主垫片（`java.log` / `getElement` / `setContent` / `cookie` / `source.getVariable` 等）、对称加密侧、中文简繁转换（`opencc-js`）、真实 cookie jar、`loginCheckJs`、源级 `concurrentRate` 限速、源变量/cache 落盘，以及 `webView` / `webJs`（支持 POST 与内联 html，驱动本机 Edge / Chrome；**对书源默认关闭**，需在设置页逐源授予，见下条「权限」）。缺省请求携带浏览器 UA。
- **确定性报错（宁炸不猜）**：认不出的语法在**解析期**抛出 `UnsupportedRuleError` 并带段级定位，绝不拿空结果冒充失败；触发灾难性回溯的病态正则受单规则时间死线保护，超时只中止该条规则并点名。没有可用浏览器或依赖移动端宿主专有 API 时会明确报错。

兼容状态的机器口径由 `tests/legado-coverage/matrix.ts` 逐行记录（实现 / 环境不适用 / 待拍板三态，随 `pnpm test` 自证，说明见 [AGENTS.md](https://github.com/xrn1997/dsh-novel/blob/main/AGENTS.md)）。

## HTTP API

事实源：`packages/shared/src/wire.ts` 与同目录 `wire-*` 模块（`wire.ts` 是 barrel；body 读口只在 Node 半）；本节是路由名单的投影。

所有路由以 `/novel-api` 为前缀：

- **访问控制（只服务本机）**：① 请求来自本机 loopback；② `Host` 在允许名单内（`localhost` / `127.0.0.1` / `[::1]`，自定义域名需配置 `apiAllowHosts`）；③ 若带 `Origin` / `Referer` 须同源（缺席则放行以支持本机 `curl`）；④ 携带宿主凭据时仅放行 **owner**，非 owner 会话返回 403（`ADR-0103`）。远程打开面板时 API 返回 403 属既定安全边界。
- **响应格式**：常规 JSON 路由返回统一信封 `{ ok, value | error }`（错误带 `code` 与可选段级定位）。`GET /export`、两条 SSE 流、`GET /local/resource`、`GET /tts/audio` 与 `GET /tts/drama-export/audio` 直接返回流式或二进制响应，不套信封。

| 面         | 路由                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 健康检查   | `GET /novel-api`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 书源       | `GET /sources`、`POST /sources/import`（后台任务，body `{files:[{name,text}]}`，上限 32MB）、`GET /sources/job-status`、`POST /sources/batch-probe`、`POST /sources/batch-enabled`、`POST /sources/batch-ai-search`、`POST /sources/batch-delete`、`POST /sources/:id/probe`、`POST /sources/:id/enabled`、`POST /sources/:id/ai-search`、`POST /sources/:id/auth`、`POST /sources/:id/capabilities`、`DELETE /sources/:id`                                             |
| 搜索与阅读 | `GET /search`、`GET /search/plan`、`POST /search/job`、`GET /search/job-status?since=N`、`GET /search/job-stream?since=N`（SSE，首帧即 baseline）、`POST /search/job-cancel`（保留已搜出的命中）、`GET /book`、`GET /toc`、`GET /navigation`、`GET /chapter`（`?refresh=1` 绕过缓存）                                                                                                                                                                                   |
| 书城发现面 | `GET /explore/kinds`（按源列分类标题，零网络请求）、`POST /explore/list`（body `{sourceId, kind}`）、`POST /explore/list/more`（续同一轮）、`GET /explore/list/job-status`（全量快照）、`GET /explore/list/job-stream`（SSE）                                                                                                                                                                                                                                           |
| 书架       | `GET /shelf`、`PUT /shelf/:key`（`title` / `progress` / `listen` / `patch`）、`DELETE /shelf/:key`、`POST /shelf/batch-delete`（本地书连带删副本）                                                                                                                                                                                                                                                                                                                      |
| 听书       | `GET /tts/sources`、`POST /tts/synthesize`、`GET /tts/audio?key=…`、`GET /tts/plan`、`GET /tts/cast`、`PUT /tts/cast`、`POST /tts/cast/constraint`、`POST /tts/cast/organize`（用显式选定的导演模型整理演员表）、`POST /tts/drama-export`、`GET /tts/drama-export`、`POST /tts/drama-export/cancel`、`GET /tts/drama-export/audio?key=…`、`GET /tts/engines`、`POST /tts/engines/import`、`PUT /tts/engines/:id`、`DELETE /tts/engines/:id`、`GET /tts/director/models` |
| 导出       | `GET /export`（流式 TXT，`from`/`to` 为 1 基含端区间，缺席 = 全本；响应头 `X-Novel-Total-Chapters` / `X-Novel-Range`；倒置范围 422，连接断开即停止抓取）                                                                                                                                                                                                                                                                                                                |
| 本地书     | `POST /local/import?name=…`、`DELETE /local?id=…`、`GET /local/document?id=&documentId=`、`GET /local/resource?id=&resourceId=`、`GET /local/warnings?id=`                                                                                                                                                                                                                                                                                                              |

## 兼容性

事实源：`packages/plugin/package.json` 的 `peerDependencies` 与 `dsh.compatibility.dshReleases`；本节是它们的投影。

- **装得上**：`@deepseek-ai/dsh-tools` 的 peer 窗口是 **`>=0.1.7-rc.1 <0.3.0-0`**；窗口外没有支持面。
- **真跑过**：DSH **0.1.7-rc.1、0.1.7-rc.2、0.2.0-rc.2、0.2.1-rc.1、0.2.1-rc.2、0.2.1-rc.3、0.2.1-rc.5、0.2.2-rc.1、0.2.2-rc.3、0.2.2-rc.5、0.2.3-alpha.4**。窗口内其他版本没实测过。
- **Node**：`engines.node >= 24`（事实源同上）。
- **退化行为**：不带 `slots` / `layout` 界面 bundle 的 profile 只挂 Node 半与 AI 工具，不显示侧栏入口；宿主 `skills` 服务缺席时 `on-demand` 退回常驻并留日志。

## 数据存储与安全

事实源：`ARCHITECTURE.md`「Node 半与依赖方向」的数据根、落盘与缓存条目；本节是用户投影。

默认存于 `$DSH_HOME/novel/`（未设置 `DSH_HOME` 时为 `~/.dsh/novel/`，可用 `dataDir` 改写），与项目仓库分离：

```text
$DSH_HOME/novel/
├── sources.json       # 书源清单（含登录态，仅存本机）
├── shelf.json         # 书架、阅读进度与听书位置
├── tts-engines.json   # 朗读引擎订阅（auth 仅存本机、导出剥离；header 原样保留）
├── source-state.json  # 脚本可见的按源状态（cookie / 变量 / cache 垫片）
├── tts-graph/         # 角色图谱与人工纠错（跨源同书共用；按身份键清理）
├── tts-plans/         # 章计划缓存（纯派生；删除后下次开章重建）
├── drama-export/      # 整章有声剧导出成品（保留最近 2 份）
├── cache/             # 目录 / 正文缓存（按 mtime 近似 LRU；默认上限 200MB）
│   └── tts/           # 合成音频缓存（按 mtime 近似 LRU；默认上限 128MB）
└── local/             # 本地书：TXT 为 <uuid>.txt + <uuid>.json
                       # EPUB 为 <uuid>/（原文 + 派生文档 + 资源）+ <uuid>.json
```

- **网络**：除按书源规则访问站点，以及你显式启用的朗读引擎与章节导演外，不联网；不上传书源、书架、阅读进度或本地书内容。
- **登录态**：书源登录态、cookie 与源变量只存本机；导出时剥离（订阅自带 `header` 原样保留）。
- **清理**：缓存没有「清缓存」入口是设计而非缺失；失效靠指纹入名，旧条目按容量近似 LRU 淘汰。

## 可调项

事实源：`packages/server/src/config.ts` 的默认值、归一与校验；下表是默认值的投影。

旋钮都有默认值，可在 profile 的 `cordis.patch.yml` 中该插件行的 `config` 字段改，也可在小说面板「**设置**」tab 中分区编辑。除 `dataDir` 与 `apiAllowHosts` 需修改文件并重启宿主外，其余 18 项保存后**立即生效**。

![设置页：四 tab 顶栏、运行参数左侧分区导航、字段人话回读与底部保存条](docs/screenshots/screenshot-05.png)

_设置 tab：左导航按功能分区并带字段计数，右区提供单位换算与预设档，底部常驻保存条（`Ctrl/⌘+K` 筛选、`Ctrl/⌘+S` 保存）。_

| 键                        | 缺省                 | 说明                                                                                                      |
| ------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------- |
| `dataDir`                 | `$DSH_HOME/novel/`   | 数据根目录（修改需重启，见 [数据存储与安全](#数据存储与安全)）                                            |
| `searchTimeoutMs`         | `15000`              | 单源搜索超时（毫秒）                                                                                      |
| `searchParallel`          | `5`                  | 聚合搜索并发源数                                                                                          |
| `jsTimeoutMs`             | `15000`              | JS 沙箱执行预算（毫秒，搜索 / 目录 / 正文 / 探针 / 登录共用）                                             |
| `cacheMaxBytes`           | `209715200`（200MB） | 目录 / 正文缓存上限（字节；按 mtime 最旧的近似 LRU 淘汰，读命中不续命）                                   |
| `exportDelayMs`           | `300`                | 范围导出章节间抓取间隔（毫秒，串行限速）                                                                  |
| `localImportMaxBytes`     | `52428800`（50MB）   | 本地书导入文件大小上限（字节，TXT / EPUB 共用）                                                           |
| `proxyUrl`                | 启动时自动探测       | 出站代理；`'direct'` 强制直连，或显式指定如 `'http://127.0.0.1:7897'`（裸 `host:port` 按 `http://` 补全） |
| `ttsDefaultEngine`        | `builtin:baidu`      | 默认朗读引擎标识（内置 `builtin:baidu`、浏览器 `browser:local` 或订阅 id）；按书选择优先                  |
| `ttsDefaultRate`          | `1`                  | 新书默认朗读语速（0.5–3，一位小数档）；在播放器修改后按书记住                                             |
| `ttsDefaultVolume`        | `0.8`                | 新书默认朗读音量（0–1，一位小数档）                                                                       |
| `ttsCacheMaxBytes`        | `134217728`（128MB） | 合成音频缓存上限（字节，最小 1 MiB；单段超限时延后一轮淘汰以免刚合成即 404）                              |
| `ttsPrefetchParagraphs`   | `10`                 | 播放近章尾时提前合成的下一章开头段数；`0` 表示不预取下一章                                                |
| `ttsDirectorEnabled`      | `false`              | 可选章节导演开关（仅把压缩剧本交宿主 `llm` 复核）；需先选齐服务商与模型才能保存启用                       |
| `ttsDirectorProvider`     | 未选                 | 章节导演使用的宿主 `llm` 服务商（`listProviders()` 之一，不做自动路由）                                   |
| `ttsDirectorModel`        | 未选                 | 所选服务商下的模型（`listModels(provider)` 之一）                                                         |
| `ttsDirectorTimeoutMs`    | `8000`               | 单次后台导演超时（毫秒，2,000–120,000），超时立即中止并沿用规则版                                         |
| `ttsDirectorMaxFragments` | `40`                 | 单批送审片段上限（1–100），优先保留低置信度对白与上下文                                                   |
| `apiAllowHosts`           | 不追加               | `/novel-api` 同源 fence 的本机 Host 名单追加项，如 `['dsh.local']`（修改需重启）                          |
| `agentTools`              | `on-demand`          | AI 工具暴露档位：`on-demand`（按需加载 `novel-reading` skill）/ `always` / `off`                          |

注：面板设置页依赖宿主设置面（`ctx.remote.settings` 的 `describe` / `mutate`）；设置面缺席时 tab 仍常驻并提示不可用，配置仍可写 profile 的 `cordis.patch.yml`。所有整数、小数位、URL 与 Host 名均在加载期与保存期严格校验；非法值或 `NaN` / `Infinity` 会被拒绝（配置页保存失败时保留草稿），显式 `null` 按缺省值处理。

## 常见问题

**搜索结果全是「网络错误」，或正文显示为空白？**
DSH 的 Node 进程通过 undici 发请求，**不会读取系统代理设置**。对仅代理可达的站点，请在插件「设置 → 网络」或配置文件中显式设置 `proxyUrl`（如 `'http://127.0.0.1:7897'`）；探测顺序见 `packages/server/src/services/http/proxy.ts` 的 `resolveProxyUrl`。

**某条书源报「不支持 xx」？**
插件实现的是 legado 规则声明式子集，对无法仿真或不认识的语法会报错并定位到规则段。若报错指向移动端宿主专有 API（如原生界面唤起）或非对称/专有签名能力，可换用其他同类书源。

**`webView` / `webJs` 源报「WebView 不可用」？**
本插件通过 `playwright-core` **按需加载**本机已安装的 Edge 或 Chrome（不下载浏览器），两者均未安装时会如实报错，不会静默退回普通 HTTP 请求。

另有更早的一道闸：书源 `webView` **默认关闭**，报「WebView 未获授权」而不是启动浏览器。真浏览器会以你的本机身份出站，默认不对第三方书源开放。

**怎么给某条源开权限（局域网 / WebView）？**
在「设置 → 书源」的行内「⋯ → 权限…」里显式勾选「允许访问局域网」或「允许启动浏览器（WebView）」，保存后立即生效。默认是最小必要：书源只能访问公网、不启动浏览器；授予可以随时撤销，撤销后下一次请求就不再放行。授权只走独立写口，导入或编辑书源不会改动它——重导入同一地址也会保留你的授予。

**某条规则报「正则求值超时（疑似灾难性回溯）」？**
该书源正则含易触发指数级回溯的写法，插件在单规则时间死线到期时仅废除这一条规则以保护宿主不卡死。建议修改该书源规则（去掉嵌套量词）或换用其他源。

**面板满屏报「非受信来源」403？**
`/novel-api` 的同源 fence 默认只认 `localhost` / `127.0.0.1` / `[::1]`，防止 DNS rebinding 攻击。若通过自定义域名、hosts 别名或反向代理访问面板，请将该 Host（403 正文会点名）加入 `apiAllowHosts` 后重启插件——注意只填入自己控制的域名。

**安装后侧栏没有出现「小说」入口？**
请先重启宿主；若从源码目录调试安装，确认已先执行 `pnpm build` 生成 `packages/plugin/lib/`（详见 [AGENTS.md 的「构建与门」](https://github.com/xrn1997/dsh-novel/blob/main/AGENTS.md#2-构建与门)）。不带 `slots` / `layout` 界面 bundle 的 profile 仅提供后台与 AI 工具，不显示侧栏入口。

## 文档

- 用户面事实与界面：本文件
- 结构、依赖方向、不变量与术语：[ARCHITECTURE.md](https://github.com/xrn1997/dsh-novel/blob/main/ARCHITECTURE.md)
- 开发、门、真机验证与发版：[AGENTS.md](https://github.com/xrn1997/dsh-novel/blob/main/AGENTS.md)
- 已发布变化与升级注意：[CHANGELOG.md](https://github.com/xrn1997/dsh-novel/blob/main/CHANGELOG.md)
- 决策记录与取舍：[docs/adr/README.md](https://github.com/xrn1997/dsh-novel/blob/main/docs/adr/README.md)

## 贡献与许可

欢迎 Issue 与 PR。约定与提交流程见 [AGENTS.md](https://github.com/xrn1997/dsh-novel/blob/main/AGENTS.md)；提交前至少运行 `pnpm test`、`pnpm typecheck` 与 `pnpm lint` 并核对退出码。若扩展书源语法，请补充脱敏回放 fixture（判据见 `tests/replay/sanitize.ts`）并在 `tests/legado-coverage/matrix.ts` 落定状态。提交即表示同意以 [Apache-2.0](LICENSE) 协议授权你的贡献。

**致谢**

- 书源兼容语义的开发阶段对读参考了 legado 及其续作 [legado-with-MD3](https://github.com/HapeLee/legado-with-MD3)；仓内不保留任何外部实现快照，运行与 CI 均不依赖外部 checkout（出处仅记于本文件）。
- 本地导入的 UMD 容器头判据（文件前四字节固定为 `89 9B 9A DE`）参考了公开的逆向解析资料（如[这份 UMD 格式解析](https://zhuanlan.zhihu.com/p/572973436)），判据由仓内测试钉住。
- 听书支持第三方插件 [dsh-xiaomi-tts](https://github.com/ppy-web/dsh-plugin-xiaomi-mimo-tts)（[npm](https://www.npmjs.com/package/dsh-xiaomi-tts)）作为一类引擎源：本仓仅以 `import type` 对接其服务契约，未安装时听书其余引擎照常可用。

**说明**：本项目不提供、不内置任何书源，仅用于学习插件开发。

**许可**：[Apache-2.0](LICENSE)。
