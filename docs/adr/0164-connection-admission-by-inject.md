# 准入面句柄为什么经注入子作用域取：裸读在新宿主上调解 `admit` 会抛

Status: accepted

`/novel-api` 的身份门用 `connection.admit` 判 owner；宿主把 `connection` 的关联服务 `connection.authentication` 挡在注入门禁后，没注入这两个名字就调解 `admit` 会抛「without inject」，身份门整面 503。决定：主路径经 `ctx.inject(['connection', 'connection.authentication'])` 取句柄，裸读只作旧宿主 / 没挂认证服务组合的后备。

## 背景

宿主的 Context 属性访问走 traceable 代理：调用方 fiber 的 inject map 决定能否调解服务内部的关联读。准入面 `admit` 内部读 `this.authentication`；本仓在 HTTP handler 里调它（每次请求），handler 的 fiber 没注入关联服务，于是调解时抛「cannot get property "connection.authentication" without inject」。

旧宿主没有这层门禁，或组合里本就没挂认证服务；裸读在这两种组合下仍有效，所以不能把裸读删掉。

## 决定

1. 按名**可选注入** `connection` 与 `connection.authentication`：回调里取 connection 句柄存进组合根的变量，effect 清理时置空。依赖缺席只挂起，不阻塞插件挂载。
2. 每次用时读该变量，不缓存请求级判定——服务晚挂、换实例、卸装都跟着变。
3. 注入面未落地或取不到 connection 时退回裸读 `ctx.get('connection')`（旧宿主 / 没挂认证服务的组合）。
4. 身份判据与错误 → 状态码不变（`ADR-0103` 决定2、3）。

## 边界

- 不把这两个名字写进静态 `inject`：没挂这些服务的组合会让整个插件拒绝挂载；可选注入的挂起语义正是为此。
- 不在 handler 里 catch「without inject」再按 503 发：那是可修的接线错，不是故障语义。
- 来源 fence、路由声明与 README 的 curl / 健康检查承诺不变。

## 被否方案

- **继续裸读 `ctx.get('connection')`，`admit` 抛错按 503**：新宿主上身份门恒 503，整面不可用；把部署错当成运行故障。
- **静态 `inject: ['connection', 'connection.authentication']`**：缺服务的宿主（旧宿主没有这层）整插件拒绝挂载。
- **只注入 `connection`**：`admit` 内部的关联读仍缺 `connection.authentication`，一样抛。

## 后果

- 新宿主上身份门接上：带凭据只放 owner，无凭据按本机调用。
- 服务晚到 / 换实例 / 卸装随注入生命周期重算；注入面消失后回到裸读。
- 组合根多一个按生命周期维护的句柄变量；身份判据仍然只有一份。

锚点：`src/index.ts` 的 `connectionOf` / `bareConnectionOf` / `identityVerdict`；`tests/index.test.ts` 的身份门用例；`docs/architecture.md` §4「调用者身份」；`ADR-0103`。