/** wire 的唯一入口：值形状住 `wire-values*.ts`，路由 / query 住 `wire-routes.ts`，写路由 body 住 `wire-body-*.ts`。
 *  本文件与全部子模块都不得引外部运行时依赖（`ADR-0175`、`eslint.config.ts` 的 `boundaries/dependencies`）。
 */
export * from './wire-values.js'
export * from './wire-routes.js'
export * from './wire-body-shape.js'
export * from './wire-bodies.js'
