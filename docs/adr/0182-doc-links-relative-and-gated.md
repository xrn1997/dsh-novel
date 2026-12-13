# 文档互引写相对路径，链接的存在性、大小写与自指绝对地址由门守

Status: accepted

`ADR-0179` 把文档一致性交给评审，只留可机械判定的结构门；而 `README.md` 里的仓内文档互引一直写成 `github.com/.../blob/main` 绝对地址，读者在 tag、旧版本页与 fork 上会被送回 main。决定：仓内互引一律写文件相对路径，服务页才用绝对地址；目标是否存在、大小写是否一致、有没有把本仓文件写成 `blob` / `tree` / `raw` 绝对地址，由 `tests/doc-links.test.ts` 守。

## 决定

1. **相对路径是唯一写法**：链接按包含它的文件解析，所以同一份 README 在 main、tag、fork 与旧版本页上都指向读者当下看到的那一棵树。服务页（徽章、Actions、npm、Issues）与站外地址仍用绝对 URL，它们没有相对基准。
2. **门只判机械可判的那一半**：目标缺失、指向目录、仓根绝对路径、解析到仓库之外、逐段大小写不一致，以及自指 `blob` / `tree` / `raw` 地址判红；围栏代码与行内代码里的写法是示例，跳过。链接文字、锚点是否存在、站外页面可用性都不判。
3. **仓库地址从发布清单派生**：仓根 `package.json` 是 private workspace、没有 `repository`，自指判据取 `packages/plugin/package.json` 的 `repository.url`；取不到就抛，不让自指判据静默全过。
4. **负例与真仓同跑**：临时目录里分别造出缺失、大小写、目录、仓根、自指，以及应放行的相对链接、服务页、站外地址、锚点、行内代码与围栏；正则失配时「真仓零违例」不会冒充通过。

## 边界

- 门不保证 npm 页面上的可点性：npm 是否把 README 的相对链接改写到仓库由它自己决定，本仓不为那个渲染面维护第二份 README；安装主路径是 Release tarball 与 GitHub。
- 生成物按路径排除：`packages/plugin/README.md` 由 `prepack` 从仓根 README 复制，`tests/replay/report.md` 由 `test:compat` 覆盖写，内容归各自的生成者。
- 机械化只到**链接**这一层：正文里点名、但没写成链接的仓内路径仍按 `ADR-0179` 由写作者与评审核对。

## 被否方案

- **继续写 `blob/main` 绝对地址**：读者在 tag、旧版本页与 fork 上被送到 main，看到与手上版本不符的文档；旧版本页的链接还会随 main 持续漂移。
- **只改 README、不设门**：写错一次没人发现，下一次新增文档又长回绝对地址。
- **在 `prepack` 里把相对链接改写成绝对地址**：等于为 npm 渲染面维护第二份 README，还把「读者在哪个 ref」交给发布脚本猜。
- **把门做成 `scripts/` 脚本并接进 `gates`**：本仓的横切门住 `tests/` 根（`doc-budget` / `packaging`），做成脚本要另带一套断言与退出码；vitest 里真假两例同文件，负例不靠人记得跑。

锚点：`tests/doc-links.test.ts`；`AGENTS.md` 的「文档与 ADR」；`packages/plugin/package.json` 的 `repository.url`；`tests/doc-budget.test.ts`；`ADR-0179`。
