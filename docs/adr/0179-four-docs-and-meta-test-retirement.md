# 文档收敛为四份，文档元测试退役

Status: accepted

`ADR-0098` 把核心文档固定为十一份，并用 `tests/docs-liveness.test.ts` / `tests/context-terms.test.ts` 两件套机器门看守（已废称呼、中文小节名、职责边界、README 徽章投影与截图三方一致等）。这次单仓拆成 workspace 后，这套结构的维护成本压过了收益：十一份里有四份只是同一份事实的分层抄本，两件套门多数断言的是「文档与它自己的抄本一致」，而不是文档与代码一致；拆分还会让每份文档的路径表各腐烂一次。决定：**现行文档只留四份**——`README.md`（用户）、`ARCHITECTURE.md`（开发者）、`AGENTS.md`（AI 协作与门禁）、`CHANGELOG.md`（发布历史）；ADR 作为决策账本继续住 `docs/adr/`；`docs/DETAIL*.md` 与 `docs/preview*.svg` 是宿主插件详情页的插图资产，不是文档。文档一致性靠评审，结构性守卫由 `eslint.config.ts` 的 boundaries 规则与 `tests/boundaries.test.ts` 承担。

## 背景

`ADR-0098` 的十一份清单（`CONTEXT.md`、`docs/AGENTS.md`、`docs/architecture.md`、`docs/ui-spec.md`、`docs/development.md`、`CONTRIBUTING.md` 等）是为单包布局设计的：同一事实在根文档、`docs/` 与 `docs/agents/` 之间分层，机器门负责防止称呼与小节漂移。拆成 `packages/*` 后，路径、命令与包名每搬一次就要同步多份投影；而机器门本身也是元测试——它们只验文档文本的形状，验不了「这份文档是否还值得存在」。继续维护两份文档门等于用测试给抄本续命。

## 决定

1. **四份现行文档**：`README.md`、`ARCHITECTURE.md`、`AGENTS.md`、`CHANGELOG.md`；其余文档（`CONTEXT.md`、`CONTRIBUTING.md`、`docs/AGENTS.md`、`docs/architecture.md`、`docs/development.md`、`docs/ui-spec.md`、`docs/agents/*`）删除，内容并入这四份或 ADR。
2. **ADR 仍是决策账本**：`docs/adr/` 的编号表是唯一索引；ADR 记决策当时的位置，路径搬走不回改，现行路径以 `ARCHITECTURE.md` / `AGENTS.md` 与代码为准。
3. **插件详情页资产不升格为文档**：`packages/plugin/docs/DETAIL*.md` 与 `preview*.svg` 只由 locale 的 `meta.detail` 点名，不是事实源。
4. **文档元测试退役**：`docs-liveness` / `context-terms` / `doc-corpus` / `copy-guard` 不再存在；文档一致性、称呼与锚点在评审里把。替代门只覆盖可机械判定的结构：`eslint.config.ts` 的 boundaries 规则（分层方向、wire 纯度、前端方向表）与 `tests/boundaries.test.ts`（值环、动态 import 白名单）。
5. **现行文档的路径必须真实存在**：四份文档与 `ADR-FORMAT.md` 里点名的仓内路径由写作者与评审核对；ADR 正文与锚点是历史坐标，例外见 `ADR-FORMAT.md` 的拆包条款。

## 边界

- 不设 `specs/`、`docs/agents/` 或第二份界面规格；界面状态与层级写进 `README.md` 的「界面」一节，像素与断点的唯一定义仍在 `packages/client/src/styles/` 与 `tests/browser/`。
- 不为文档新建文本元测试；可机械判定的结构（边界、纯度、值环）继续由 ESLint 与 `tests/boundaries.test.ts` 把。
- 四份文档的职责边界保持：README 讲用户怎么用，ARCHITECTURE 讲模块关系与数据流，AGENTS 讲怎么构建/验/提交，CHANGELOG 讲每个版本改了什么。

## 被否方案

- **保留十一份 + 两件套文档门**：拆包后每份都要同步一次路径投影，门的断言仍只验文本形状，维护成本没有上限。
- **只删 `docs/agents/` 保留其余**：`CONTEXT.md` / `docs/AGENTS.md` / `docs/architecture.md` 与四份文档大量重叠，保留任何一份都会长出第二份抄本。
- **把文档门改成 AST 级**：只能判形状，判不了内容是否过时；与「一条事实只住一个家」相悖。
- **为文档治理再开一套独立流程**：文档不是独立系统，治理规则留在 `ADR-FORMAT.md` 与评审即可。

锚点：`README.md`；`ARCHITECTURE.md`；`AGENTS.md`；`CHANGELOG.md`；`eslint.config.ts` 的 boundaries 规则；`tests/boundaries.test.ts`；`docs/adr/ADR-FORMAT.md`。