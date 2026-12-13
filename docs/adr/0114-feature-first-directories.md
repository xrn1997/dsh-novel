# 目录按特性重排：client 按特性归堆、services 按子域归堆、测试镜像源码

Status: accepted

浏览器半的 `packages/client/src/` 平铺（应用管线、阅读引擎、摸鱼、书架、搜索、书源与设置页混在一起），`views/` 又是一层平铺；Node 半的 `packages/server/src/services/` 同样平铺。摸鱼一个特性就散在四个目录里（`client/`、`views/`、`styles/`、`copy/`）。目录不再表达「这个文件属于谁」，新人只能按文件名猜；加一个特性要先想放哪儿，而不是先想它属于谁。决定：按特性重排，目录表达归堆，不新增层。

## 决定

1. **client 按特性**：`packages/client/src/<特性>/`——`app/`（应用管线与会话外壳）、`reader/`、`moyu/`、`shelf/`、`sources/`（书源与设置页）、`search/`、`tts/`、`ui/`（视图原语）；特性内的视图住 `views/`。跨特性资产（`copy/`、`styles/`、样式聚合 `styles.tsx`）与入口 `index.tsx` 留在顶层。
2. **services 按子域**：`http/`、`sources/`、`reading/`、`local/`、`cache/`、`tts/`、`jobs/`；`bridge.ts` / `engine-fetch.ts` / `types.ts` 是跨域胶水，留顶层；`epub/` 本来就在子目录。
3. **测试镜像源码**：`tests/client/<特性>/`、`tests/server/services/<子域>/`、`tests/shared/`。跨特性资产与整树守卫留在根上——`copy*` / `locale-render`、`theme-tokens`、`layering`、`ui-system`、`host-*-guard`、`panel-registration`、`smoke`、`logic`、`wiring-harness` 与 `wiring-{search,settings,shelf}`（`wiring-reader` 归 `reader/` 特性：测的是阅读器接线，不是整树装配）；services 侧 `bridge`、`defaults`、`entry-assembly-seam`、`probe-status-single-writer` 钉的是跨域胶水与单写者。判据：被测模块属于哪个特性就进哪个目录，只有真跨特性或整树装配的才留根。
4. **目录不增层**：`eslint.config.ts` 的 `boundaries/elements` 按 `src/` 一级目录分层，这一条不变；重排只改归堆，不改依赖方向。
5. **旧再导出桶删除**：client 那层再导出桶的用途是「老 import 还能用」，平铺的 views 目录没了它就没有存在理由；消费方（全是 `import type`）改指 `packages/shared/src/wire.ts`。

## 边界

- 只搬文件与路径锚点：不改行为、不改公开面（`packages/plugin/src/index.ts`、`packages/client/src/index.tsx`、`shared/wire.ts` 路径不变），不改打包产物形状（`lib/` 仍是那两个入口）。
- 文档与注释里点名的路径同批改（`docs/adr/**`、`AGENTS.md`、`ARCHITECTURE.md`、`README.md`「界面」、代码注释），改完 grep 一遍引用。
- 巨型文件的拆分（`views/MoyuStage` 拆舞台 / 输入卡 / 文件坞、`styles/moyu` 拆分段）是**另一件事**：那动的是行为边界，搬家不夹带它；拆分另开篇目（`ADR-0124` 是第一步）。

## 被否方案

- **维持现状、只靠命名前缀分组**：文件名前缀已经互相打架（`client` / `reader` / `moyu` 之外还有 `store`、`util`、`app` 无前缀），前缀越长越像临时约定。
- **按「层」再切（`client/{views,stores,services}`）**：浏览器半里层没有方向约束（`client` 对 `api/services` 本来就不许够），再分层只会让「一个特性的四件套」继续散开。
- **一次连巨人文件一起拆**：搬家是机械的、可用测试兜住；拆文件在改行为边界，混在一批里出事无法定位。

## 后果

- 文件换路径、import 与文档锚点同批改（不留半搬状态）；`git log --follow` 仍能追单个文件。
- 旧路径不再可用：仓外没有消费者（插件只发布 `lib/`），仓内一次性改净。
- 巨型文件（`moyu/views/MoyuStage.tsx`、`styles/moyu.ts` 等）仍在——本裁决只解决「归堆」，拆它们另开一批。
- 守护：`pnpm test`（`layering` 方向门）与 `pnpm typecheck`；路径引用一致性靠评审（原 `docs-liveness` 门已退役）。

锚点：`packages/client/src/index.tsx`（入口不动）；`packages/client/src/{app,reader,moyu,shelf,sources,search,tts,ui}` 特性目录；`packages/server/src/services/{http,sources,reading,local,cache,tts,jobs}`；`tests/client` / `tests/server/services` 的镜像目录；`eslint.config.ts` 的 `boundaries/elements`（层定义不变）；`ARCHITECTURE.md` §2 / §3（目录形状的现行描述）。
