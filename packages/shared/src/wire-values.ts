/** wire 的值形状与身份/状态枚举：按业务面拆成同目录 `wire-values-*` 模块，本文件只做 barrel。
 *  路由与 body 构造器住 `wire-routes.ts` / `wire-bodies.ts`；本家族不得引外部运行时依赖。 */
/**
 * 跨半 wire 契约：`/novel-api` 规范 JSON 的值形状、路由名与错误信封——Node 半与浏览器半的唯一真相。
 *
 * 两条硬约束：① 禁引任何运行时依赖（client 半把整个文件 inline 进 bundle，纯度门拦平台模块表外的值 import）；
 * ② type-only 依赖可引（构建期擦除）。
 *
 * 可空口径：wire 上空值字段一律 `| null`，不写 `?:`（JSON 里 null 是在场的值）；「可能整键缺席」的字段保持
 * `?:`，构造侧按需建键（`exactOptionalPropertyTypes` 不收 undefined 占位，理由见 `ADR-0053`）。
 * 工具面的缺键投影是其自身职责，与此口径不冲突。
 */

export * from './wire-values-source.js'
export * from './wire-values-search.js'
export * from './wire-values-shelf.js'
export * from './wire-values-tts.js'
export * from './wire-values-cast.js'
export * from './wire-values-content.js'
export * from './wire-values-receipts.js'
