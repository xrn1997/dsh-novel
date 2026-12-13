/**
 * `.css?inline` 的类型面：构建期由 `tsdown.config.ts` 的 `dsh-novel-css-inline` 插件
 * 转成 `export default "<styles>"`；vitest 侧由 Vite 原生处理。两处语义一致。
 */
declare module '*.css?inline' {
  const css: string
  export default css
}
