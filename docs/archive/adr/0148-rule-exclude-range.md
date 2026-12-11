# 方括号区间排除收进 `ExcludeSpec`：区间条目与取位共用同一个 range 口径，越界钳边界

Status: accepted

`!` 排除此前只收整数数组，方括号里的区间条目（`[!a:b]` / `[!a:b:c]`）认不出、整串退回隐式 CSS，写这种规则的链整条失效；现在排除条目扩成「整数保持 `number`、区间收 `{kind:'range'}`」的联合类型，区间与位置取位共用同一个闭区间口径。

## 决定

1. **整数条目保持 `number`**：既有冻结用例（`d-exclude-colon` 的 `exclude:[0,-1]`）与既有解析产物一字不改；新增区间条目用 `{ kind: 'range'; from; to; step? }` 形状，不把整数也包一层对象。排除条目因此是 `ExcludeSpec = number | { kind:'range'; … }`——两种条目语义不同（单点 vs 闭区间），不该挤进同一个形状再靠字段分叉。
2. **区间与取位是同一个 range 口径**：排除的区间条目复用取位单点（`rangePositions`），闭区间、负数从尾数、`step` 缺省按方向、端点越界**钳到边界**。排除不是定位（它不产出 Miss），但也不另立第二套区间语义——同一串在两处给两种读法是第二份判据。
3. **字母形态 `[!a:b]` 不修**：它不是索引语法（现网书源语料与 legado 格式约定均无此形态），认不出时照旧退回常规识别、整串落隐式 CSS。这一条与「认不出就炸」不冲突：退回的是既有识别路径，不是静默近似。
4. **显式负 `step` 属已知近似**：显式负 `step` 的区间排除未取额外真源样本对拍（仅按规格约定处理）；现库零需求，不为零需求形态扩大风险。

## 边界

- 不动 `!` 的点号/冒号形态（`!0:2:-1` 是三个独立整数位置）：冒号在那里是索引分隔符，不是区间符，与方括号区间的读法不同源。
- 不改 `reducePicked` 的三态（zero / excluded / oob）：排除把结果清空仍归 `excluded`，不新增第四态。
- 区间越界**钳到边界**是排除侧唯一的越界口径；整数条目越界仍静默忽略（既有口径，见「代价」）。
- `@css:` 显式形态不含区间排除：`[!a:b]` 只在方括号后缀位识别，`@css:` 串整段交给 CSS 选择器求值，不在此列。

## 代价

- **两套越界口径合流处有一处不对称**：`[!9]` 静默忽略、`[!9:9]` 在短表上删末位。这是「整数既有口径不动」与「区间复用取位口径」两条裁决的交点，收益是排除与取位只有一份 range 判据；若统一成一种，要么把既有整数读数改掉（破坏冻结对拍），要么让区间排除另立一套钳位语义（第二份判据）。
- **`RULE_VERSION` 抬到 2**：解析产物形状变了（`Segment.exclude` 的元素类型），旧缓存整代失效——宁可全量重算，也不把旧产物喂给新代码。

## 被否方案

- **只收整数、把区间形态登记为「不适用」**：需求面确实为零，但缺口不是「不做」而是「做了却读错」——字母形态退回 CSS 尚可解释，数字区间退回 CSS 会把整串当选择器、静默零命中，违反「认不出就炸」的精神；补上一个与取位同口径的区间条目成本很小。
- **把区间展开成 `number[]` 落盘**：展开后 IR 丢掉「闭区间」语义（`[!1:3]` 与 `[!1,2,3]` 不可区分），`lower` 的深等对拍也无法表达；排除条目应像位置索引一样保留区间形状。

锚点：`src/engine/types.ts` 的 `ExcludeSpec`；`src/engine/select.ts` 的 `applyExclude` / `rangePositions` / `positionsOfExclude`；`src/engine/rule-lexeme.ts` 与 `src/engine/rule/semantic.ts` 的 `splitBracketSuffix`；`src/engine/rule/ir.ts` 的 `ExcludeSpecIR` / `excludeIrOf`；`src/engine/rule/lowering.ts` 的 `lowerExclude`；`tests/engine/reduce.test.ts` 的「区间排除」；`tests/engine/rule-conformance/cases.ts` 的 `d-exclude-bracket-range`；`tests/legado-coverage/matrix.ts` 的 `a-exclude-range`；`ADR-0145`。
