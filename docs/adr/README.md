# 决策索引

本目录按编号收录全部 ADR：不设篇数上限，也没有归档目录。被取代的篇目不搬走，原地标 `Status: superseded by NNNN`、正文保留原样——它记的是当时的取舍与被否方案，供回查；结论以取代篇为准。

ADR 记的是**决策当时**的位置：篇目里的路径与符号可能已搬走，正文与锚点都不回改（见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)）；现行路径以 `ARCHITECTURE.md`、`AGENTS.md` 与代码为准。

状态列只反映**整篇取代**；篇内某一条被后来的篇目收窄时，正文仍按决策当时保留，收窄记录只住编号表的「管什么」列（[`0180`](./0180-retire-local-supersession-markers.md)）。

索引负责三件事：每篇的编号、状态与一句话职责（编号表），按改动面从哪读起（导读），以及入口链接。why 正文与被否方案在篇目里，不在这里重复；写作、编号与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。

## 改什么，先读哪几篇

全部篇目是决策账本，不是必读清单。动下面这几块之前先看对应的地基，其余篇目是它们在具体场景上的延伸。

| 要动的地方 | 先读 |
| --- | --- |
| 规则文法 / 取值链 / 求值 | [`0001`](./0001-fail-loud-at-parse-time.md)（解析期炸）、[`0002`](./0002-reduction-never-collapses.md)（Miss 与空 List）、[`0145`](./0145-rule-frontend-cst-ir.md)（三层前端）、[`0159`](./0159-rule-frontend-legacy-retire.md)（删旧前端） |
| 抓取 / 出站 / 书源能力 | [`0015`](./0015-one-door-for-request-and-outbound.md)（请求与出站各一个门口）、[`0170`](./0170-egress-gateway-and-header-scope.md)（出站按调用方分策略）、[`0171`](./0171-source-capability-table.md)（能力表）、[`0172`](./0172-cookie-transport-vs-script-face.md)（Cookie 分口） |
| 书源导入 / 规则字段 / 存量收敛 | [`0010`](./0010-intake-dedup-by-address.md)（同址去重）、[`0011`](./0011-registry-edit-flush-only.md)（注册表只 edit/flush）、[`0044`](./0044-rule-field-table.md)（规则字段表） |
| 搜索 / 书架 / 阅读 | [`0018`](./0018-server-side-jobs-and-progress.md)（在途工作归服务端）、[`0033`](./0033-search-book-view.md)（按书归并）、[`0122`](./0122-aggregate-search-runner.md)（SearchRunner）、[`0127`](./0127-one-reading-position.md)（阅读位置单出口） |
| 听书 / 选角 / 导出 | [`0104`](./0104-tts-defaults-source-chain.md)（起播参数来源链）、[`0129`](./0129-moyu-dock-reader-readouts.md)（听书控制器收进状态坞）、[`0132`](./0132-tts-rule-first-casting-and-optional-director.md)（选角规则为先）、[`0183`](./0183-speech-registry-voice-scope-and-snapshot-cache.md)（语音注册表、音色作用域与快照缓存） |
| 契约 / 路由 / body | [`0009`](./0009-wire-single-owner.md)（wire 单点）、[`0051`](./0051-dispatch-derived-matching.md)（路由表派生）、[`0175`](./0175-wire-split-values-routes.md)（wire 拆两段） |
| 浏览器半 / 面板 / 状态 | [`0023`](./0023-client-disposable-projection.md)（可丢弃投影）、[`0114`](./0114-feature-first-directories.md)（feature-first 目录） |
| 宿主 / 打包 / 发布 | [`0020`](./0020-host-contract-boundaries.md)（前缀 / peer / 类型镜像）、[`0021`](./0021-platform-modules-intersection.md)（平台模块交集）、[`0049`](./0049-release-artifact-channel.md)（Release tarball）、[`0109`](./0109-host-contract-types-borrowed.md)（type-only 借）、[`0184`](./0184-install-gate-in-engines-dsh.md)（安装闸 / 真机账本） |
| 文档与门 | [`0053`](./0053-typescript-strict-tiers-and-lint-ownership.md)（严格档位与 lint 归属）、[`0179`](./0179-four-docs-and-meta-test-retirement.md)（四份文档与元测试退役）、[`0180`](./0180-retire-local-supersession-markers.md)（局部取代标记退役） |

导读只指地基，篇目状态与取代关系以编号表为准。完整的编号表如下。

| 篇 | 状态 | 管什么 |
| --- | --- | --- |
| [`0001`](./0001-fail-loud-at-parse-time.md) | 生效中 | 认不出的规则语法为什么要在解析期炸，而不是宽容猜一个 |
| [`0002`](./0002-reduction-never-collapses.md) | 生效中 | 「没取到」和「取到空」为什么必须是两种值 |
| [`0003`](./0003-upstream-reading-is-the-benchmark.md) | 生效中 | 判「支持不支持」拿什么当基准（规范？库？还是规则的实际读法） |
| [`0004`](./0004-sandbox-boundary.md) | 生效中 | 沙箱边界：函数为什么不过界，以及 eval / JavaImporter 的安全重开 |
| [`0005`](./0005-sync-bridge-and-worker-parity.md) | 生效中 | `java.ajax` 为什么必须是同步的，以及为此付出什么 |
| [`0006`](./0006-self-implemented-subsets.md) | 生效中 | 为什么 JSONPath / XPath 自己写而不引库 |
| [`0007`](./0007-usage-axis-single.md) | 生效中 | 「取值」与「列表」这条用途轴为什么必须只有一个 |
| [`0008`](./0008-no-speculative-storage.md) | 生效中 | 没有需求方的存储层与作用域链，为什么本仓不预先造 |
| [`0009`](./0009-wire-single-owner.md) | 生效中 | 路由与值形状为什么只许有一个主人 |
| [`0010`](./0010-intake-dedup-by-address.md) | 生效中 | 同一个站点的源重复导入时保留谁、为什么 |
| [`0011`](./0011-registry-edit-flush-only.md) | 生效中 | 注册表为什么不暴露 `setX` / `persist`（配方抛错时的写入由 0181 收窄） |
| [`0012`](./0012-cache-epoch-and-slot.md) | 生效中 | 缓存为什么靠指纹入文件名，且没有清缓存入口是设计 |
| [`0013`](./0013-single-atomic-write-queue.md) | 生效中 | 落盘为什么只有一条排队写（同步小文件是例外），以及为什么不许「先删再写」（凭据文件的自家单写链由 0185/0186 收窄，失败账已删除） |
| [`0014`](./0014-local-books-split-by-content.md) | 生效中 | 本地书为什么按内容分流、两条路互不兜底 |
| [`0015`](./0015-one-door-for-request-and-outbound.md) | 生效中 | 请求组装与出站为什么各只有一个门口，URL 为什么要带选项 |
| [`0016`](./0016-error-two-tier-and-origin-fence.md) | 生效中 | 错误到 HTTP 为什么是两分法，fence 为什么放行无 Referer、又为什么要钉 Host 名单（含别名逃生口的代价） |
| [`0017`](./0017-degrade-with-boundary.md) | 生效中 | 哪些失败允许降级留痕，哪些必须炸（这条边界在哪）（「零命中不得静默」的适用面已由 `0031` 收窄到首屏） |
| [`0018`](./0018-server-side-jobs-and-progress.md) | 生效中 | 在途工作为什么归服务端，停止为什么不等于失败 |
| [`0019`](./0019-tool-surface-vs-wire-contracts.md) | 生效中 | 工具面与 HTTP 面为什么共用门面、两套可空口径为什么不冲突 |
| [`0020`](./0020-host-contract-boundaries.md) | 生效中 | 前缀、peer 区间、类型镜像为什么都不是口味问题（决定② 的下限收窄到支持工具可见性判据的宿主；决定② 的安装闸已由 `0184` 改到 `engines.dsh`、决定③ 的账本移入 `xrn1997.dshReleases`；决定④ 已由 `0109` 收窄） |
| [`0021`](./0021-platform-modules-intersection.md) | 生效中 | 平台模块表为什么取交集不取并集 |
| [`0022`](./0022-reader-session-and-seats.md) | 被 0084 取代 | 阅读时序为什么归会话、为什么不提供往回翻页（已被 `0084` 取代） |
| [`0023`](./0023-client-disposable-projection.md) | 被 0046 取代 | 浏览器半为什么只留可丢弃投影、反馈为什么不弹全局条（已被 `0046` 取代） |
| [`0024`](./0024-compat-denominators.md) | 被 0054 取代 | 三条兼容分母各管什么、为什么不许静默转 skip（已被 0054 取代） |
| [`0025`](./0025-legado-surfaces-not-adopted.md) | 生效中 | legado 的哪些面我们**明确不接**，以及为什么这不是欠账（对称加密拒绝决定已由 `0143` 取代） |
| [`0026`](./0026-dsh-scope-exempt-from-release-cooldown.md) | 生效中 | 宿主依赖包的发布冷却闸为什么整 scope 放行 |
| [`0027`](./0027-legado-explore-declarative-only.md) | 生效中 | legado 的发现入口接哪几种形态，脚本那档为什么不接 |
| [`0028`](./0028-city-browse-per-source.md) | 生效中 | 书城按什么轴逛：并集词表为什么换成按源 |
| [`0029`](./0029-chain-step-self-inclusion.md) | 生效中 | 链式选择步的命中集为什么要把当前元素自己算进去 |
| [`0030`](./0030-multi-candidate-no-global-stop.md) | 生效中 | 多候选翻页里「整页零新增」为什么不是一条全局闸 |
| [`0031`](./0031-content-empty-is-per-chapter.md) | 生效中 | 「空正文必炸」为什么只管首屏、不管跟进链上的续页 |
| [`0032`](./0032-search-relevance-partition.md) | 生效中 | 搜索结果为什么按相关性分三档折叠，而不是对不匹配的条目直接丢弃 |
| [`0033`](./0033-search-book-view.md) | 生效中 | 搜索结果的默认轴为什么从按源换成按书，而归并只进呈现层、不碰架位 |
| [`0034`](./0034-host-observability-legs.md) | 生效中 | 宿主日志与任务过程行走哪条腿：console + `ctx.logger` 双腿、`output` 拉源与字节游标的边界 |
| [`0035`](./0035-plugin-config-page-live-refs.md) | 生效中 | 插件页配置表单为什么走 volatile 活配置，而不是保存后整插件重载（挂载点已由 `0137` 收窄为小说面板「设置」tab） |
| [`0036`](./0036-extract-mechanics-not-forwarding-shells.md) | 生效中 | 收口为什么只抽机械（挂点、信号、装配）而不抽转发壳（route 注册壳、任务运行器泛型） |
| [`0037`](./0037-modal-contract-and-single-reader-surface.md) | 生效中 | 浮层为什么分两家人：带遮罩的模态归一个 dialog module，阅读器角落面判「至多一角」 |
| [`0038`](./0038-client-copy-host-locale.md) | 生效中 | 客户端文案为什么归宿主 locale、字典为什么是 TS 模块、locale 缺席时为什么回退中文 |
| [`0039`](./0039-cookie-jar-cross-source.md) | 生效中 | HTTP cookie jar 为什么一张表跨源共享，以及公共后缀残留 |
| [`0040`](./0040-docs-layering.md) | 被 0041 取代 | 文档为什么按读数 / 决策 / 现状分层，过程文档为什么不入库（已被 0041 取代） |
| [`0041`](./0041-docs-skeleton-and-format.md) | 被 0048 取代 | 文档规范为什么收成一套：骨架、ADR 格式与门禁清单各只有一份（已被 0048 取代） |
| [`0042`](./0042-source-eval-single-seam.md) | 生效中 | 源脚本求值为什么收进一条缝，`book` 镜像为什么按调用方给的上下文塑形 |
| [`0043`](./0043-online-reading-module.md) | 被 0047 取代 | 在线阅读为什么独立成 module，门面为什么只留本地分流与跨面动词（已被 `0047` 取代） |
| [`0044`](./0044-rule-field-table.md) | 生效中 | 规则字段为什么收成一张描述表，覆盖模式为什么按生产者数量分档 |
| [`0045`](./0045-reader-scene-controller.md) | 生效中 | 阅读器里互相咬合的交互现场为什么独立成 session 外的命令式 controller |
| [`0046`](./0046-panel-shelf-projection.md) | 生效中 | 书架读取面与落架账为什么归面板期投影，其余浏览器半为什么仍只留可丢弃投影 |
| [`0047`](./0047-book-content-module.md) | 生效中 | 书内容读面为什么独立成 module，正文文字规约为什么只有一份实现 |
| [`0048`](./0048-doc-standard-and-doc-gates.md) | 被 0098 取代 | 文档标准为什么固定为一套：核心文件清单、界面规格与三件套文档门（已被 0098 取代） |
| [`0049`](./0049-release-artifact-channel.md) | 生效中 | 源码装的第二条渠道为什么是 Release 挂预构建产物，而不是恢复 `prepare` 或把 `lib/` 入库 |
| [`0050`](./0050-regex-eval-deadline.md) | 生效中 | 用户正则为什么要在 vm 里带死线求值，死线又为什么要随工作量放宽 |
| [`0051`](./0051-dispatch-derived-matching.md) | 生效中 | dispatch 的路由匹配为什么由 wire 表派生，handler 漏接为什么在编译期就红 |
| [`0052`](./0052-export-range-gate.md) | 生效中 | 导出区间判据（缺省全本、裁剪、倒置）为什么归门面，路由为什么只留参数形态校验、写头与流式机械 |
| [`0053`](./0053-typescript-strict-tiers-and-lint-ownership.md) | 生效中 | TypeScript 严格档位为什么一次开齐、`any` 的归属为什么从 tsc 划给 ESLint |
| [`0054`](./0054-live-census-over-frozen-snapshot.md) | 被 0099 取代 | 兼容分母为什么不冻结外部快照、默认门自证与实时普查各管什么（并承接 `0024` 另两条纪律；已被 0099 取代） |
| [`0055`](./0055-client-store-self-held.md) | 生效中 | 客户端本地状态为什么自持三原语 store，而不接宿主的 store 引擎 |
| [`0056`](./0056-epub-html-named-entities.md) | 生效中 | EPUB 的 HTML 命名实体为什么在解析前归一化、表外实体为什么仍拒 |
| [`0057`](./0057-epub-nav-ul-tolerance.md) | 生效中 | EPUB 导航 toc 的 ul 列表为什么按列表读并留告警，而不是当坏目录拒整本 |
| [`0058`](./0058-local-totalchapters-projection.md) | 生效中 | 本地书的总章数为什么由门面统一投影、旧条目为什么启动时补数 |
| [`0059`](./0059-sandbox-rejection-guard-scope.md) | 生效中 | 进程级未处理 rejection 防线为什么只收沙箱 realm 的 promise、非沙箱来源为什么交回宿主 |
| [`0060`](./0060-document-level-anchor.md) | 生效中 | 声明在 body 上的锚点为什么按「该文档开头」落位，而不是报成锚点不存在 |
| [`0061`](./0061-import-failure-radius-by-subject.md) | 生效中 | 导入失败的半径为什么等于判据的主语：结构文档之外不许整本拒收 |
| [`0062`](./0062-local-file-terminal-assertions.md) | 被 0065 取代 | 本地文件为什么在入口认具名容器头、又在解码终点断言「这是不是可读文本」（已被 0065 取代） |
| [`0063`](./0063-radius-declared-by-subject.md) | 生效中 | 半径为什么由主语声明、整本拒为什么只留一组具名出口：痕按名字发、名册按处数数、落盘发事实 |
| [`0064`](./0064-duplicate-anchor-first-in-document-order.md) | 生效中 | 同一份文档里的同名锚点为什么取文档序第一个，而不是整本拒 |
| [`0065`](./0065-local-import-entry-judgements.md) | 生效中 | 本地导入入口为什么认 UMD 容器头、声明 EPUB 而内容非 ZIP 的字节为什么拒收而不是当 TXT |
| [`0066`](./0066-host-form-primitive-dependency.md) | 被 0067 取代 | 配置页为什么允许 require 宿主表单原语：唯一一处宿主 client 包值依赖、它的边界与代价（已被 0067 取代） |
| [`0067`](./0067-config-page-via-settings-remote.md) | 生效中 | 配置页为什么改走宿主设置面（传输由 `0192` 改用共享表单）、不引宿主 client 包（决定「不 import 任何宿主 client 包」已由 `0109` 收窄为「不 import 值」；「设置面缺席时配置页不出现」已由 `0137` 收窄为设置 tab 常驻并显示不可用） |
| [`0068`](./0068-tts-audio-cache-owns-its-capacity.md) | 生效中 | 段音频缓存为什么独立容量账，又为什么与页面缓存共用同一套修剪纪律 |
| [`0069`](./0069-tts-cache-key-is-the-evaluated-request.md) | 生效中 | 段音频缓存键为什么取求值后的实际请求，而不是原始速率 / 音色参数（支持 `prepareSynthesis` 的服务按配置指纹取快照键已由 `0183` 收窄） |
| [`0070`](./0070-tts-scope-beyond-minimal-form.md) | 生效中 | 听书为什么超出最小形态：四类引擎源、`speakVoice` 绑定、不做按角色分音色（「不做跟读」一条已由 `0076` 取代，共用消费位置见 `0093`；「不做按角色分音色」一条已由 `0130` 收窄） |
| [`0071`](./0071-tts-highlight-marks-never-scrolls.md) | 被 0091 取代 | 跟读高亮为什么只标记不滚动，定位为什么是一次显式动作（已被 0091 取代） |
| [`0072`](./0072-tts-resident-surface-takes-over-by-book-key.md) | 生效中 | 听书会话为什么住模块级常驻播放层，常驻面为什么按书键接管 |
| [`0073`](./0073-tts-float-frees-position-and-snaps-near-edge.md) | 被 0100 取代 | 听书浮窗为什么取两个完整形态，又为什么改成自由落位、松手近边吸附（形态与尺寸见 `0079` / `0080`；已被 0100 取代） |
| [`0074`](./0074-tts-float-leads-with-line-and-controls.md) | 被 0079 取代 | 听书浮窗为什么去掉封面、把书名降为小字，只留一条章内进度条，而把当前句与阅读控制放在主位（已被 0079 取代） |
| [`0075`](./0075-reader-tts-bar-keeps-one-chapter-progress.md) | 生效中 | 阅读器听书条为什么也只留章内一条进度：段内时间滑杆与段内 seek 为什么退场 |
| [`0076`](./0076-listen-along-highlight-adds-glyph-marker.md) | 生效中 | 跟读高亮为什么在换字色之外补一枚段首小三角：纯换色的可辨度为什么不够 |
| [`0077`](./0077-tts-engines-failure-radius.md) | 生效中 | 听书面的失败半径为什么等于判据的主语：订阅注册表坏为什么只降订阅那一格 |
| [`0078`](./0078-one-consumption-position.md) | 被 0093 取代 | 阅读与听书为什么共用一条消费位置：进度回写、起播跟随阅读、书架为什么只留一条进度（已被 0093 取代） |
| [`0079`](./0079-tts-float-leads-with-full-paragraph.md) | 生效中 | 听书浮窗展开态为什么改成整段可读：控件为什么加大、收起态为什么退成身份条 |
| [`0080`](./0080-tts-float-resizable.md) | 生效中 | 听书浮窗展开态尺寸为什么可调：拖边、对边锚定与「现场记意图、呈现才夹取」 |
| [`0081`](./0081-tts-playback-rate-owns-the-residual.md) | 生效中 | 语速为什么归「引擎做到多少算多少、播放端补差额」：回执为什么带一格补速、侧车为什么存应用量而不是补速 |
| [`0082`](./0082-tts-synthesis-takes-a-cancel-signal.md) | 生效中 | 听书合成为什么有取消位：断连、跳段、停止为什么都要让上游停下，又为什么不算失败 |
| [`0083`](./0083-tts-source-readiness-is-a-separate-readout.md) | 生效中 | 未就绪的源为什么仍不进清单，而「为什么不在」为什么单开一份健康读数（多源扩展至 `sourceHealth` 已由 `0183` 收窄） |
| [`0084`](./0084-reader-binding-owns-the-render-beat.md) | 生效中 | 阅读器的渲染后拍点与 DOM 绑定为什么归一个绑定 module，会话为什么仍是时序唯一持有者 |
| [`0085`](./0085-client-job-channel-owns-the-ceremony.md) | 生效中 | 浏览器半的任务观察通道为什么共用一份仪式，三套收手语义为什么显式成回调 |
| [`0086`](./0086-local-meta-is-a-versioned-read-codec.md) | 生效中 | 本地书落盘元数据为什么是版本化读 codec：旧形状读时归一、认不出的版本为什么具名拒绝 |
| [`0087`](./0087-playback-branches-own-their-policy.md) | 生效中 | 出声分支的策略为什么归分支实现、静音另一条的时序为什么是「出声那一刻」 |
| [`0088`](./0088-tts-readout-is-a-projection-of-finished-facts.md) | 生效中 | 听书上屏读数为什么是播放层成品事实的整块投影，判据为什么不再住在各表面 |
| [`0089`](./0089-reader-position-lines-start-below-the-topbar.md) | 生效中 | 阅读位置为什么按「看得见的顶」算，顶条遮挡为什么一份读数、夹取一份实现 |
| [`0090`](./0090-engine-list-refetch-shields-with-old.md) | 生效中 | 引擎清单重取为什么用旧清单顶住，失败又为什么不留旧清单 |
| [`0091`](./0091-tts-follow-scrolls-with-playback.md) | 被 0096 取代 | 跟读为什么随播放推进带视口走：手动滚动 / 导航为什么让位，定位为什么是重新接上的入口（已被 0096 取代） |
| [`0092`](./0092-tts-playback-stops-with-its-plugin.md) | 生效中 | 听书播放层为什么随插件卸载收口：常驻为什么只跨面板、不跨客户端热替换 / 停用 |
| [`0093`](./0093-progress-owned-by-reader-when-present.md) | 生效中 | 阅读器在场时消费位置为什么归阅读会话：播放层为什么只写听书细节，不在场时才补 progress |
| [`0094`](./0094-reader-relocation-reveals-paragraph.md) | 生效中 | 回阅读器为什么按段号精确落位：比例恢复为什么落不到段首，reveal 为什么与定位 / 跟随共用 |
| [`0095`](./0095-start-position-one-resolver-one-pipeline.md) | 生效中 | 起播位置为什么只有一条解析链与一条起播管线：两套回退与 seed 路径为什么退场 |
| [`0096`](./0096-reader-positions-align-to-viewport-top.md) | 生效中 | 阅读位置为什么统一到视口顶：居中为什么退场，跟读什么时候翻页，顶条怎么让开 |
| [`0097`](./0097-ai-search-sources-are-explicit.md) | 生效中 | AI 搜索为什么只搜用户显式标记的源：为什么与启停分开、为什么默认关闭、为什么不做数量上限或按状态猜 |
| [`0098`](./0098-doc-gates-two-piece.md) | 被 0179 取代 | 文档门为什么收成两件套：注释高度守卫为什么退役 |
| [`0099`](./0099-compat-gates-two-piece.md) | 生效中 | legado 兼容默认门为什么收成两门：能力单元配额与需求读数键表为什么退役 |
| [`0100`](./0100-tts-float-reachability-keeps-out-of-window-chrome.md) | 生效中 | 听书浮窗的可达区为什么让开宿主窗控带：夹取、吸附与弹层余量为什么以安全顶为界（取代 0073 的位置规则；决定5 的弹层翻转与余量已由 `0133` 收窄） |
| [`0101`](./0101-paged-reading-css-columns.md) | 生效中 | 翻页阅读为什么用 CSS 多栏切页、为什么窄屏单页宽屏双页、阅读会话为什么另开 paged 路径 |
| [`0102`](./0102-next-chapter-prefetch-hands-over.md) | 生效中 | 下一章预取为什么持独立取消位：进目标章时按什么判据整份交接给新章 |
| [`0103`](./0103-route-identity-gate-uses-host-admission.md) | 生效中 | `/novel-api` 的身份门为什么用宿主准入面（`ctx.connection.admit`）判 owner，而不是路由声明的 `auth`；来源判据为什么仍归同源 fence（决定4 的「按用时重查 `ctx.get('connection')`」已由 `0164` 收窄为经注入子作用域取句柄） |
| [`0104`](./0104-tts-defaults-source-chain.md) | 生效中 | 听书缺省的生效值为什么改用来源链读时求值（链序 = 优先级），而不是三个写者往可变袋推送 |
| [`0105`](./0105-reader-overlay-chrome-and-content-anchors.md) | 生效中 | 翻页听书底栏为什么出流浮动、重排为什么统一按内容段落锚点定位并开放分栏选择 |
| [`0106`](./0106-viewport-top-gap-attribution-follows-next-item.md) | 生效中 | 视口顶判据为什么改吃块区间：空档为什么归下一项，三条数据路为什么同口径 |
| [`0107`](./0107-moyu-reading-mode.md) | 生效中 | 摸鱼模式为什么收编为第三种阅读方式：视觉模式为什么与会话推进分开，浮层为什么仍归阅读场景（决定3 已由 `0110` 取代；决定5 已由 `0124` 收窄） |
| [`0108`](./0108-moyu-composer-host-sessions.md) | 被 0112 取代 | 摸鱼输入框为什么做成工作区新建会话发射台：选工作区定目标、发送即开会话并交接宿主、为什么不做只读镜像（已被 `0112` 取代） |
| [`0109`](./0109-host-contract-types-borrowed.md) | 生效中 | 宿主契约类型为什么改成 type-only 借：devDependencies 为什么与 `dsh-tools` 同号，`declare module` 为什么只剩一个理由（收窄 `0020` 决定④ 与 `0067` 标题面的「不引宿主 client 包」） |
| [`0110`](./0110-moyu-tree-jumps-chapters.md) | 生效中 | 文件坞为什么是伪装目录：点章节文件为什么即跳章，只读预览为什么退成「查看文件」通道（取代 `0107` 决定3，其余裁决仍承接 `0107`） |
| [`0111`](./0111-moyu-dock-gestures.md) | 生效中 | 文件坞的 ＋ 为什么改成打开菜单、右键 / 中键与「已打开」分区为什么补上，布景文件为什么不算书内容 |
| [`0112`](./0112-moyu-host-composer-draft.md) | 生效中 | 摸鱼输入框为什么提前绑定宿主会话草稿：附件、命令与引用为什么必须复用宿主输入管线 |
| [`0113`](./0113-moyu-single-chapter-flow.md) | 生效中 | 摸鱼台正文为什么只留当前章（不累积历史轮次），揭示为什么按书 × 章记账、重进不再重放（决定4 已由 `0129` 收窄） |
| [`0114`](./0114-feature-first-directories.md) | 生效中 | 目录为什么按特性重排：client 为什么按特性归堆、services 为什么按子域归堆、测试为什么镜像源码 |
| [`0115`](./0115-one-follow-classification.md) | 生效中 | 三种阅读模式的自然推进为什么只留一份 classification（决定3 的 `moyuFollowYieldedRef` 已由 `0128` 收窄） |
| [`0116`](./0116-mode-anchor-in-reader-session.md) | 生效中 | 模式切换的段落锚为什么在 ReaderSession 的 prefs 同步栈里采（决定1 / 决定2 / 决定4 的摸鱼例外已由 `0127` 收窄） |
| [`0117`](./0117-source-eval-pairs-fetcher-and-budget.md) | 生效中 | 书源求值面为什么只由 `SourceRequest` 配对 fetcher 与 JS 预算 |
| [`0118`](./0118-probe-reuses-hit-assembly.md) | 生效中 | 探针的条目判据为什么复用搜索面的 hit assembly |
| [`0119`](./0119-reading-probe-lives-in-reader.md) | 生效中 | 阅读位置探针与几何为什么住 reader，听书侧只消费 |
| [`0120`](./0120-epub-package-exposes-path-index.md) | 生效中 | EPUB 包层为什么交出 by-path 视图与归档名册，import 为什么不再重建 |
| [`0121`](./0121-failure-receipts-keep-full-message.md) | 生效中 | 书源失败回执为什么保留完整 message，显示层为什么自己截首行 |
| [`0122`](./0122-aggregate-search-runner.md) | 生效中 | 聚合搜索的编排为什么收进 `SearchRunner` |
| [`0123`](./0123-reading-service-assembly-bags.md) | 生效中 | `ReadingService` 总装为什么用共享调参袋与部件袋 |
| [`0124`](./0124-moyu-esc-layer-source.md) | 生效中 | 摸鱼舞台的 Esc 层源为什么派生一次，props 为什么收窄成动词（决定5 已由 `0169` 收窄） |
| [`0125`](./0125-moyu-tts-controls-in-mode-row.md) | 被 0129 取代 | 摸鱼台听书控制器为什么收进模式行：当前句与可拖段滑杆为什么退场 |
| [`0126`](./0126-visual-scale-mirrors-host.md) | 生效中 | 全站视觉标度为什么按宿主 `--dsw-*` 取档：圆角 / 阴影 / 滚动条 / 焦点环为什么不再各写一套 |
| [`0127`](./0127-one-reading-position.md) | 生效中 | 阅读位置为什么只有一个出口：三种阅读方式为什么只各写量法，消费者为什么不认模式 |
| [`0128`](./0128-follow-yield-single-home.md) | 生效中 | 跟读让位为什么只留一个状态机：三种阅读方式为什么只调 takeOver / resume，落位为什么各按载体 |
| [`0129`](./0129-moyu-dock-reader-readouts.md) | 生效中 | 摸鱼台状态坞为什么改成读者真读数：伪装统计为什么退场、听书控制器为什么收进第四格 |
| [`0130`](./0130-tts-capability-tiering-and-fragment-playback.md) | 生效中 | 朗读能力为什么按可读能力位分 T0 / T1 / T2：浏览器与 VoiceDesign 为什么隔离、单片失败为什么只退回旁白、高亮为什么仍按段落 |
| [`0131`](./0131-tts-cross-source-book-identity.md) | 生效中 | 跨源书身份为什么取归一书名 + 归一作者的哈希：弱身份为什么宁可不合并、删书为什么只清最后一处引用 |
| [`0132`](./0132-tts-rule-first-casting-and-optional-director.md) | 生效中 | 选角为什么以规则为先、约束为什么每次重放、大模型导演为什么只作默认关闭的后台复核（决定4 已由 `0138` 收窄；决定2 已由 `0140` 收窄） |
| [`0133`](./0133-tts-mini-settings-card-viewport-centered.md) | 生效中 | 迷你浮窗的设置卡为什么改为宿主视口居中：为什么不跟浮窗走、为什么不再按余量翻转 |
| [`0134`](./0134-tts-cast-admission-as-projection.md) | 生效中 | 演员表为什么把「够不够格」判在投影层、并把未确认角色单列：旧图谱零迁移与约束精确撤销为什么优先于存储淘汰 |
| [`0135`](./0135-tts-exclude-entity-constraint.md) | 生效中 | 用户清理误识别角色为什么走 `exclude-entity` 约束、而不是删图谱：append-only 与精确撤销为什么优先（导演剔除边界已由 `0138` 收窄） |
| [`0136`](./0136-director-model-explicit-selection.md) | 生效中 | 章节导演的模型为什么必须由用户显式选择、启用即必须选齐：注册顺序为什么不能替用户决定，目录读失败为什么不能折叠成空（外送载荷边界已由 `0138` 收窄） |
| [`0137`](./0137-settings-tab-in-novel-panel.md) | 生效中 | 运行参数为什么从宿主插件详情页搬进小说面板的「设置」tab：第四 tab、一份表单、设置面可选桥为什么优先于宿主槽位（收窄 `0035` 的挂载点与 `0067` 的缺席退让，`0192` 改用共享表单并取消等待计时） |
| [`0138`](./0138-director-compressed-script-and-cast-organize.md) | 生效中 | 章节导演为什么改送压缩剧本而非孤立低置信窗口，并支持新角色发现、低权重软剔除、章尾 N+1 预解析与演员表显式「AI 整理」（决定2 的「四类回执」与决定3 的导演可写约束已由 `0166` 收窄；回执解析严格性已由 `0167` 接走） |
| [`0139`](./0139-search-round-global-mirror.md) | 生效中 | 搜索轮次为什么升成全局镜像：在跑的那一格归常驻泳道、终态的那一格归书架条——退出搜索页之后才回得去、也停得掉 |
| [`0140`](./0140-tts-title-variant-alias-as-derived-rule-edge.md) | 生效中 | 同章 `X` 与 `X+称谓` 为什么按结构派生别名归并、且不写进约束账：称谓后缀为什么可派生、相似度与尾字吞并为什么不采用 |
| [`0141`](./0141-extraction-token-boundary-and-chapter-stats.md) | 生效中 | 角色抽取与说话人归因为什么改判在词元边界与章内统计上：黑名单为什么修不了吞字与截断、模型为什么被确定性挡在门外（提及性别判据已由 `0168` 接走） |
| [`0142`](./0142-flat-workbench-surface-hierarchy.md) | 生效中 | 书城、设置与书源管理为什么统一采用两层平铺工作台：结构分隔归发丝线、仅交互叶节点轻抬一层与交互高亮走宿主 business 色 |
| [`0143`](./0143-engine-oop-core-and-symmetric-encrypt.md) | 生效中 | 书源引擎为什么拆分面向对象内核分层、为什么放开对称加密侧与高命中兼容补齐（取代 `0025` 对称加密拒绝决定） |
| [`0144`](./0144-agent-tool-exposure.md) | 生效中 | agent 工具为什么分三档暴露：`on-demand` 为什么由内嵌 skill 触发、为什么不能只靠砍描述省上下文（决定2 的「逐 step 判据」已由 `0163` 收窄为按宿主代际投递）（0189 调整缺省档；`0191` 改写技能名、来源核验与加载事实源） |
| [`0145`](./0145-rule-frontend-cst-ir.md) | 生效中 | 规则前端为什么分三层（无损 CST → 镜像 IR → Plan）、新旧前端为什么按四档切流（决定 4 的「缺省」读法已由 `0147` 收窄为未设环境变量时；边界「不接前端档位的环境变量」同被 `0147` 收窄；决定 4 的四档与回退通道已由 `0159` 收窄为删旧后的 `git revert`，决定 6 的内部缓存键已由 `0159` 取代） |
| [`0146`](./0146-source-status-machine.md) | 生效中 | 源状态机为什么分五态：网络类失败进待复核、规则类才判坏，复核为什么退避两轮 |
| [`0147`](./0147-rule-frontend-env-switch.md) | 被 0159 取代 | 前端档位为什么由 `DSH_RULE_FRONTEND` 在 `compile` 首用处解析、非法值为什么炸（已被 0159 取代） |
| [`0148`](./0148-rule-exclude-range.md) | 生效中 | 方括号区间排除为什么收进 `ExcludeSpec`：区间条目为什么与取位共用同一个 range 口径、越界为什么钳边界 |
| [`0149`](./0149-allinone-usage-gate.md) | 生效中 | `:regex` AllInOne 为什么只属 list 用途（value 的前导伪类为什么交选择器读）、多阶段 `&&` 为什么裸切递归、末段为什么取 getElements 口径 |
| [`0150`](./0150-java-encode-uri-urlencoder.md) | 生效中 | `java.encodeURI` 为什么收 URLEncoder 表单编码语义：空格为什么是 `+`、保留集为什么只有 `A-Za-z0-9-_.*`、未知 charset 为什么仍点名抛 |
| [`0151`](./0151-js-inline-tail-no-lexing.md) | 生效中 | `@js:` 内联段的 `##` 为什么不做 JS 词法保护：两形的 `##` 为什么都按规则级替换尾切、块形态的词法保护为什么只覆盖块 |
| [`0152`](./0152-get-terminal-html-all.md) | 生效中 | `@html` / `@all` 取值终端为什么收外层语义：`html` 为什么在克隆上剥 `script`/`style`、两者为什么在替换之后才拼成一个 value |
| [`0153`](./0153-combining-mixed-precedence.md) | 生效中 | 混用组合符与算符交错为什么只有一份边界判据：compat 为什么一律拒、extended 的 `&&` 紧于 `\|\|` 为什么是本仓方言 |
| [`0154`](./0154-dialect-boundaries.md) | 生效中 | 方言三轴为什么分开：来源容器与选择器方言为什么都不进 `RuleIR`、`Dialect` 为什么只登记规则子语言 |
| [`0155`](./0155-replace-tail-single-pair.md) | 生效中 | `###` OnlyOne 为什么维持本仓建模、`##` 尾为什么两两配对、第 4 段 replaceFirst 为什么只登记不实现 |
| [`0156`](./0156-rule-piece-tail.md) | 生效中 | `##` 尾之后的 JS 区为什么先成片、每片各自切尾并按片序求值（片级尾） |
| [`0157`](./0157-extended-combine-opt-in.md) | 生效中 | extended 组合符前端为什么只做 opt-in：`&&` 为什么紧于 `\|\|`、`%%` 为什么进不了优先级表、compat 为什么逐字节不变 |
| [`0158`](./0158-extended-lazy-branch.md) | 生效中 | extended 求值树为什么让 `\|\|` 惰性短路、`&&` 逐支求值、延迟错误叶为什么只在被求值到时抛 |
| [`0159`](./0159-rule-frontend-legacy-retire.md) | 生效中 | 旧规则前端为什么删、删旧三条件各由什么判据承担、删旧后的回退通道为什么只剩 `git revert` |
| [`0160`](./0160-get-query-charset.md) | 生效中 | GET query 为什么按声明 charset 重编码、又为什么只动 query |
| [`0161`](./0161-json-string-body-content-type.md) | 生效中 | 字符串 JSON 体为什么与对象体共用同一条 Content-Type 判据 |
| [`0162`](./0162-url-option-js-hook.md) | 生效中 | UrlOption `js` 钩子为什么只住源请求缝、完成值为什么只认字符串标量 |
| [`0163`](./0163-tool-delivery-by-host-generation.md) | 生效中 | 工具面为什么按宿主代际分叉投递：旧宿主逐 step 判据、新宿主逐 agent 可见集，注册表构造口为什么必须动态 import（0189 按授权过滤注册） |
| [`0164`](./0164-connection-admission-by-inject.md) | 生效中 | 准入面句柄为什么经注入子作用域取：裸读在新宿主上调解 `admit` 会抛，裸读为什么仍留作旧宿主后备 |
| [`0165`](./0165-popup-rows-and-selection-owned-locally.md) | 生效中 | 摸鱼输入卡的宿主命令弹窗为什么自己管显示行与选中落点：宿主 search 为什么恒留空、baseIndex 为什么是唯一下标 |
| [`0166`](./0166-director-gender-correction.md) | 生效中 | 章节导演为什么可写性别修正：回执为什么扩为五类、用户性别锁为什么按实体键优先、取消为什么必须在写盘前生效 |
| [`0167`](./0167-director-json-single-top-level-object.md) | 生效中 | 章节导演回执为什么只收恰好一个顶层 JSON 对象：歧义为什么不猜、为什么拒绝从思考草稿里捞半成品 |
| [`0168`](./0168-mention-gender-surface-appositive-pronoun.md) | 生效中 | 提及的性别线索为什么改判在表层称谓、同位语与紧邻代词上：宾语位与跨引号代词为什么不投票、未知为什么只表示缺证 |
| [`0169`](./0169-moyu-stage-split.md) | 生效中 | 摸鱼舞台为什么拆成「状态壳 + 视图叶」：状态 / effect / Esc 装配为什么留舞台，非状态件为什么住特性根 |
| [`0170`](./0170-egress-gateway-and-header-scope.md) | 生效中 | 书源出站为什么按调用方分策略：source 逐跳判目的地并钉 IP、trusted 只给用户配置的端点 |
| [`0171`](./0171-source-capability-table.md) | 生效中 | 书源能力表为什么是最小必要默认 + 独立授权写口，WebView 授予为什么走 CDP 请求阶段与 WS 路由 |
| [`0172`](./0172-cookie-transport-vs-script-face.md) | 生效中 | Cookie 为什么分传输面与脚本面：HttpOnly 只给传输、脚本按同站收窄 |
| [`0173`](./0173-tool-output-fence-and-write-confirmation.md) | 生效中 | 工具返回为什么加文本围栏与写动作确认门，`/novel-api` 的写授权为什么本轮不动（0189 取代写动作确认部分） |
| [`0174`](./0174-source-operation-worker-reuse.md) | 生效中 | 书源 JS 为什么按「源操作」复用一枚 worker，而不是每次 eval 起一次性 worker |
| [`0175`](./0175-wire-split-values-routes.md) | 生效中 | wire 契约为什么拆成值形状与路由 / body 两段，纯度门为什么收窄为「wire 家族零外部运行时依赖」 |
| [`0176`](./0176-moyu-stage-shell-and-hooks.md) | 生效中 | 摸鱼舞台为什么继续拆成「壳 + 行为 hook 组」，文件规模白名单为什么能清零 |
| [`0177`](./0177-fetcher-single-path.md) | 生效中 | 抓取的双路径为什么收敛为单一 `fetchPageWithPolicy` |
| [`0178`](./0178-large-txt-import-worker.md) | 生效中 | 大 TXT 导入为什么把解码、切章与元数据写进 worker |
| [`0179`](./0179-four-docs-and-meta-test-retirement.md) | 生效中 | 文档为什么收敛为四份、文档元测试为什么退役（取代 0098） |
| [`0180`](./0180-retire-local-supersession-markers.md) | 生效中 | 局部取代标记为什么退役、收窄记录为什么只住索引「管什么」列 |
| [`0181`](./0181-registry-recipe-rollback.md) | 生效中 | 书源编辑配方抛错为什么回滚并跳过写入（写失败回滚边界由 0187 改写：凭据提交） |
| [`0182`](./0182-doc-links-relative-and-gated.md) | 生效中 | 文档互引为什么写相对路径、链接门为什么只判存在性、大小写与自指绝对地址 |
| [`0183`](./0183-speech-registry-voice-scope-and-snapshot-cache.md) | 生效中 | 语音源为什么收进 `SpeechRegistry`、音色与预置为什么按作用域与声明归属隔离、服务快照缓存身份为什么按配置指纹与实例分账 |
| [`0184`](./0184-install-gate-in-engines-dsh.md) | 生效中 | 安装闸为什么改由 `engines.dsh` 说、peer 为什么保留为同窗回退、真机账本为什么移入私有命名空间 |
| [`0185`](./0185-credentials-split-and-stay-local.md) | 生效中 | 登录态为什么拆出业务清单落 `secrets.json`、为什么不接宿主 `credentials` 与 `storageDomain`（决定 3/4 由 0186 收窄） |
| [`0186`](./0186-credential-single-owner.md) | 生效中 | 登录态为什么只有一个持久之家、写入确认与迁移/删除排序（收窄 0185 决定 3/4） |
| [`0187`](./0187-edit-exclusive-credential-rollback.md) | 生效中 | 注册表编辑为什么串行、凭据写失败为什么可回滚（改写 0181 的写失败边界） |
| [`0188`](./0188-moyu-listen-follow-paragraph.md) | 生效中 | 摸鱼台听书为什么也跟段：段级推进为什么居中带视口、可见带为什么扣掉吸底输入座、已看见的段为什么不重排、读者滚走为什么即让位（承接 0115 的摸鱼 actuation 与 0128 的让位状态机） |
| [`0189`](./0189-live-agent-permissions.md) | 生效中 | 小说工具默认关闭，按动作读取权限并在执行时核验一次性审批（执行机制由 `0190` 改走宿主 pre-execute / guard） |
| [`0190`](./0190-agent-policy-via-host-hooks.md) | 生效中 | 小说工具授权为什么改由宿主 `tools/pre-execute` 与 `ctx.tools.guard` 承担，审批前校验、结构化拒绝与审批后复核如何分工 |
| [`0191`](./0191-skill-load-from-session-log.md) | 生效中 | 技能加载状态为什么以会话日志为唯一事实源并从日志水合，技能名与正文标记为什么用于核验来源 |
| [`0192`](./0192-shared-settings-form.md) | 生效中 | 小说设置与听书为什么共用宿主表单，过期草稿如何避免误写权限 |
