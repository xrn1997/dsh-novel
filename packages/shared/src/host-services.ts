import type { Context } from '@deepseek-ai/cordis'

/** 关联服务需要同时注入父服务和完整名称，属性访问仍用 scope.remote.xxx 等形式。
 *  旧宿主只认点号。两种拼法都能解析时，只让冒号分支挂载和清理，避免重复订阅或提前摘掉服务。
 *  在子作用域就绪时判定，插件启动时服务可能尚未注册。 */
export function injectAssociated(
  ctx: Context,
  key: `remote:${string}` | 'connection:authentication',
  attach: (scope: Context) => unknown,
): void {
  const parent = key.slice(0, key.indexOf(':'))
  ctx.inject([parent, key], attach)
  ctx.inject([parent, key.replace(':', '.')], (scope) => {
    if ('get' in scope && scope.get(key) !== undefined) return
    return attach(scope)
  })
}
