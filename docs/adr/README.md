# 决策索引

现行重要决定及其理由都保留在本目录。按改动面查导读，再按需查编号表。

历史正文和发布日志里的旧号仍指向当时的决定。需要回顾已移除的方案时，用 `git log -1 -p -- "docs/adr/NNNN-*.md"` 在完整历史中查阅已删除的原文。

正文和锚点保留决策当时的记录，现行路径以 `ARCHITECTURE.md` 和代码为准。局部变化见编号表「管什么」列。写作与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。

## 改什么，先读哪几篇

| 要动的地方 | 先读 |
| --- | --- |
| 规则文法 / 取值链 / 求值 | [`0001`](./0001-fail-loud-at-parse-time.md)（解析期炸）、[`0002`](./0002-reduction-never-collapses.md)（Miss 与空 List）、[`0145`](./0145-rule-frontend-cst-ir.md)（三层前端）、[`0159`](./0159-rule-frontend-legacy-retire.md)（删旧前端）、[`0152`](./0152-get-terminal-html-all.md)（HTML 取值与替换） |
| 抓取 / 出站 / 书源能力 | [`0015`](./0015-one-door-for-request-and-outbound.md)（请求与出站各一个门口）、[`0170`](./0170-egress-gateway-and-header-scope.md)（出站按调用方分策略）、[`0171`](./0171-source-capability-table.md)（能力表）、[`0172`](./0172-cookie-transport-vs-script-face.md)（Cookie 分口）、[`0162`](./0162-url-option-js-hook.md)（请求前脚本边界）、[`0117`](./0117-source-eval-pairs-fetcher-and-budget.md)（源级抓取与脚本预算） |
| 书源导入 / 规则字段 / 存量收敛 | [`0010`](./0010-intake-dedup-by-address.md)（同址去重）、[`0011`](./0011-registry-edit-flush-only.md)（注册表只 edit/flush）、[`0044`](./0044-rule-field-table.md)（规则字段表） |
| 注册表编辑与回滚 | [`0181`](./0181-registry-recipe-rollback.md)（配方抛错时撤销本次修改，跳过写入）、[`0187`](./0187-edit-exclusive-credential-rollback.md)（编辑串行，凭据提交失败时回滚，普通元数据写失败由队列报告） |
| 搜索 / 书架 / 阅读 | [`0018`](./0018-server-side-jobs-and-progress.md)（在途工作归服务端）、[`0033`](./0033-search-book-view.md)（按书归并）、[`0122`](./0122-aggregate-search-runner.md)（SearchRunner）、[`0127`](./0127-one-reading-position.md)（阅读位置单出口）、[`0101`](./0101-paged-reading-css-columns.md)（翻页排版与会话）、[`0139`](./0139-search-round-global-mirror.md)（跨页回看搜索） |
| 听书 / 选角 / 导出 | [`0104`](./0104-tts-defaults-source-chain.md)（起播参数来源链）、[`0132`](./0132-tts-rule-first-casting-and-optional-director.md)（选角规则为先）、[`0183`](./0183-speech-registry-voice-scope-and-snapshot-cache.md)（语音注册表、音色作用域与快照缓存）、[`0141`](./0141-extraction-token-boundary-and-chapter-stats.md)（角色抽取与归因）、[`0168`](./0168-mention-gender-surface-appositive-pronoun.md)（性别线索）、[`0052`](./0052-export-range-gate.md)（导出区间） |
| 助手工具 / 技能 / 授权 | [`0144`](./0144-agent-tool-exposure.md)（暴露档位）、[`0163`](./0163-tool-delivery-by-host-generation.md)（代际投递）、[`0191`](./0191-skill-load-from-session-log.md)（技能加载）、[`0189`](./0189-live-agent-permissions.md)（动作权限）、[`0190`](./0190-agent-policy-via-host-hooks.md)（审批与复核） |
| 契约 / 路由 / body | [`0009`](./0009-wire-single-owner.md)（wire 单点）、[`0051`](./0051-dispatch-derived-matching.md)（路由表派生）、[`0175`](./0175-wire-split-values-routes.md)（wire 拆两段） |
| 浏览器半 / 面板 / 状态 | [`0046`](./0046-panel-shelf-projection.md)（面板期投影与可丢弃投影）、[`0114`](./0114-feature-first-directories.md)（feature-first 目录）、[`0085`](./0085-client-job-channel-owns-the-ceremony.md)（任务观察通道）、[`0137`](./0137-settings-tab-in-novel-panel.md)（设置入口）、[`0037`](./0037-modal-contract-and-single-reader-surface.md)（浮层与焦点）、[`0045`](./0045-reader-scene-controller.md)（阅读场景） |
| 宿主 / 打包 / 发布 | [`0020`](./0020-host-contract-boundaries.md)（前缀 / peer / 类型镜像）、[`0021`](./0021-platform-modules-intersection.md)（平台模块交集）、[`0049`](./0049-release-artifact-channel.md)（Release tarball）、[`0109`](./0109-host-contract-types-borrowed.md)（type-only 借）、[`0184`](./0184-install-gate-in-engines-dsh.md)（安装闸 / 真机账本）、[`0034`](./0034-host-observability-legs.md)（宿主日志与控制台） |
| 文档与门 | [`0053`](./0053-typescript-strict-tiers-and-lint-ownership.md)（严格档位与 lint 归属）、[`0179`](./0179-four-docs-and-meta-test-retirement.md)（四份文档与元测试退役）、[`0099`](./0099-compat-gates-two-piece.md)（书源兼容判据） |
| 本地导入 / EPUB | [`0056`](./0056-epub-html-named-entities.md)（XML 实体处理）、[`0061`](./0061-import-failure-radius-by-subject.md)（失败范围）、[`0063`](./0063-radius-declared-by-subject.md)（拒收与留痕）、[`0178`](./0178-large-txt-import-worker.md)（大 TXT 导入）、[`0193`](./0193-local-document-index.md)（PDF 双视图与文档索引）、[`0194`](./0194-rich-document-projection.md)（图文正文与文字投影） |
| 阅读位置 / 跟读 | [`0089`](./0089-reader-position-lines-start-below-the-topbar.md)（顶条遮挡）、[`0106`](./0106-viewport-top-gap-attribution-follows-next-item.md)（块间空档）、[`0094`](./0094-reader-relocation-reveals-paragraph.md)（回到阅读器）、[`0116`](./0116-mode-anchor-in-reader-session.md)（切换模式）、[`0128`](./0128-follow-yield-single-home.md)（用户接管）、[`0188`](./0188-moyu-listen-follow-paragraph.md)（摸鱼跟段） |

<details>
<summary>完整编号表与局部变化</summary>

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
| [`0014`](./0014-local-books-split-by-content.md) | 生效中 | 本地容器按内容分流，失败不回退，发布与入架不建事务。新增格式分流见 `0193` |
| [`0015`](./0015-one-door-for-request-and-outbound.md) | 生效中 | 请求组装与出站为什么各只有一个门口，URL 为什么要带选项 |
| [`0016`](./0016-error-two-tier-and-origin-fence.md) | 生效中 | 错误到 HTTP 为什么是两分法，fence 为什么放行无 Referer、又为什么要钉 Host 名单（含别名逃生口的代价） |
| [`0017`](./0017-degrade-with-boundary.md) | 生效中 | 哪些失败允许降级留痕，哪些必须炸（这条边界在哪）（「零命中不得静默」的适用面已由 `0031` 收窄到首屏） |
| [`0018`](./0018-server-side-jobs-and-progress.md) | 生效中 | 在途工作为什么归服务端，停止为什么不等于失败（任务登记宿主 `ctx.jobs` 与宿主侧取消一条已撤：任务没有会话归属，改由插件自己的取消路由） |
| [`0019`](./0019-tool-surface-vs-wire-contracts.md) | 生效中 | 工具面与 HTTP 面为什么共用门面、两套可空口径为什么不冲突 |
| [`0020`](./0020-host-contract-boundaries.md) | 生效中 | 前缀、peer 区间、类型镜像为什么都不是口味问题（决定② 的下限收窄到支持工具可见性判据的宿主；决定② 的安装闸已由 `0184` 改到 `engines.dsh`、决定③ 的账本移入 `xrn1997.dshReleases`；决定④ 已由 `0109` 收窄；决定⑤ 的 `jobs` 硬依赖已撤——插件不再登记宿主任务） |
| [`0021`](./0021-platform-modules-intersection.md) | 生效中 | 平台模块表为什么取交集不取并集 |
| [`0025`](./0025-legado-surfaces-not-adopted.md) | 生效中 | legado 的哪些面我们**明确不接**，以及为什么这不是欠账（对称加密拒绝决定已由 `0143` 取代） |
| [`0027`](./0027-legado-explore-declarative-only.md) | 生效中 | legado 的发现入口接哪几种形态，脚本那档为什么不接 |
| [`0028`](./0028-city-browse-per-source.md) | 生效中 | 书城按单个源浏览分类，跨源比较交给详情发起的聚合搜索，搜索结果的归并见 `0033` |
| [`0029`](./0029-chain-step-self-inclusion.md) | 生效中 | 链式选择步的命中集为什么要把当前元素自己算进去 |
| [`0030`](./0030-multi-candidate-no-global-stop.md) | 生效中 | 多候选翻页里「整页零新增」为什么不是一条全局闸 |
| [`0031`](./0031-content-empty-is-per-chapter.md) | 生效中 | 「空正文必炸」为什么只管首屏、不管跟进链上的续页 |
| [`0032`](./0032-search-relevance-partition.md) | 生效中 | 搜索结果为什么按相关性分三档折叠，而不是对不匹配的条目直接丢弃 |
| [`0033`](./0033-search-book-view.md) | 生效中 | 搜索结果的默认轴为什么从按源换成按书，而归并只进呈现层、不碰架位 |
| [`0034`](./0034-host-observability-legs.md) | 生效中 | 宿主日志与控制台互补（任务过程行经宿主 output 拉源输出一条已随宿主任务注册撤除） |
| [`0035`](./0035-plugin-config-page-live-refs.md) | 生效中 | 运行参数使用活配置，保存后无需重载插件。入口迁到小说面板见 `0137`，表单读写见 `0192` |
| [`0036`](./0036-extract-mechanics-not-forwarding-shells.md) | 生效中 | 收口为什么只抽机械（挂点、信号、装配）而不抽转发壳（route 注册壳、任务运行器泛型）；宿主任务登记挂点已随 `ctx.jobs` 接线撤除 |
| [`0037`](./0037-modal-contract-and-single-reader-surface.md) | 生效中 | 遮罩模态共用焦点和键盘契约，阅读浮层互斥，Esc 一次只关闭最上层 |
| [`0038`](./0038-client-copy-host-locale.md) | 生效中 | 客户端文案为什么归宿主 locale、字典为什么是 TS 模块、locale 缺席时为什么回退中文 |
| [`0039`](./0039-cookie-jar-cross-source.md) | 生效中 | HTTP Cookie 按域和路径跨源复用登录态。公共后缀校验和脚本可见范围见 `0172` |
| [`0042`](./0042-source-eval-single-seam.md) | 生效中 | 源脚本求值为什么收进一条缝，`book` 镜像为什么按调用方给的上下文塑形 |
| [`0044`](./0044-rule-field-table.md) | 生效中 | 规则字段为什么收成一张描述表，覆盖模式为什么按生产者数量分档 |
| [`0045`](./0045-reader-scene-controller.md) | 生效中 | 阅读场景独立管理浮层、注释返回和入架交互，阅读会话负责加载与进度 |
| [`0046`](./0046-panel-shelf-projection.md) | 生效中 | 书架读取面与落架账为什么归面板期投影，其余浏览器半为什么仍只留可丢弃投影 |
| [`0047`](./0047-book-content-module.md) | 生效中 | 书内容读面为什么独立成 module，正文文字规约为什么只有一份实现 |
| [`0049`](./0049-release-artifact-channel.md) | 生效中 | 源码装的第二条渠道为什么是 Release 挂预构建产物，而不是恢复 `prepare` 或把 `lib/` 入库（README「安装」教本地 tgz 安装：桌面 `0.2.2-rc.3` 实测把 URL 直传 `add` 会因 bundled pnpm 拉取失败） |
| [`0050`](./0050-regex-eval-deadline.md) | 生效中 | 用户正则为什么要在 vm 里带死线求值，死线又为什么要随工作量放宽 |
| [`0051`](./0051-dispatch-derived-matching.md) | 生效中 | dispatch 的路由匹配为什么由 wire 表派生，handler 漏接为什么在编译期就红 |
| [`0052`](./0052-export-range-gate.md) | 生效中 | 导出区间判据（缺省全本、裁剪、倒置）为什么归门面，路由为什么只留参数形态校验、写头与流式机械 |
| [`0053`](./0053-typescript-strict-tiers-and-lint-ownership.md) | 生效中 | TypeScript 严格档位为什么一次开齐、`any` 的归属为什么从 tsc 划给 ESLint |
| [`0055`](./0055-client-store-self-held.md) | 生效中 | 客户端保留读、写、订阅三个接口，底层改用 `zustand/vanilla` |
| [`0056`](./0056-epub-html-named-entities.md) | 生效中 | EPUB 先按 HTML 上下文归一化实体，禁用 DTD 展开。解析失败的影响范围由 `0061`、`0063` 按文档职责划分 |
| [`0058`](./0058-local-totalchapters-projection.md) | 生效中 | 本地书的总章数为什么由门面统一投影、旧条目为什么启动时补数 |
| [`0059`](./0059-sandbox-rejection-guard-scope.md) | 生效中 | 进程级未处理 rejection 防线为什么只收沙箱 realm 的 promise、非沙箱来源为什么交回宿主 |
| [`0061`](./0061-import-failure-radius-by-subject.md) | 生效中 | 导入失败的半径为什么等于判据的主语：结构文档之外不许整本拒收 |
| [`0063`](./0063-radius-declared-by-subject.md) | 生效中 | 半径为什么由主语声明、整本拒为什么只留一组具名出口：痕按名字发、名册按处数数、落盘发事实 |
| [`0065`](./0065-local-import-entry-judgements.md) | 生效中 | MOBI、UMD、损坏容器与不可读文本的拒收判据。`0193` 取代 PDF 拒收，扩展格式判别 |
| [`0067`](./0067-config-page-via-settings-remote.md) | 生效中 | 值域由宿主 schema 校验，宿主客户端包只借类型（`0109`）。服务缺席仍保留设置页（`0137`）。`0192` 改用 `configForms` 订阅和保存，取代直接读写 `remote.settings` |
| [`0068`](./0068-tts-audio-cache-owns-its-capacity.md) | 生效中 | 段音频缓存为什么独立容量账，又为什么与页面缓存共用同一套修剪纪律 |
| [`0069`](./0069-tts-cache-key-is-the-evaluated-request.md) | 生效中 | 段音频缓存键为什么取求值后的实际请求，而不是原始速率 / 音色参数（支持 `prepareSynthesis` 的服务按配置指纹取快照键已由 `0183` 收窄） |
| [`0070`](./0070-tts-scope-beyond-minimal-form.md) | 生效中 | 听书为什么超出最小形态：四类引擎源、`speakVoice` 绑定、不做按角色分音色（「不做跟读」一条已不成立，共用消费位置见 `0093`；「不做按角色分音色」一条已由 `0130` 收窄） |
| [`0072`](./0072-tts-resident-surface-takes-over-by-book-key.md) | 生效中 | 听书会话为什么住模块级常驻播放层，常驻面为什么按书键接管 |
| [`0077`](./0077-tts-engines-failure-radius.md) | 生效中 | 听书面的失败半径为什么等于判据的主语：订阅注册表坏为什么只降订阅那一格 |
| [`0081`](./0081-tts-playback-rate-owns-the-residual.md) | 生效中 | 语速为什么归「引擎做到多少算多少、播放端补差额」：回执为什么带一格补速、侧车为什么存应用量而不是补速 |
| [`0082`](./0082-tts-synthesis-takes-a-cancel-signal.md) | 生效中 | 听书合成为什么有取消位：断连、跳段、停止为什么都要让上游停下，又为什么不算失败 |
| [`0083`](./0083-tts-source-readiness-is-a-separate-readout.md) | 生效中 | 未就绪的源为什么仍不进清单，而「为什么不在」为什么单开一份健康读数（多源扩展至 `sourceHealth` 已由 `0183` 收窄） |
| [`0084`](./0084-reader-binding-owns-the-render-beat.md) | 生效中 | 会话管理时序，绑定层负责渲染后测量和 DOM 监听。滚动支持有界回填，单章单向限制已取消。翻页见 `0101` |
| [`0085`](./0085-client-job-channel-owns-the-ceremony.md) | 生效中 | 搜索、分类和任务镜像共用观察通道。搜索和分类优先用 SSE，失败转轮询，仅搜索按轮次身份恢复。任务镜像只轮询 |
| [`0086`](./0086-local-meta-is-a-versioned-read-codec.md) | 生效中 | 本地书落盘元数据为什么是版本化读 codec：旧形状读时归一、认不出的版本为什么具名拒绝 |
| [`0087`](./0087-playback-branches-own-their-policy.md) | 生效中 | 出声分支的策略为什么归分支实现、静音另一条的时序为什么是「出声那一刻」 |
| [`0089`](./0089-reader-position-lines-start-below-the-topbar.md) | 生效中 | 进度、跳转与起播按顶条下方的可见位置换算，存取对称以免反复恢复时漂移 |
| [`0092`](./0092-tts-playback-stops-with-its-plugin.md) | 生效中 | 听书播放层为什么随插件卸载收口：常驻为什么只跨面板、不跨客户端热替换 / 停用 |
| [`0093`](./0093-progress-owned-by-reader-when-present.md) | 生效中 | 阅读器在场时消费位置为什么归阅读会话：播放层为什么只写听书细节，不在场时才补 progress |
| [`0094`](./0094-reader-relocation-reveals-paragraph.md) | 生效中 | 从听书回到阅读器时传章号和段号，精确落位且不写进度。滚动对齐见 `0096`，探针归属见 `0127` |
| [`0095`](./0095-start-position-one-resolver-one-pipeline.md) | 生效中 | 从阅读位置起播共用解析和取数路径。按 `0127`，探针不可用时优先用调用方给的当前章，再考虑播放现场 |
| [`0096`](./0096-reader-positions-align-to-viewport-top.md) | 生效中 | 滚动阅读的定位与跟读翻页对齐可见区顶部，让下一次探针读回目标段。摸鱼的跟段策略见 `0188` |
| [`0097`](./0097-ai-search-sources-are-explicit.md) | 生效中 | AI 搜索为什么只搜用户显式标记的源：为什么与启停分开、为什么默认关闭、为什么不做数量上限或按状态猜 |
| [`0099`](./0099-compat-gates-two-piece.md) | 生效中 | 兼容性由规则实际读法决定。默认门核对证据与桥接能力，格式覆盖由实时普查报告 |
| [`0101`](./0101-paged-reading-css-columns.md) | 生效中 | 翻页使用原生 CSS 多栏，独立于滚动跳转和回补。分栏和重排见 `0105`，跨模式段落锚见 `0116`、`0127` |
| [`0102`](./0102-next-chapter-prefetch-hands-over.md) | 生效中 | 下一章预取为什么持独立取消位：进目标章时按什么判据整份交接给新章 |
| [`0103`](./0103-route-identity-gate-uses-host-admission.md) | 生效中 | `/novel-api` 的身份门为什么用宿主准入面（`ctx.connection.admit`）判 owner，而不是路由声明的 `auth`；来源判据为什么仍归同源 fence（决定4 的「按用时重查 `ctx.get('connection')`」已由 `0164` 收窄为经注入子作用域取句柄） |
| [`0104`](./0104-tts-defaults-source-chain.md) | 生效中 | 听书缺省的生效值为什么改用来源链读时求值（链序 = 优先级），而不是三个写者往可变袋推送 |
| [`0105`](./0105-reader-overlay-chrome-and-content-anchors.md) | 生效中 | 翻页听书条浮在书页上方，重排以内容为锚。调整 `0101` 的分栏选择和栏宽规则，跨模式交接见 `0116`、`0127` |
| [`0106`](./0106-viewport-top-gap-attribution-follows-next-item.md) | 生效中 | 进度、正文节点和听书探针共用区间判据。块间空档归下一项，嵌套或并排时先判覆盖 |
| [`0107`](./0107-moyu-reading-mode.md) | 生效中 | 摸鱼按章推进，文件坞点击章节即跳章，舞台统一处理 Esc。输入框接宿主草稿见 `0112`，切换模式采点见 `0127`，听书跟段见 `0188` |
| [`0109`](./0109-host-contract-types-borrowed.md) | 生效中 | 宿主契约类型为什么改成 type-only 借：devDependencies 为什么与 `dsh-tools` 同号，`declare module` 为什么只剩一个理由（收窄 `0020` 决定④ 与 `0067` 标题面的「不引宿主 client 包」） |
| [`0112`](./0112-moyu-host-composer-draft.md) | 生效中 | 摸鱼输入框绑定宿主会话草稿，复用附件、命令与引用。命令菜单的本地筛选和宿主动作分工见 `0165` |
| [`0114`](./0114-feature-first-directories.md) | 生效中 | 目录为什么按特性重排：client 为什么按特性归堆、services 为什么按子域归堆、测试为什么镜像源码 |
| [`0115`](./0115-one-follow-classification.md) | 生效中 | 三种阅读模式共用推进分类。`0128` 统一决定 3 的让位状态，摸鱼的段级跟随见 `0188` |
| [`0116`](./0116-mode-anchor-in-reader-session.md) | 生效中 | 在偏好变更的同步通知里读取旧视图的段落锚，匹配后只消费一次。`0127` 取消决定 1、2、4 的摸鱼例外 |
| [`0117`](./0117-source-eval-pairs-fetcher-and-budget.md) | 生效中 | 由 `SourceRequest` 配对源级抓取器与当前脚本预算，避免不同入口绕过同一份约束 |
| [`0121`](./0121-failure-receipts-keep-full-message.md) | 生效中 | 书源失败回执保留完整 `message`，客户端按需取首行。`0173` 收窄决定 3，工具展示前清洗外部文本并截断超长内容 |
| [`0122`](./0122-aggregate-search-runner.md) | 生效中 | 聚合搜索的编排为什么收进 `SearchRunner` |
| [`0127`](./0127-one-reading-position.md) | 生效中 | 探针与几何归阅读器，三种模式各自测量。听书和模式切换只读章段，避免阅读器反向依赖播放层 |
| [`0128`](./0128-follow-yield-single-home.md) | 生效中 | 三种阅读模式共用跟读的让位和恢复状态，具体落位由各模式处理。取代 `0115` 决定 3 的独立标志 |
| [`0130`](./0130-tts-capability-tiering-and-fragment-playback.md) | 生效中 | 朗读能力为什么按可读能力位分 T0 / T1 / T2：浏览器与 VoiceDesign 为什么隔离、单片失败为什么只退回旁白、高亮为什么仍按段落 |
| [`0131`](./0131-tts-cross-source-book-identity.md) | 生效中 | 跨源书身份为什么取归一书名 + 归一作者的哈希：弱身份为什么宁可不合并、删书为什么只清最后一处引用 |
| [`0132`](./0132-tts-rule-first-casting-and-optional-director.md) | 生效中 | 选角为什么以规则为先、约束为什么每次重放、大模型导演为什么只作默认关闭的后台复核（决定4 已由 `0138` 收窄；决定2 已由 `0140` 收窄） |
| [`0134`](./0134-tts-cast-admission-as-projection.md) | 生效中 | 演员表为什么把「够不够格」判在投影层、并把未确认角色单列：旧图谱零迁移与约束精确撤销为什么优先于存储淘汰 |
| [`0135`](./0135-tts-exclude-entity-constraint.md) | 生效中 | 用户清理误识别角色为什么走 `exclude-entity` 约束、而不是删图谱：append-only 与精确撤销为什么优先（导演剔除边界已由 `0138` 收窄） |
| [`0136`](./0136-director-model-explicit-selection.md) | 生效中 | 章节导演的模型为什么必须由用户显式选择、启用即必须选齐：注册顺序为什么不能替用户决定，目录读失败为什么不能折叠成空（外送载荷边界已由 `0138` 收窄） |
| [`0137`](./0137-settings-tab-in-novel-panel.md) | 生效中 | 运行参数只在小说面板的设置页编辑，宿主设置服务缺席时保留入口。`0192` 改用共享表单并取消等待计时 |
| [`0138`](./0138-director-compressed-script-and-cast-organize.md) | 生效中 | 章节导演为什么改送压缩剧本而非孤立低置信窗口，并支持新角色发现、低权重软剔除、章尾 N+1 预解析与演员表显式「AI 整理」（决定2 的「四类回执」与决定3 的导演可写约束已由 `0166` 收窄） |
| [`0139`](./0139-search-round-global-mirror.md) | 生效中 | 搜索轮次跨页面保留元数据，在途轮次由常驻层控制，终态从书架回看 |
| [`0140`](./0140-tts-title-variant-alias-as-derived-rule-edge.md) | 生效中 | 同章 `X` 与 `X+称谓` 为什么按结构派生别名归并、且不写进约束账：称谓后缀为什么可派生、相似度与尾字吞并为什么不采用 |
| [`0141`](./0141-extraction-token-boundary-and-chapter-stats.md) | 生效中 | 按词元边界和章内证据抽取角色、归属说话人。性别线索的判据由 `0168` 收窄 |
| [`0143`](./0143-engine-oop-core-and-symmetric-encrypt.md) | 生效中 | 书源引擎为什么拆分面向对象内核分层、为什么放开对称加密侧与高命中兼容补齐（取代 `0025` 对称加密拒绝决定） |
| [`0144`](./0144-agent-tool-exposure.md) | 生效中 | agent 工具为什么分三档暴露：`on-demand` 为什么由内嵌 skill 触发、为什么不能只靠砍描述省上下文（决定2 的「逐 step 判据」已由 `0163` 收窄为按宿主代际投递）（0189 调整缺省档；`0191` 改写技能名、来源核验与加载事实源） |
| [`0145`](./0145-rule-frontend-cst-ir.md) | 生效中 | 规则前端为什么分三层（无损 CST → 镜像 IR → Plan）、新旧前端为什么按四档切流（决定 4 的四档与回退通道已由 `0159` 收窄为删旧后的 `git revert`，决定 6 的内部缓存键已由 `0159` 取代） |
| [`0146`](./0146-source-status-machine.md) | 生效中 | 源状态机为什么分五态：网络类失败进待复核、规则类才判坏，复核为什么退避两轮 |
| [`0148`](./0148-rule-exclude-range.md) | 生效中 | 方括号区间排除为什么收进 `ExcludeSpec`：区间条目为什么与取位共用同一个 range 口径、越界为什么钳边界 |
| [`0149`](./0149-allinone-usage-gate.md) | 生效中 | `:regex` AllInOne 为什么只属 list 用途（value 的前导伪类为什么交选择器读）、多阶段 `&&` 为什么裸切递归、末段为什么取 getElements 口径 |
| [`0151`](./0151-js-inline-tail-no-lexing.md) | 生效中 | `@js:` 内联段的 `##` 为什么不做 JS 词法保护：两形的 `##` 为什么都按规则级替换尾切、块形态的词法保护为什么只覆盖块 |
| [`0152`](./0152-get-terminal-html-all.md) | 生效中 | `@html` 在副本上移除脚本与样式，`@all` 保留原样。仅 `value` 用途的 `first` 组合在逐项替换后拼接非空列表，`list` 用途保留列表 |
| [`0153`](./0153-combining-mixed-precedence.md) | 生效中 | 混用组合符与算符交错为什么只有一份边界判据：compat 为什么一律拒、extended 的 `&&` 紧于 `\|\|` 为什么是本仓方言 |
| [`0154`](./0154-dialect-boundaries.md) | 生效中 | 方言三轴为什么分开：来源容器与选择器方言为什么都不进 `RuleIR`、`Dialect` 为什么只登记规则子语言 |
| [`0155`](./0155-replace-tail-single-pair.md) | 生效中 | `###` OnlyOne 为什么维持本仓建模、`##` 尾为什么两两配对、第 4 段 replaceFirst 为什么只登记不实现 |
| [`0156`](./0156-rule-piece-tail.md) | 生效中 | `##` 尾之后的 JS 区为什么先成片、每片各自切尾并按片序求值（片级尾） |
| [`0157`](./0157-extended-combine-opt-in.md) | 生效中 | extended 组合符前端为什么只做 opt-in：`&&` 为什么紧于 `\|\|`、`%%` 为什么进不了优先级表、compat 为什么逐字节不变 |
| [`0158`](./0158-extended-lazy-branch.md) | 生效中 | extended 求值树为什么让 `\|\|` 惰性短路、`&&` 逐支求值、延迟错误叶为什么只在被求值到时抛 |
| [`0159`](./0159-rule-frontend-legacy-retire.md) | 生效中 | 旧规则前端为什么删、删旧三条件各由什么判据承担、删旧后的回退通道为什么只剩 `git revert` |
| [`0162`](./0162-url-option-js-hook.md) | 生效中 | URL 选项脚本只在书源请求发出前运行，只有非空字符串完成值能替换地址 |
| [`0163`](./0163-tool-delivery-by-host-generation.md) | 生效中 | 工具面为什么按宿主代际分叉投递：旧宿主逐 step 判据、新宿主逐 agent 可见集，注册表构造口为什么必须动态 import（0189 按授权过滤注册） |
| [`0164`](./0164-connection-admission-by-inject.md) | 生效中 | 准入面句柄为什么经注入子作用域取：裸读在新宿主上调解 `admit` 会抛，裸读为什么仍留作旧宿主后备 |
| [`0165`](./0165-popup-rows-and-selection-owned-locally.md) | 生效中 | 摸鱼命令菜单在本地筛选和排序，用宿主未筛选时的分组下标回传选择 |
| [`0166`](./0166-director-gender-correction.md) | 生效中 | 章节导演为什么可写性别修正：回执为什么扩为五类、用户性别锁为什么按实体键优先、取消为什么必须在写盘前生效 |
| [`0168`](./0168-mention-gender-surface-appositive-pronoun.md) | 生效中 | 性别线索优先看称谓，再按共指范围判断代词。决定 2 现同时接受紧邻姓名的前置与后置同位语 |
| [`0170`](./0170-egress-gateway-and-header-scope.md) | 生效中 | 书源出站逐跳核对目的地，直连固定 IP，代理只检查地址字面量。trusted 限用户配置的端点，WebView 授权见 `0171` |
| [`0171`](./0171-source-capability-table.md) | 生效中 | 书源能力表为什么是最小必要默认 + 独立授权写口，WebView 授予为什么走 CDP 请求阶段与 WS 路由 |
| [`0172`](./0172-cookie-transport-vs-script-face.md) | 生效中 | HttpOnly 仅用于传输。脚本按同站读取，不比端口。书源请求逐跳接收 Cookie，重定向策略见 `0170` |
| [`0173`](./0173-tool-output-fence-and-write-confirmation.md) | 生效中 | 工具返回为什么加文本围栏与写动作确认门，`/novel-api` 的写授权为什么本轮不动（0189 取代写动作确认部分） |
| [`0174`](./0174-source-operation-worker-reuse.md) | 生效中 | 书源 JS 为什么按「源操作」复用一枚 worker，而不是每次 eval 起一次性 worker |
| [`0175`](./0175-wire-split-values-routes.md) | 生效中 | wire 契约为什么拆成值形状与路由 / body 两段，纯度门为什么收窄为「wire 家族零外部运行时依赖」 |
| [`0177`](./0177-fetcher-single-path.md) | 生效中 | 两种出站策略共用请求循环，保留逐跳检查、超时和重试的差异。策略边界见 `0170` |
| [`0178`](./0178-large-txt-import-worker.md) | 生效中 | 大 TXT 由 worker 从磁盘读取、切章并写入元数据，避免在主线程复制正文或反序列化整张章节表 |
| [`0179`](./0179-four-docs-and-meta-test-retirement.md) | 生效中 | 文档为什么收敛为四份、文档元测试为什么退役 |
| [`0181`](./0181-registry-recipe-rollback.md) | 生效中 | 书源编辑配方抛错为什么回滚并跳过写入（写失败回滚边界由 0187 改写：凭据提交） |
| [`0183`](./0183-speech-registry-voice-scope-and-snapshot-cache.md) | 生效中 | 语音源为什么收进 `SpeechRegistry`、音色与预置为什么按作用域与声明归属隔离、服务快照缓存身份为什么按配置指纹与实例分账 |
| [`0184`](./0184-install-gate-in-engines-dsh.md) | 生效中 | 安装闸为什么改由 `engines.dsh` 说、peer 为什么保留为同窗回退、真机账本为什么移入私有命名空间 |
| [`0185`](./0185-credentials-split-and-stay-local.md) | 生效中 | 登录态为什么拆出业务清单落 `secrets.json`、为什么不接宿主 `credentials` 与 `storageDomain`（决定 3/4 由 0186 收窄） |
| [`0186`](./0186-credential-single-owner.md) | 生效中 | 登录态为什么只有一个持久之家、写入确认与迁移/删除排序（收窄 0185 决定 3/4） |
| [`0187`](./0187-edit-exclusive-credential-rollback.md) | 生效中 | 注册表编辑为什么串行、凭据写失败为什么可回滚（改写 0181 的写失败边界） |
| [`0188`](./0188-moyu-listen-follow-paragraph.md) | 生效中 | 摸鱼跟读扣除底部输入区并保留上下余量。段落完整落在安全区内时不滚动，读者接管见 `0128` |
| [`0189`](./0189-live-agent-permissions.md) | 生效中 | 小说工具默认关闭，按动作读取权限并在执行时核验一次性审批（执行机制由 `0190` 改走宿主 pre-execute / guard） |
| [`0190`](./0190-agent-policy-via-host-hooks.md) | 生效中 | 小说工具授权为什么改由宿主 `tools/pre-execute` 与 `ctx.tools.guard` 承担，审批前校验、结构化拒绝与审批后复核如何分工 |
| [`0191`](./0191-skill-load-from-session-log.md) | 生效中 | 技能加载状态为什么以会话日志为唯一事实源并从日志水合，技能名与正文标记为什么用于核验来源 |
| [`0192`](./0192-shared-settings-form.md) | 生效中 | 小说设置与听书为什么共用宿主表单，过期草稿如何避免误写权限 |
| [`0193`](./0193-local-document-index.md) | 生效中 | 本地文档按页或章索引，PDF 原版按需渲染。收窄 `0014` 和 `0065`，可重排文档的正文形状见 `0194` |
| [`0194`](./0194-rich-document-projection.md) | 生效中 | Markdown、HTML、DOCX 以图文树作为唯一正文，各版式共用节点、文字与播放段号 |

</details>
