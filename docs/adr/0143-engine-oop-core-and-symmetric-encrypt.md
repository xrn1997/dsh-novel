# 书源引擎面向对象内核分层、对称加密与高命中兼容补齐

Status: accepted

将规则求值、JSONPath 子集、对称加密与沙箱编译重构为职责清晰、依赖倒置的面向对象内核，并放开对称加密侧、JSONPath 过滤器、繁简转换与高命中宿主桥能力，局部取代 `ADR-0025` 中「拒绝所有对称加密调用」的决定。

## 背景

既有规则引擎以过程式大函数承载编译与求值、每次求值重复解析规则串与沙箱脚本，并在多处高命中书源形态上过早拦截或静默退化，包括：对称加密（`encryptStr` / `encryptBase64` / `encryptHex` / DES / 3DES 与字节数组密钥）、JSONPath 过滤器 `[?(…)]`、Rhino 允许的形参同名 `let`/`const` 重声明、JSON 页字符串与对象混用语义、`java.t2s` / `java.s2t` 繁简转换、`java.importScript` 远端脚本拉取以及 `WebView` 的 `POST` 与内联 `html` 载入。

## 决定

1. **面向对象内核分层（高内聚低耦合、不跨半污染）**：
   - `RuleCompiler`（`src/engine/compiler.ts`）：负责将规则串编译为只读 `ParsedRule` AST 并持有有界 LRU 缓存，解析期异常不入缓存。
   - `RuleEvaluator` / `EvaluationSession` / `SegmentRegistry`（`src/engine/evaluator.ts`）：将单次求值的 DOM/JSON/文本惰性状态收敛于 `EvaluationSession`，链段分发通过 `SegmentEvaluator` 接口与 `SegmentRegistry` 注册表实现开闭原则；`engine/evaluate.ts` 收窄为委托默认单例 `defaultRuleEvaluator` 的兼容门面。
   - `JsonPathEngine` / `JsonPathParser` / `FilterParser` / `JsonPathEvaluator`（`src/engine/jsonpath.ts`）：拆解语法分词、过滤器递归下降解析、AST 缓存与节点求值。
   - `SymmetricCryptoEngine`（`src/engine/crypto.ts`）：基于 `node:crypto` 统一封装 AES / DES（通过 3DES 等价密钥扩展 `K||K||K`）/ DESede 加解密，同时承接 UTF-8 字符串与原始字节数组（`number[]` / `Uint8Array`）密钥及 IV，覆盖 `JAVA_PROTOCOL` 与 `Packages.javax.crypto.Cipher` 两条入口。
   - `ScriptCompiler` / `SandboxExecutor`（`src/engine/js-compiler.ts`、`src/engine/js-sandbox.ts`）：解耦沙箱执行通道（`InlineVmExecutor` / `WorkerRpcExecutor`）与预编译缓存（`bootstrap` / `jsLib` / 用户脚本）；遇形参遮蔽的 `let`/`const` 重声明语法错时，按词法流定向重写为 `var` 后重编。
   - `ChineseConverter`（`src/engine/chinese-convert.ts`）：基于 `opencc-js` 提供按需惰性初始化的繁简转换实现，挂载至 `java.t2s` / `java.s2t`。
2. **局部取代 `ADR-0025`（对称加密侧改为支持）**：开放 `createSymmetricCrypto` 加密方法、`java.tripleDESEncodeBase64Str`、`Cipher.ENCRYPT_MODE` 与 DES/3DES 变换，允许搜索签名与登录加密脚本正常运行；非对称加密（`createAsymmetricCrypto`）与签名（`createSign`）仍保持不接。
3. **宽松 JSON 选项、`Packages` 补齐与并发/响应宿主桥**：`parseObjectJson`（`src/services/sources/normalize.ts`）以词法状态机承接无引号键名、单引号内嵌双引号与对象型 `body`；`mode.ts` / `rule/semantic.ts` / `evaluator.ts` 识别 `.[?(…)]`、`list[*]` 与 JSON 裸词段；`Packages.java.lang.String` 与 `android.util.Base64.encodeToString` 补齐字节/字符双形态；`JAVA_PROTOCOL` 接入 `ajaxAll` / `getStrResponse` / `initUrl`。
4. **安全边界维持不退让**：`java.importScript` 仅放行 `http(s)` 地址并加有界 LRU 缓存，拒绝本地路径；`absUrl` 的多值换行拒收闸保持不动，仅在请求组装层剥除模板自身排版换行；客户端包与 `shared/wire.ts` 维持零 Node / 引擎依赖。

## 被否方案

- **继续在单文件大 switch 中堆叠兼容补丁**：耦合持续膨胀、难以单测且重复实现 AES/DES 逻辑，已否决。
- **直接复刻外部应用全局可变状态或打开本地文件读取**：会破坏 `ADR-0004` 沙箱边界与 `AGENTS.md` 数据外泄禁令，已否决。
- **对繁简转换采用手工截断字表而非标准 OpenCC 词库**：词汇覆盖残缺且词组转换失真；`opencc-js` 仅在 Node 引擎半惰性初始化，不进浏览器包。

## 代价与重开条件

- 引入 `opencc-js` 作为 Node 侧运行依赖，带来首次调用繁简转换时的词典初始化开销（未调用该接口的源零开销）。
- 若未来需支持非对称签名族或客户端本地字体反混淆，须另立 ADR 单独评估密钥与字体解析边界。

锚点：`src/engine/compiler.ts`（`RuleCompiler`）；`src/engine/evaluator.ts`（`RuleEvaluator` / `EvaluationSession` / `SegmentRegistry`）；`src/engine/jsonpath.ts`（`JsonPathEngine` / `FilterParser`）；`src/engine/crypto.ts`（`SymmetricCryptoEngine`）；`src/engine/js-compiler.ts`（`ScriptCompiler` / `rewriteRhinoParamShadowLet`）；`src/engine/chinese-convert.ts`（`ChineseConverter` / `defaultChineseConverter`）；`src/engine/js-sandbox.ts`（`SandboxExecutor` / `wrapJsonResult`）；`src/engine/js-protocol.ts`；`src/engine/host-surface-pkg.ts`；`src/services/http/webview.ts`；`tests/engine/oop-core.test.ts`；`tests/engine/crypto.test.ts`；`tests/engine/chinese-convert.test.ts`；`ADR-0025`。
