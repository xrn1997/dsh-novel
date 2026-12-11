# 宿主契约类型只借不依赖：type-only 进 devDependencies，不借用非扩展点增强

Status: accepted

与宿主的关系原裁过「宿主类型面一律本地窄镜像，不装宿主类型包、不给已安装宿主包做 `declare module` 增强」（`ADR-0020` 决定④）。但摸鱼工作区会话草稿需要对接宿主工作区、会话与输入管线契约：纯窄镜像等于把宿主接口逐格手抄，宿主改形状时编译器不报，只剩运行时才发现。决定：**值依赖仍一条都不许**；契约类型可以 `import type` 借（devDependencies 精确钉编译所依的那一代），`declare module` 只允许在包主官宣了 consumer 扩展点时才使用。

## 决定

1. **值依赖不变**：client 运行时 import 只来自平台模块表（`react` 两条）；宿主包只许 `import type`，编译期擦除，进不了产物。
2. **类型包进 devDependencies 并与 `dsh-tools` 同号**：类型面与编译所依同一代宿主；不进 `dependencies`（运行时不需要）、不进 `peerDependencies`（不能拿只用来编类型的包逼用户安装）。
3. **机器门**：`tests/packaging.test.ts` 词法扫 `src`，拦具名 / 动态 / 裸副作用三类值 import，并钉 devDeps 同号；`tsdown` 的纯度门仍只放行平台模块表。
4. **类型不等于运行时有**：可选宿主服务一律走 `ctx.get` 读（现行家是根 `AGENTS.md` 的纯度门硬约束），缺席就降级，不靠 tsc 假绿。
5. **`declare module` 守则**：只有包主在源码里写明 consumer 扩展点位置时才准登记；不为普通契约补格。
6. **没有类型包的面继续窄镜像**：`pluginNavigation` 之类的结构化窄口照旧本地声明，不为此加包。

## 边界

- 不引入宿主值依赖、不改平台模块表、不把宿主包放进 peer。
- 类型只借只保证「按当版契约编得过」；旧代宿主上那些服务是否存在仍未验证——可选服务一律可选读（`ctx.get`），缺席就降级。
- 覆盖范围：本篇同时收窄 `ADR-0020` 决定④的类型面与 `ADR-0067` 标题面的「不引宿主 client 包」（收窄为「不引值」）；`ADR-0020` 的 ①工具名前缀 ②peer 区间 ③编译所依与实测两层 ⑤Node 半硬 inject 与双启用守卫不变，`ADR-0067` 的其余决定也不变。

## 被否方案

- **继续纯本地窄镜像**：每格手抄宿主形状，宿主改形状时编译期无告警；假体与真实契约之间只剩测试碰运气。
- **把宿主包放进 dependencies 或 peer**：安装闸被宿主包闸取代，用户要为一批只编类型的东西买单。
- **用 `any` / 宽断言糊过去**：等于关掉漂移告警。

## 后果

- 宿主契约包进 devDependencies（名单与同号断言住 `tests/packaging.test.ts`），跟版时一起抬。
- 打包后的 `lib/index.d.ts` / `lib/client.d.ts` 会带这些 import；公开类型入口不引用它们，但遍历声明的工具要能解析这几个包。
- `ADR-0067` 的「不 import 任何宿主 client 包」收窄为「不 import 值」：配置页仍零宿主包值依赖，平台模块表仍两条。

锚点：`package.json`（devDependencies）；`packages/client/src/moyu/host.ts` 的 `MoyuHostPort`；`tests/packaging.test.ts`；`tsdown.config.ts` 的 `PLATFORM_MODULES`；`ADR-0020`（决定④ 被本篇收窄）、`ADR-0067`、`ADR-0112`（取代 `ADR-0108`）。
