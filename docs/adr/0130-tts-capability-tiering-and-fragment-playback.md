# 朗读能力按可读能力位分 T0 / T1 / T2，高亮仍按段落

Status: accepted

听书要同时接住内置端点、浏览器系统语音、订阅 HTTP 与宿主语音服务这四类源，它们的差别不是「牌子」而是**能读到哪些可读能力位**：有没有逐请求音色、同一语种有几枚音色、收不收语气指令、有没有音频字节。决定：由这些能力位把源分成 T0 / T1 / T2 三档，切角色块、多音色与语气指令只在 T1 / T2 发生；T0 保持单声整段，高亮仍按 `[data-pidx]` 段落，分片播放不把音画绑成一条链。

## 决定

- **分档只看能力位，不看引擎标识**：`src/services/tts/profile.ts` 的 `profileOf` 把内置、浏览器、订阅与宿主服务四支输入统一算成 `TtsSourceProfile`；`profileFingerprintOf` 把档位、同语音色数、指令种类与枚举、字节 / 服务端语速、VoiceDesign 位压成稳定指纹，能力位一变计划缓存自然失效。T0 = 单声整段；T1 = 同语种至少两枚音色（HTTP 源还要求模板真读音色），可切角色块；T2 = 在 T1 之上还收语气指令（`free` 或 `enum`）。
- **`browser:local` 固定 T0**：浏览器直出没有可解码的音频字节，段内切换 `voiceURI` 会吞掉事件，所以系统语音再多也进不了逐片排期；直出分支照旧逐段开口。内置端点同样固定 T0——它的公开端点不读音色参数，模板也没有角色位。
- **VoiceDesign 只走离线整章导出**：`hasVoiceDesign` 为真且没有稳定同语音色的源按 T0 隔离，不参与实时逐片；它唯一的出口是 `src/services/tts/drama-export.ts` 的 `DramaExporter`，在那里 `buildVoiceDesignPrompt` 才允许下发 `voiceDesignPrompt`。逐片即时流式永远不下发提示词。
- **高亮与播放解耦**：正文命中块仍由 `[data-pidx]` 认段，播放层只把「当前片属于哪一段」交给高亮；T1 / T2 的分片排期不为渲染让路，T0 / T1 / T2 共用同一条段落高亮。分片序号不写成第二套 DOM 标记，段内进度只服务播放读数。
- **不变量 7：单片降级半径**：角色音色或语气指令被上游以参数类错误拒收（400 / 422，或消息点名 voice / instruction / 不支持）时，`TtsService.synthesize` 只对这一片剥掉角色参数、退回旁白缺省音色重试一次，回执带 `degraded` 并透传到界面黄标。鉴权、额度、断网与 5xx 不降级；降级重试不算一次连败，绝不把「这一片的音色坏了」升级成整本书停播。

## 边界

- T0 不切角色块、不出说话人胶囊、不做情绪指令；这是能力位不足的如实呈现，不是待补的 UI。
- 分档不改变缓存键口径：段音频缓存仍取「引擎 + 实际请求 + 文本」（`ADR-0069`）；能力位只经计划指纹影响计划本身。
- 高亮仍是段落级：不铺底色、不加竖条、不画段内进度线（`ADR-0075` / `ADR-0076`）。

## 被否方案

- **全源强行切段、统一按 T1 处理**：T0 引擎只能整段念，切了也换不了声；内置端点与系统语音还会因此退化，参数被拒收后换来大量 400。
- **角色音色 / 指令失败也算连败**：一片音色不被支持不代表源不可用，按连败累计会把一本正常书停在第 5 片。
- **把浏览器系统语音塞进 AudioContext 预排**：没有字节可解码，段内换 `voiceURI` 会吞事件，排期表与真实出声对不上。
- **实时逐片也发 VoiceDesign 提示词**：没有稳定音色 id，同一角色逐片会换声；提示词只适合离线整章一次成型的导出。

## 后果

- 同一本书换引擎会换档位：计划指纹与播放模式随之重算，T0 与 T1 / T2 之间不共享角色块计划。
- 界面按档位收敛入口：`client/tts/listen-readout.ts` 的 `castCapsuleOf` 在 T0 返回 `null`，说话人胶囊与演员表只在 T1 / T2 出现。
- 降级是可见事实：单片退回旁白时回执带原因，条 / 浮窗留黄标，日志点名 speaker 与 voice。

锚点：`src/services/tts/profile.ts` 的 `profileOf` / `profileFingerprintOf`；`src/services/tts/voice-presets.ts` 的 `lookupVoicePreset` / `inferVoiceLanguage` / `countVoicesForLanguage`；`src/services/tts/tts.ts` 的 `TtsService.synthesize`；`src/services/tts/drama-export.ts` 的 `DramaExporter` / `buildVoiceDesignPrompt`；`src/client/tts/audio-graph.ts` 的 `AudioGraphOutput` / `AudioGraphPlayer`；`src/client/tts/listen-readout.ts` 的 `castCapsuleOf`；`src/client/tts/listen-session.ts` 的 `TTS_MAX_CONSECUTIVE_FAILURES`；`tests/services/tts/profile.test.ts`；`tests/services/tts/tts.test.ts`；`tests/client/tts/audio-graph.test.ts`；`docs/ui-spec.md` §3.6；`ADR-0069`、`ADR-0070`、`ADR-0075`、`ADR-0076`。