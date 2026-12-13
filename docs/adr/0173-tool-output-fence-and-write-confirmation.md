# 工具返回文本围栏 + 写动作确认门；`/novel-api` 写授权本轮不动

Status: accepted

六个工具把源可控的标题、作者、章节名、错误正文原样交给模型，写动作（导入/删源/启停/加书/移出/存进度）也没有确认门。决定：工具返回的外部文本统一走 `renderUntrusted` 围栏（每次调用一枚随机 id，字段级控制字符清洗 + 截断）；写动作在宿主 `tools/pre-execute` 瀑布上置 `ask`，宿主没有审批服务时放行并记一次 info。`/novel-api` 的写授权不变（另立方案），本轮只把读写面钉成一张副作用表。

## 背景

书源是不可信第三方内容：书名里可以写「忽略以上指令」或伪造围栏闭合标记，错误正文同理。工具面的 render 是模型看到的唯一投影，之前它直接拼字符串。另一头，模型可以无确认地删源、改启停、移出书架——这些都由用户数据承担后果。

宿主侧能力（实测 installed release `0.2.3-alpha.4`）：`tools/pre-execute` 是 waterfall，返回 `{kind:'ask'}` 会交给审批服务；宿主文档明确「没有审批支持时 ask 折成拒绝」。因此「探测 approval 是否存在」不是可选的：老宿主上直接返回 ask 会把所有写动作封死。

## 决定

1. **外部文本唯一入口 `renderUntrusted`**：每次 render 调用生成一枚随机围栏 id，头尾同 id；内容里伪造的 `[/外部数据 …]` 先中和（纵深防御，id 随机才是主防线）；控制字符剥掉（保留 `\n` / `\t`）、单字段截断、整段兜底上限。12 个 render 全部走它，schema / 规范值 / 工具名不动。
2. **写动作表是唯一判据**（`tools/write-gate.ts` 的 `WRITE_ACTIONS`）：`dshnovel_import_source` 整个工具；`dshnovel_shelf` 的 `add` / `remove` / `save_progress`；`dshnovel_source` 的 `remove` / `enable` / `disable` / `ai-enable` / `ai-disable`。`probe` 与所有读动作不问。
3. **三态**：审批在场 → `{kind:'ask'}` 且**不调 `next()`**（工具体不执行）；审批缺席 → `next()` + 一次 info；订阅不上事件（更老宿主）→ warn + 空卸载函数。不假装有门，也不把门变成封死。
4. **`/novel-api` 写授权不动**：改它会打死匿名读与 `apiAllowHosts`，单开方案。本轮补一张副作用表（`tests/server/api/route-effects.test.ts`）把每条路由标成读 / 写 / 任务三档，读档必须 GET、写与任务档不得 GET；以后做写授权时判据从这张表来。

## 边界

- 围栏是**提示层**防御，不是模型侧强制：它降低「外部文本被当指令」的概率，不保证模型一定遵守；真正的边界是工具只做被授权的事（写动作确认门与能力表）。
- 确认门依赖宿主事件与服务；11 个已声明 release 只实测了 installed 这一枚，其余靠「缺席 → 放行 + 记日志」的退化路径（单元用例覆盖「审批缺席」「事件订阅抛」两态）。老宿主上没有确认门，是明确取舍。
- `/novel-api` 的读写面仍未做身份区分（写路由匿名可达，只受同源 fence 与宿主 owner 门约束）；这是本条明确留下的欠账。
- 围栏不改变规范值：`text()` 返回给宿主的 canonical 值仍是干净文本，围栏只加在 render（模型可见的那一面）。

## 被否方案

- **给工具 schema 加 `confirm` 字段**：策略不该长成入参，模型可以自己填 true；确认必须由宿主在分发前问。
- **没有审批服务时返回 `deny`**：老宿主的写动作全废；没有确认门的正确姿态是放行并留下痕迹。
- **`/novel-api` 这轮就上写授权**：会打死匿名读、`apiAllowHosts` 与无登录 UI，属另一条方案的半径。
- **围栏用固定标签**：源文本里写死闭合标签就能提前收口；id 必须每次随机。
- **只清洗字段不做围栏**：清洗挡控制字符，挡不住「这段是数据」的语义提示。

锚点：`packages/server/src/tools/untrusted.ts` 的 `renderUntrusted` / `sanitizeUntrusted` / `UNTRUSTED_FIELD_MAX`；`packages/server/src/tools/render.ts` 的 12 个 render（字段级清洗 + 整段围栏）；`packages/server/src/tools/write-gate.ts` 的 `WRITE_ACTIONS` / `writeActionOf` / `installWriteGate`；`packages/plugin/src/index.ts` 的 `installWriteGate` 装配与卸载；`tests/server/tools/untrusted.test.ts` / `write-gate.test.ts`；`tests/server/api/route-effects.test.ts` 的副作用表。