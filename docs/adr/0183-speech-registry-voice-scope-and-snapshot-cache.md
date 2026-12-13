# 语音注册表统一适配、音色按目录隔离与快照缓存身份

Status: accepted

随着内置、浏览器直出、HTTP 订阅、社区插件 `speechSynthesis` 与宿主 `textToSpeech` 多条语音服务并行，把发现、分档、音色归属与缓存键散落进 `TtsService` 会把各家私有契约和跨服务重名问题耦死。决定：Node 半经 `SpeechRegistry` 与 `SpeechEngine` 统一发现并解析朗读源，各外部语音包只由各自适配器 type-only 借用；角色锁与旁白按 `(engineId, provider, model)` 隔离并由首个匹配目录迁移旧记录；预置画像只在声明归属的目录内附加；支持 `prepareSynthesis` 的服务以配置指纹作为快照缓存身份，外部供应商在进程内按服务实例隔离。

## 背景

最初 `TtsService` 直接内联内置、HTTP 订阅与单个 `speechSynthesis` 服务，选角锁与旁白只按 `engineId` 键入，预置音色表按裸 `voiceId` 全局查找，缓存身份只拼明文参数。引入宿主 `textToSpeech` 后暴露四类结构问题：服务契约会随宿主换代各自演进；同一引擎下切换供应商或模型会让同名或旧目录音色锁失效甚至误指派；不同供应商或 HTTP 订阅可能共享相同 ASCII id（如 `stella` / `Mia`），裸按 id 继承会污染语种与性别先验；服务方自带的默认音色或隐含配置变化无法体现在外层请求的明文参数里。

## 决定

1. **`SpeechRegistry` 统一发现与解析，外部契约只许适配器借类型**：内置、HTTP 订阅、`cordis:speechSynthesis` 与宿主 `cordis:textToSpeech` 都在 `SpeechRegistry` 注册为 `SpeechEngine`（浏览器直出只进清单，不入后端合成），由 `sourcesView` 并行采集多源健康状态（扩展 `ADR-0083` 的 `hostSpeech` 至按源 `sourceHealth`）。外部包 `dsh-xiaomi-tts` 与 `@deepseek-ai/dsh-text-to-speech` 只准在各自适配器文件做 `import type`（由边界门守住），并把 `SERVICE_SYNTHESIS_TIMEOUT_MS` 设为所有服务支共用的取消/超时守卫。
2. **音色作用域按 `(engineId, provider, model?)` 隔离，旧记录由首个匹配目录认领**：`voiceScope` 为角色锁与 `narratorVoicesByEngine` 构造命名空间（无 `model` 维度的宿主 `textToSpeech` 省略 `model`），切换供应商或模型即切换作用域、互不覆盖；`BookGraphStore.loadCasting` 在目录在场时把旧版全书旁白 `narratorVoiceId` 与未分作用域锁交给**第一个目录包含该音色 id 的作用域**认领（未挂载或目录不匹配时原样保留）。`GET /tts/cast` 携带 `narratorScoped` 与当前目录 `narratorVoiceId`，并支持 `?lite=1` 跳过人物表投影与全目录改名扫描供播放器起播和设置面快速读取。
3. **预置画像只在声明归属的目录内生效，HTTP 订阅走显式目录字段**：`catalogVoice` 经显式归属表 `PROVIDER_PRESET_OWNERS`（覆及 `dsh-xiaomi-tts` 的短名 / `external:*` 及宿主 `textToSpeech` 的 `deepseek-tts`、`xiaomi-mimo-tts`、`xiaomi-mimo-tts-breeze`）验证供应商后才附加 `VOICE_PRESETS` 先验与预置语种。HTTP 订阅没有供应商归属语义，不再按裸 id 继承预置画像，改为消费订阅数据里显式声明的 `TtsVoice` 目录字段（`language` / `gender` / `ageGroup`），选角兜底池在全部显式异语种时也不强塞无声明以外的音色。
4. **快照缓存身份优先于明文参数，外部供应商按实例隔离**：支持 `prepareSynthesis` 的服务优先以 `configFingerprint` 作为 `identity`（局部收窄 `ADR-0069`），并在合成时透传 `expectedConfigFingerprint`；遇到 `speech-engine-changed` 时抛 `SpeechConfigurationChanged`，由 `TtsService` 按新快照与新缓存键重试至多一次（不把配置冲突当成单片参数降级）。因外部供应商的指纹只在当前服务实例内保证唯一，`tts-cordis.ts` 的 `normalizeSpeechSynthesis` 用 `WeakMap<SpeechSynthesisService, string>` 生成实例作用域哨兵，同时由 `CordisEngine` 记录 `lastCordisIdentity` 对应的最近快照键，保证服务卸装或短暂读不出后已缓存片段仍能命中。

## 边界

- 不为 HTTP 订阅引入「品牌别名」字段或启发式猜测预置归属：订阅源要参与语种分档或画像选角，直接按 `TtsVoice` 显式字段声明。
- 不做跨书或跨供应商的旧锁强制迁移：`loadCasting` 只认领仍存在于当前目录的音色，已下架音色保留旧键并标记 `lockMissingOnEngine`。
- 管理面针对社区语音插件的安装/启停/卸载直接通过宿主 `ctx.inject` 取得的 `remote.pluginManager` 与 `pluginNavigation` 执行，小说 `/novel-api` 不接收包名或写插件生命周期。

## 被否方案

- **在 `TtsService` 内继续以 `if/else` 堆叠第二家宿主服务**：每增一条语音服务都要改合成主链、选角读口与健康映射，外部类型声明也会渗入多个业务文件。
- **沿用裸 `engineId` 存音色锁与旁白，换供应商时清空或静默忽略**：同一 `cordis:speechSynthesis` 或 `cordis:textToSpeech` 下切模型会丢失原先配置，或把旧模型音色直接发给新模型导致 400。
- **继续按裸 `voiceId` 为 HTTP 订阅自动套用 `VOICE_PRESETS`**：`stella`、`Mia` 等常见英文 id 在任意第三方 HTTP 订阅中会被误判为中文音色或错配预设性别，把本应由订阅声明的事实交给猜品牌。
- **外部 `external:*` 指纹跨实例复用且不映射 `lastCordisIdentity` 快照键**：插件热重载后同字符串指纹可能指向不同配置而发生缓存串音，卸载后又会因为无法构造 `prepareSynthesis` 快照而打断续播。

## 后果

- 角色图谱在首次命中新目录时会按需迁移一次并递增 `graphRevision`；若只读路径触发迁移但写盘失败，只记告警且不污染内存缓存。
- 播放起播链与设置面通过 `GET /tts/cast?lite=1` 读取当前作用域旁白与模式，与 `fetchUnits` 并行发出且不付全目录改名扫描。
- 宿主换代升级 `@deepseek-ai/dsh-tools` 时，`@deepseek-ai/dsh-text-to-speech` 一并由包形门钉住同号与纯 type-only 边界。

锚点：`packages/server/src/services/tts/speech-registry.ts` 的 `SpeechRegistry` / `SpeechEngine`；`packages/server/src/services/tts/speech-services.ts` 的 `readSpeechEngine`；`packages/server/src/services/tts/cordis-engine.ts` 的 `CordisEngine` / `NormalizedSpeechSynthesis`；`packages/server/src/services/tts/http-engine.ts` 的 `HttpSpeechEngine`；`packages/server/src/services/tts/tts-cordis.ts` 的 `normalizeSpeechSynthesis`；`packages/server/src/services/tts/tts-cancel.ts` 的 `SERVICE_SYNTHESIS_TIMEOUT_MS` / `SpeechConfigurationChanged`；`packages/server/src/services/tts/voice-presets.ts` 的 `catalogVoice` / `voiceScope`；`packages/server/src/services/tts/graph/book-graph-store.ts` 的 `BookGraphStore.loadCasting`；`packages/shared/src/wire-values-tts.ts` 的 `TTS_VOICE_LANGUAGES` / `HOST_TTS_SERVICE_ID` / `TtsSourcesView.sourceHealth`；`packages/shared/src/wire-routes.ts` 的 `queries.ttsCast`；`packages/client/src/tts/SpeechPlugins.tsx` 的 `speechHost` / `useSpeechPlugins`；`tests/boundaries.test.ts`；`tests/packaging.test.ts`；`tests/server/services/tts/speech-services.test.ts`；`ADR-0069`；`ADR-0083`；`ADR-0130`。
