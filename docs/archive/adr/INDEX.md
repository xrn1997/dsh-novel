# 历史裁决索引（归档）

本目录保存 2026-12 重构时归档的 163 篇 ADR：它们记录当时的取舍，不再参与任何测试门禁，也不代表现行架构。
现行裁决只留 `docs/adr/` 的 15 篇；需要回查旧决定时按编号在本表定位。

| 篇 | 标题 |
| --- | --- |
| [`0001`](./0001-fail-loud-at-parse-time.md) | 认不出的规则语法在解析期抛错，不用空结果冒充失败 |
| [`0002`](./0002-reduction-never-collapses.md) | Miss 与空 List 是两种值，任何一处都不许折叠 |
| [`0003`](./0003-upstream-reading-is-the-benchmark.md) | 兼容判据是书源规则怎么读，不是标准语义或库语义；偏离逐条登记 |
| [`0004`](./0004-sandbox-boundary.md) | 沙箱边界：只有 JSON 可序列化的包装函数过界，eval 在 vm 内可用 |
| [`0005`](./0005-sync-bridge-and-worker-parity.md) | `java.ajax` 只有一种语义：同步返回 body；主线程撞不了就用 worker 透明重跑 |
| [`0006`](./0006-self-implemented-subsets.md) | JSONPath 与 XPath 自实现子集，不引库；子集边界是裁决不是疏忽 |
| [`0007`](./0007-usage-axis-single.md) | 一条 `usage`（取值用途）轴贯穿全部分派，不许长出第二份判据 |
| [`0008`](./0008-no-speculative-storage.md) | 没有需求方就不预造存储层与作用域链 |
| [`0010`](./0010-intake-dedup-by-address.md) | 入库语义只有一份；同址去重「以可用者为准」并复用旧 id |
| [`0011`](./0011-registry-edit-flush-only.md) | 注册表的变更口只有 `edit` / `flush`：变更与落盘收成一个配方 |
| [`0012`](./0012-cache-epoch-and-slot.md) | 缓存有效性靠「代际 + 槽位」入文件名，不做删除式失效；章名进槽位、URL 不进 |
| [`0014`](./0014-local-books-split-by-content.md) | 本地书按内容分流、两条路径互不兜底；发布与入架之间不建事务 |
| [`0015`](./0015-one-door-for-request-and-outbound.md) | 请求组装与出站各只有一个门口；URL 即身份，`,{option}` 全程保留 |
| [`0017`](./0017-degrade-with-boundary.md) | 留痕但不放大故障——以及这条口径的边界（它没有被放宽成「什么都吞」） |
| [`0019`](./0019-tool-surface-vs-wire-contracts.md) | 工具面与 HTTP 面共用同一批门面动词；两套可空口径刻意分家 |
| [`0022`](./0022-reader-session-and-seats.md) | 阅读会话是时序的唯一持有者；单章窗口 + 只往前接，明确不做往回翻页 |
| [`0024`](./0024-compat-denominators.md) | 兼容判据的三个分母：书源规则怎么读、仓内冻结快照、离线 fixture |
| [`0025`](./0025-legado-surfaces-not-adopted.md) | legado 的这些面整块不接（显式说不，逐条给理由的行在矩阵里） |
| [`0026`](./0026-dsh-scope-exempt-from-release-cooldown.md) | 宿主依赖包的发布冷却闸整 scope 放行 |
| [`0027`](./0027-legado-explore-declarative-only.md) | legado 的发现入口只接声明式两档，脚本档后置 |
| [`0028`](./0028-city-browse-per-source.md) | 书城浏览轴从并集词表改成「先点名一个源、逛它自己的分类」 |
| [`0029`](./0029-chain-step-self-inclusion.md) | 链式选择步的命中集含当前元素自身 |
| [`0030`](./0030-multi-candidate-no-global-stop.md) | 多候选翻页里「整页零新增」不是一条全局闸：队列点完才叫到底 |
| [`0031`](./0031-content-empty-is-per-chapter.md) | 「空正文必炸」管的是首屏，不是跟进链上的每一页 |
| [`0032`](./0032-search-relevance-partition.md) | 搜索相关性取忽略大小写的 contains：分三档、只折叠不丢弃 |
| [`0033`](./0033-search-book-view.md) | 搜索结果的默认轴从按源换成按书：归并只进呈现层，不碰身份 |
| [`0034`](./0034-host-observability-legs.md) | 宿主可观测面的两条腿：日志 console + ctx.logger，任务过程行走 output 拉源 |
| [`0035`](./0035-plugin-config-page-live-refs.md) | 插件页配置表单走 volatile 活配置，不重载插件 |
| [`0036`](./0036-extract-mechanics-not-forwarding-shells.md) | 收口只抽机械，不抽转发壳 |
| [`0037`](./0037-modal-contract-and-single-reader-surface.md) | 浮层分两家人：带遮罩的模态归一个 dialog module，阅读器的角落面判「至多一角」 |
| [`0038`](./0038-client-copy-host-locale.md) | 客户端文案归宿主 locale：TS 字典、单点、可选回退 |
| [`0039`](./0039-cookie-jar-cross-source.md) | HTTP cookie jar 以域为边界，不以源为边界 |
| [`0040`](./0040-docs-layering.md) | 文档分层：读数、决策、现状分开住，过程文档出库 |
| [`0041`](./0041-docs-skeleton-and-format.md) | 文档规范收成一套：骨架、ADR 格式与门禁清单各只有一份 |
| [`0042`](./0042-source-eval-single-seam.md) | 源脚本求值收进一条缝；book 镜像由一个 builder 供出 |
| [`0043`](./0043-online-reading-module.md) | 在线阅读是独立 module；门面只留本地分流与跨面动词 |
| [`0044`](./0044-rule-field-table.md) | 规则字段集收成一张描述表；覆盖策略按生产者数量分档 |
| [`0045`](./0045-reader-scene-controller.md) | 阅读场景是 session 外的命令式 controller |
| [`0046`](./0046-panel-shelf-projection.md) | 书架读取面与落架账归面板期投影；其余浏览器半仍只留可丢弃投影 |
| [`0047`](./0047-book-content-module.md) | 书内容读面独立成 module；门面只留跨面动词 |
| [`0048`](./0048-doc-standard-and-doc-gates.md) | 文档标准固定为一套：核心文件清单、界面规格与三件套文档门 |
| [`0049`](./0049-release-artifact-channel.md) | 源码装的第二条渠道：GitHub Release 挂预构建 tarball |
| [`0050`](./0050-regex-eval-deadline.md) | 用户正则的求值走 vm 死线：宁可废掉一条规则，不许钉住主线程 |
| [`0051`](./0051-dispatch-derived-matching.md) | dispatch 由路由表派生匹配，handler 漏接即编译错 |
| [`0052`](./0052-export-range-gate.md) | 导出区间判据归门面，路由只翻结局与搬流 |
| [`0054`](./0054-live-census-over-frozen-snapshot.md) | 兼容分母不再冻结外部快照：默认门自证，格式覆盖走实时普查 |
| [`0055`](./0055-client-store-self-held.md) | 客户端本地状态自持三原语 store，不接宿主的 store 引擎 |
| [`0056`](./0056-epub-html-named-entities.md) | EPUB 的 HTML 命名实体在解析前归一化，表外实体仍拒 |
| [`0057`](./0057-epub-nav-ul-tolerance.md) | EPUB 导航 toc 的 ul 列表按列表读并留变体告警，不当坏目录拒整本 |
| [`0058`](./0058-local-totalchapters-projection.md) | 本地书的总章数由门面从章序列统一投影，旧条目启动时补数 |
| [`0059`](./0059-sandbox-rejection-guard-scope.md) | 进程级未处理 rejection 防线只收沙箱 realm 的 promise，非沙箱来源交回宿主 |
| [`0060`](./0060-document-level-anchor.md) | 声明在 body 上的锚点按「该文档开头」落位，不报成锚点不存在 |
| [`0062`](./0062-local-file-terminal-assertions.md) | 本地文件的两道终点判据：具名容器头在入口拒，解码终点断言「这是不是可读文本」 |
| [`0064`](./0064-duplicate-anchor-first-in-document-order.md) | 同一份文档里的同名锚点取文档序第一个，并留一条 notice |
| [`0065`](./0065-local-import-entry-judgements.md) | 本地导入入口的判据：具名容器头收 UMD，声明 EPUB 而内容非 ZIP 的字节拒收并指路改回 .txt |
| [`0066`](./0066-host-form-primitive-dependency.md) | 配置页跟宿主表单原语走：唯一一处宿主 client 包值依赖，失败半径钉在导出守卫上 |
| [`0067`](./0067-config-page-via-settings-remote.md) | 配置页走宿主设置面（`remote.settings`），不引宿主 client 包 |
| [`0068`](./0068-tts-audio-cache-owns-its-capacity.md) | 听书音频缓存独立容量账，与页面缓存共用修剪纪律 |
| [`0069`](./0069-tts-cache-key-is-the-evaluated-request.md) | 段音频缓存键取实际请求，不取原始参数 |
| [`0070`](./0070-tts-scope-beyond-minimal-form.md) | 听书采用的范围超出「最小形态」 |
| [`0071`](./0071-tts-highlight-marks-never-scrolls.md) | 跟读高亮只标记不滚动，定位是一次显式动作 |
| [`0072`](./0072-tts-resident-surface-takes-over-by-book-key.md) | 听书会话住模块级常驻播放层，常驻面按书键接管 |
| [`0073`](./0073-tts-float-frees-position-and-snaps-near-edge.md) | 听书浮窗自由落位，松手时近边吸附 |
| [`0074`](./0074-tts-float-leads-with-line-and-controls.md) | 听书浮窗以当前句与阅读控制为主，身份退为一行小字 |
| [`0075`](./0075-reader-tts-bar-keeps-one-chapter-progress.md) | 阅读器听书条也只留章内一条进度，段内时间滑杆退场 |
| [`0076`](./0076-listen-along-highlight-adds-glyph-marker.md) | 跟读高亮在换字色之外补一枚段首小三角：纯换色的可辨度不够 |
| [`0077`](./0077-tts-engines-failure-radius.md) | 听书面的失败半径等于判据的主语：订阅注册表坏只降订阅那一格 |
| [`0078`](./0078-one-consumption-position.md) | 阅读与听书共用一条消费位置 |
| [`0079`](./0079-tts-float-leads-with-full-paragraph.md) | 听书浮窗展开态整段可读，控件加大，收起态退成身份条 |
| [`0080`](./0080-tts-float-resizable.md) | 听书浮窗展开态尺寸可调：拖边 + 三档，现场记意图 |
| [`0081`](./0081-tts-playback-rate-owns-the-residual.md) | 语速归谁：引擎做到多少算多少，播放端只补差额 |
| [`0082`](./0082-tts-synthesis-takes-a-cancel-signal.md) | 听书合成有取消位：调用方不要的那一发，上游也要停 |
| [`0083`](./0083-tts-source-readiness-is-a-separate-readout.md) | 未就绪的源不进清单，但「为什么不在」要能查 |
| [`0084`](./0084-reader-binding-owns-the-render-beat.md) | 阅读器的渲染后拍点与 DOM 绑定归一个绑定 module，会话仍是时序唯一持有者 |
| [`0085`](./0085-client-job-channel-owns-the-ceremony.md) | 浏览器半的任务观察通道共用一份仪式，三套收手语义显式成回调 |
| [`0086`](./0086-local-meta-is-a-versioned-read-codec.md) | 本地书落盘元数据是版本化读 codec：旧形状读时归一、认不出的版本具名拒绝 |
| [`0087`](./0087-playback-branches-own-their-policy.md) | 出声分支的策略归分支实现，静音另一条的时序是「新分支出声那一刻」 |
| [`0088`](./0088-tts-readout-is-a-projection-of-finished-facts.md) | 听书上屏读数是播放层成品事实的整块投影，判据不再住在各表面 |
| [`0089`](./0089-reader-position-lines-start-below-the-topbar.md) | 阅读位置按「看得见的顶」算：顶条遮挡一份读数、夹取一份实现，存取落位探针同口径 |
| [`0090`](./0090-engine-list-refetch-shields-with-old.md) | 引擎清单重取用旧清单顶住、失败才清空：音色行的「闪」是清场换来的形态抖动 |
| [`0091`](./0091-tts-follow-scrolls-with-playback.md) | 跟读随播放推进带视口走，用户手动滚动即让位 |
| [`0092`](./0092-tts-playback-stops-with-its-plugin.md) | 听书播放层随插件卸载收口：常驻跨面板，不跨插件 |
| [`0093`](./0093-progress-owned-by-reader-when-present.md) | 阅读器在场时消费位置归阅读器，播放层只写听书细节 |
| [`0094`](./0094-reader-relocation-reveals-paragraph.md) | 回阅读器按段号精确落位，不按章内比例恢复 |
| [`0095`](./0095-start-position-one-resolver-one-pipeline.md) | 起播位置由一条解析链与一条起播管线决定 |
| [`0096`](./0096-reader-positions-align-to-viewport-top.md) | 阅读位置统一到视口顶：落位与翻页都顶对齐 |
| [`0097`](./0097-ai-search-sources-are-explicit.md) | AI 搜索源独立于启停：工具面只搜用户显式标记的源 |
| [`0098`](./0098-doc-gates-two-piece.md) | 文档标准固定为一套：核心文件清单、界面规格与两件套文档门 |
| [`0099`](./0099-compat-gates-two-piece.md) | 兼容分母不冻结外部快照：默认门只留两门，格式覆盖走实时普查 |
| [`0100`](./0100-tts-float-reachability-keeps-out-of-window-chrome.md) | 听书浮窗的可达区让开宿主窗控带，夹取与吸附以可达区为界 |
| [`0101`](./0101-paged-reading-css-columns.md) | 翻页阅读用 CSS 多栏切页，窄屏单页宽屏双页，不复制正文 DOM |
| [`0102`](./0102-next-chapter-prefetch-hands-over.md) | 下一章预取持独立取消位，进目标章时整份交接给新章 |
| [`0103`](./0103-route-identity-gate-uses-host-admission.md) | `/novel-api` 的身份门用宿主准入面判 owner，来源判据仍归同源 fence |
| [`0104`](./0104-tts-defaults-source-chain.md) | 听书缺省的生效值用来源链读时求值，三个写者不再推可变袋 |
| [`0105`](./0105-reader-overlay-chrome-and-content-anchors.md) | 翻页听书底栏出流浮动，阅读重排一律走内容段落锚点并统一双模式排版 |
| [`0106`](./0106-viewport-top-gap-attribution-follows-next-item.md) | 视口顶判据为什么改吃块区间：空档归下一项，三条数据路同口径 |
| [`0107`](./0107-moyu-reading-mode.md) | 摸鱼模式收编为第三种阅读方式，复用按章推进会话而不新增进度通道 |
| [`0108`](./0108-moyu-composer-host-sessions.md) | 摸鱼输入框做工作区新建会话发射台：选工作区定目标，发送即开会话并投递，后续全归宿主 |
| [`0110`](./0110-moyu-tree-jumps-chapters.md) | 文件坞是伪装目录：点章节文件即跳章，只读预览退成「查看文件」通道 |
| [`0111`](./0111-moyu-dock-gestures.md) | 文件坞的 ＋ 与手势向真编辑器靠拢：快速打开、右键菜单与已打开分区 |
| [`0112`](./0112-moyu-host-composer-draft.md) | 摸鱼输入框提前绑定宿主会话草稿，用宿主输入管线消除附件与命令残缺 |
| [`0113`](./0113-moyu-single-chapter-flow.md) | 摸鱼台正文只留当前章，揭示按书 × 章记账 |
| [`0115`](./0115-one-follow-classification.md) | 三种阅读模式的自然推进只留一份 classification |
| [`0116`](./0116-mode-anchor-in-reader-session.md) | 模式切换的段落锚在 ReaderSession 的 prefs 同步栈里采 |
| [`0117`](./0117-source-eval-pairs-fetcher-and-budget.md) | 书源求值面只由 SourceRequest 配对 fetcher 与 JS 预算 |
| [`0118`](./0118-probe-reuses-hit-assembly.md) | 探针的条目判据复用搜索面的 hit assembly |
| [`0119`](./0119-reading-probe-lives-in-reader.md) | 阅读位置探针与几何住 reader，听书侧只消费 |
| [`0120`](./0120-epub-package-exposes-path-index.md) | EPUB 包层交出 by-path 视图与归档名册，import 不再重建 |
| [`0121`](./0121-failure-receipts-keep-full-message.md) | 书源失败回执保留完整 message，显示层自己截首行 |
| [`0122`](./0122-aggregate-search-runner.md) | 聚合搜索的编排收进 SearchRunner |
| [`0123`](./0123-reading-service-assembly-bags.md) | ReadingService 总装用共享调参袋与部件袋 |
| [`0124`](./0124-moyu-esc-layer-source.md) | 摸鱼舞台的 Esc 层源派生与窄 props |
| [`0125`](./0125-moyu-tts-controls-in-mode-row.md) | 摸鱼台听书控制器收进模式行：当前句与可拖段滑杆为什么退场 |
| [`0126`](./0126-visual-scale-mirrors-host.md) | 全站视觉标度对齐宿主：圆角、阴影、滚动条与焦点环都按宿主 token 取档 |
| [`0127`](./0127-one-reading-position.md) | 阅读位置只有一个出口：三种阅读方式各写量法，消费者不认模式 |
| [`0128`](./0128-follow-yield-single-home.md) | 跟读让位只留一个状态机：三种阅读方式只调 takeOver / resume，落位各按载体 |
| [`0129`](./0129-moyu-dock-reader-readouts.md) | 摸鱼台状态坞为什么改成真读数：伪装统计为什么退场、听书控制器为什么收进第四格 |
| [`0130`](./0130-tts-capability-tiering-and-fragment-playback.md) | 朗读能力按可读能力位分 T0 / T1 / T2，高亮仍按段落 |
| [`0131`](./0131-tts-cross-source-book-identity.md) | 跨源书身份取归一书名 + 归一作者，弱身份宁可不合并 |
| [`0132`](./0132-tts-rule-first-casting-and-optional-director.md) | 选角以规则为先、约束可重放，大模型导演只作可选后台复核 |
| [`0133`](./0133-tts-mini-settings-card-viewport-centered.md) | 迷你浮窗的设置卡改为宿主视口居中，不再跟随浮窗翻转 |
| [`0134`](./0134-tts-cast-admission-as-projection.md) | 演员表为什么把「够不够格」判在投影层、并把未确认角色单列 |
| [`0135`](./0135-tts-exclude-entity-constraint.md) | 用户清理误识别角色为什么走 exclude 约束、而不是删图谱 |
| [`0136`](./0136-director-model-explicit-selection.md) | 章节导演的模型为什么必须由用户显式选择，且启用即必须选齐 |
| [`0137`](./0137-settings-tab-in-novel-panel.md) | 运行参数为什么从宿主插件详情页搬进小说面板的「设置」tab |
| [`0138`](./0138-director-compressed-script-and-cast-organize.md) | 章节导演为什么送压缩剧本而非孤立片段，并允许软剔除与显式「AI 整理」 |
| [`0139`](./0139-search-round-global-mirror.md) | 搜索轮次升成全局镜像：在跑的那一格归常驻泳道，终态的那一格归书架条 |
| [`0140`](./0140-tts-title-variant-alias-as-derived-rule-edge.md) | 同章 `X` 与 `X+称谓` 为什么按结构派生别名归并、且不写进约束账 |
| [`0141`](./0141-extraction-token-boundary-and-chapter-stats.md) | 角色抽取与说话人归因为什么改判在词元边界与章内统计上 |
| [`0142`](./0142-flat-workbench-surface-hierarchy.md) | 书城、设置与书源管理为什么统一采用两层平铺工作台，而不是嵌套层板卡片 |
| [`0143`](./0143-engine-oop-core-and-symmetric-encrypt.md) | 书源引擎面向对象内核分层、对称加密与高命中兼容补齐 |
| [`0146`](./0146-source-status-machine.md) | 源状态机为什么分五态：网络类失败进待复核，规则类才判坏 |
| [`0147`](./0147-rule-frontend-env-switch.md) | 前端档位为什么由 `DSH_RULE_FRONTEND` 在首用处解析，非法值为什么炸 |
| [`0148`](./0148-rule-exclude-range.md) | 方括号区间排除收进 `ExcludeSpec`：区间条目与取位共用同一个 range 口径，越界钳边界 |
| [`0149`](./0149-allinone-usage-gate.md) | AllInOne 只属 list 用途：value 的前导伪类交给选择器读，多阶段 `&&` 裸切递归 |
| [`0150`](./0150-java-encode-uri-urlencoder.md) | `java.encodeURI` 为什么收 URLEncoder 表单编码语义 |
| [`0151`](./0151-js-inline-tail-no-lexing.md) | `@js:` 内联段的 `##` 为什么不做 JS 词法保护 |
| [`0152`](./0152-get-terminal-html-all.md) | `@html` / `@all` 取值终端：`html` 为什么在克隆上剥 `script`/`style`、两者为什么在替换之后才拼成一个 value |
| [`0153`](./0153-combining-mixed-precedence.md) | 混用组合符与算符交错：compat 一律解析期拒，extended 只收 `\|\|`/`&&` 且 `&&` 紧于 `\|\|` |
| [`0154`](./0154-dialect-boundaries.md) | 方言边界三轴分开：来源容器与选择器方言都不进 `RuleIR`，`Dialect` 只登记规则子语言 |
| [`0155`](./0155-replace-tail-single-pair.md) | `###` OnlyOne 维持本仓建模、`##` 尾仍两两配对；第 4 段 replaceFirst 只登记不实现 |
| [`0156`](./0156-rule-piece-tail.md) | `##` 尾之后的 JS 区先成片：每片各自切尾并按片序求值 |
| [`0157`](./0157-extended-combine-opt-in.md) | extended 组合符前端只做 opt-in：`&&` 紧于 `\|\|`、`%%` 不进优先级、compat 逐字节不变 |
| [`0158`](./0158-extended-lazy-branch.md) | extended 求值树为什么让 `\|\|` 惰性短路、`&&` 逐支求值、延迟错误叶只在被求值到时抛 |
| [`0159`](./0159-rule-frontend-legacy-retire.md) | 删旧规则前端：唯一编译入口、四档切流退役，回退只走 `git revert` |
| [`0160`](./0160-get-query-charset.md) | GET query 为什么按声明 charset 重编码、又为什么只动 query |
| [`0161`](./0161-json-string-body-content-type.md) | 字符串 JSON 体为什么与对象体共用同一条 Content-Type 判据 |
| [`0162`](./0162-url-option-js-hook.md) | UrlOption `js` 钩子为什么只住源请求缝、完成值为什么只认字符串标量 |
| [`0163`](./0163-tool-delivery-by-host-generation.md) | 工具面按宿主代际分叉投递：旧宿主逐 step 判据，新宿主逐 agent 可见集 |
| [`0164`](./0164-connection-admission-by-inject.md) | 准入面句柄为什么经注入子作用域取：裸读在新宿主上调解 `admit` 会抛 |
| [`0165`](./0165-popup-rows-and-selection-owned-locally.md) | 摸鱼输入卡的宿主命令弹窗：显示行与选中落点归本仓，宿主只留选项与动作 |
| [`0166`](./0166-director-gender-correction.md) | 章节导演为什么可写性别修正：回执扩为五类、用户性别锁按实体键优先，取消先于写盘 |
| [`0167`](./0167-director-json-single-top-level-object.md) | 章节导演回执为什么只收恰好一个顶层 JSON 对象 |
| [`0168`](./0168-mention-gender-surface-appositive-pronoun.md) | 提及的性别线索为什么改判在表层称谓、同位语与紧邻代词上 |
| [`0169`](./0169-moyu-stage-split.md) | 摸鱼舞台按「状态壳 + 视图叶」拆开：状态、effect 与 Esc 装配留舞台，正文 / 文件坞 / 菜单只吃 props |
| [`0171`](./0171-source-capability-table.md) | 书源能力表：最小必要默认 + 独立授权写口，WebView 授予走 CDP 请求阶段与 WS 路由 |
| [`0172`](./0172-cookie-transport-vs-script-face.md) | Cookie 传输面与脚本面分口：HttpOnly 只给传输，脚本按同站收窄 |
| [`0173`](./0173-tool-output-fence-and-write-confirmation.md) | 工具返回文本围栏 + 写动作确认门；`/novel-api` 写授权本轮不动 |
| [`0174`](./0174-source-operation-worker-reuse.md) | 书源 JS 按「源操作」复用一枚 worker，不再按 eval 起一次性 worker |
| [`0175`](./0175-wire-split-values-routes.md) | wire 契约拆成值形状与路由/body 两段，纯度门收窄为「wire 家族零外部运行时依赖」 |
| [`0176`](./0176-moyu-stage-shell-and-hooks.md) | 摸鱼舞台拆成「壳 + 行为 hook 组」，文件规模白名单清零 |
| [`0177`](./0177-fetcher-single-path.md) | 抓取双路径收敛为单一 `fetchPageWithPolicy` |
| [`0178`](./0178-large-txt-import-worker.md) | 大 TXT 导入的解码/切章/元数据写进 worker |
