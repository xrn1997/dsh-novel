# wire 契约拆成值形状与路由/body 两段，纯度门收窄为「wire 家族零外部运行时依赖」

Status: accepted

`shared/wire.ts` 到 1,983 行，类型、路由字面量、body 构造器与读口混在一处；但仓规要求它「零运行时依赖」，直接拆分会被纯度门拦下。决定：值形状住 `wire-values.ts`，路由/query/body 住 `wire-routes.ts`，`wire.ts` 只做 barrel；纯度门从「wire.ts 零值 import」收窄为「wire 家族只许本目录 `wire-*.js` 互引，外部值依赖仍为零」。

## 背景

`wire.ts` 是 Node 半与浏览器半的共同契约（两半都直接 import 它），值形状、`SEG`/`ROUTES`、`BODY`/`bodies`/`readBodies`、`queries` 全在一个文件。浏览器 bundle 会把它 inline 进去，所以纯度门禁的是「别把 cookies / undici 之类的值边带进浏览器半」；它并不关心契约内部是否分成多个纯模块。

同时，类型里有一部分依赖运行时常量（`ShelfMetaField = keyof typeof SHELF_META`、`pickShelfMeta` 被 body 构造器用），所以「类型一段、运行期一段」的切法会把 `SHELF_META` 留在运行期、类型模块反向 import，反而制造值环。

## 决定

1. **按「值形状 / 路由与 body」切**：`wire-values.ts` 收身份与状态枚举、书目/阅读/听书/EPUB 等全部类型与 `SHELF_META` / `pickShelfMeta`；`wire-routes.ts` 收 `NOVEL_API_PREFIX` / `SEG` / `ROUTES` / `paramOps` / `queries` / `BODY` / `bodies` / `readBodies`。
2. **barrel 唯一入口**：`wire.ts` 只 `export *` 两个子模块；两半仍只 import `shared/wire.js`，不新增第二入口。
3. **纯度门收窄**：`tests/layering.test.ts` 对 `src/shared/wire.ts` 及同目录其它 `wire-` 前缀模块的运行时边只放行同目录模块，外部 specifier 一律红；负控仍覆盖 `./cookies.js`。
4. **文档同批**：`AGENTS.md` 与 `CONTEXT.md` 的「零运行时依赖」改成「零外部运行时依赖」；`docs/architecture.md` §4 的路由主人行点名两个子模块。

## 边界

- 不新增跨包 / 跨目录入口；客户端仍只认 `shared/wire.js`。
- 子模块之间不得反向依赖外部运行时模块；`wire-values.ts` 不 import `wire-routes.ts`。
- 不改变任何路由名、值形状、body 构造器或读口的语义；`tests/api/routes.test.ts` 与 wire 构造器测试是回归门。

## 被否方案

- **保持单文件**：继续越过 1,200 行红线，且类型与路由无法独立演进。
- **类型 / 运行期二分**：类型依赖 `SHELF_META` 等运行时常量，拆完会出现类型模块反向值 import，制造新环。
- **放宽纯度门到「wire.ts 可引任意本地模块」**：会把 `./cookies.js` 这类外部语义也放进来；只放行 `wire-*` 家族更窄也更可审计。

锚点：`src/shared/wire.ts` / `wire-values.ts` / `wire-routes.ts`；`tests/layering.test.ts` 的 wire 家族纯度门与负控；`tests/api/routes.test.ts`；`ADR-0051`。
