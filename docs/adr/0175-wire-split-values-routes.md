# wire 契约拆成值形状、路由与 body 三段，纯度门收窄为「wire 家族零外部运行时依赖」

Status: accepted

`shared/wire.ts` 到 1,983 行，类型、路由字面量、body 构造器与读口混在一处；但仓规要求它「零运行时依赖」，直接拆分会被纯度门拦下。决定：值形状住 `wire-values*.ts`，路由 / query 住 `wire-routes.ts`，body 形状与构造器住 `wire-body-shape.ts` / `wire-bodies.ts`，Node 半的读口单独住 `body-readers.ts`（不进 barrel）；`wire.ts` 只做 barrel；纯度门从「wire.ts 零值 import」收窄为「wire 家族只许本目录 `wire-*.js` 互引，外部值依赖仍为零」。

## 背景

`wire.ts` 是 Node 半与浏览器半的共同契约（两半都直接 import 它），值形状、`SEG` / `ROUTES`、`BODY` / `bodies` / `readBodies`、`queries` 全在一个文件。浏览器 bundle 会把它 inline 进去，所以纯度门禁的是「别把 cookies / undici 之类的值边带进浏览器半」；它并不关心契约内部是否分成多个纯模块。

同时，类型里有一部分依赖运行时常量（`ShelfMetaField = keyof typeof SHELF_META`、`pickShelfMeta` 被 body 构造器用），所以「类型一段、运行期一段」的切法会把 `SHELF_META` 留在运行期、类型模块反向 import，反而制造值环。

## 决定

1. **按「值形状 / 路由与 body」切**：`wire-values*.ts` 收身份与状态枚举、书目 / 阅读 / 听书 / EPUB 等全部类型与 `SHELF_META` / `pickShelfMeta`；`wire-routes.ts` 收 `NOVEL_API_PREFIX` / `SEG` / `ROUTES` / `paramOps` / `queries`；`wire-body-shape.ts` 收 `BODY` 与 body 类型；`wire-bodies.ts` 收写路由的 body 构造器。
2. **barrel 唯一入口**：`wire.ts` 只 `export *` 四个子模块；两半仍只 import `shared/wire.js`，不新增第二入口。`body-readers.ts` 是 Node 半专属读口，不进 barrel。
3. **纯度门收窄**：`eslint.config.ts` 的 boundaries 规则对 `packages/shared/src/wire.ts` 及同目录其它 `wire-*` 模块的运行时边只放行同目录模块，外部 specifier 一律红；整图值环与动态 import 白名单仍由 `tests/boundaries.test.ts` 把。
4. **读口用 `zod` 但不进浏览器半**：`body-readers.ts` 是 `readBodies.x(bodies.x(v))` 的成对读口，只被 `packages/server/src/api/dispatch.ts` import；`zod` 因此在 Node 半，不会 inline 进 client bundle。wire 值形状模块仍保持零外部运行时依赖。
5. **文档同批**：`AGENTS.md` 与 `ARCHITECTURE.md` 的「零运行时依赖」写成「零外部运行时依赖」，并点名 barrel 与读口的分工。

## 边界

- 不新增跨包 / 跨目录入口；客户端仍只认 `shared/wire.js`。
- 子模块之间不得反向依赖外部运行时模块；`wire-values.ts` 不 import `wire-routes.ts`。
- 不改变任何路由名、值形状、body 构造器或读口的语义；`tests/server/api/routes.test.ts` 与 wire 构造器测试是回归门。

## 被否方案

- **保持单文件**：继续越过 1,200 行红线，且类型与路由无法独立演进。
- **类型 / 运行期二分**：类型依赖 `SHELF_META` 等运行时常量，拆完会出现类型模块反向值 import，制造新环。
- **放宽纯度门到「wire.ts 可引任意本地模块」**：会把 `./cookies.js` 这类外部语义也放进来；只放行 `wire-*` 家族更窄也更可审计。
- **把 `readBodies` 也放进 barrel**：`zod` 会随 barrel 被浏览器半解析到；读口只能留在 Node 半的独立模块。

锚点：`packages/shared/src/wire.ts` / `wire-values.ts` / `wire-routes.ts` / `wire-body-shape.ts` / `wire-bodies.ts` / `body-readers.ts`；`eslint.config.ts` 的 boundaries 规则；`tests/boundaries.test.ts`；`tests/server/api/routes.test.ts`；`ADR-0051`。