# 安装闸改由 engines.dsh 说，真机账本进私有命名空间

Status: accepted

宿主在 `engines.dsh` 存在时只认它、忽略 `@deepseek-ai/dsh-*` peer，而 `dsh.compatibility` 不是官方清单字段（`DshManifest` 只定义 `manifestVersion` / `bundle` / `profile` / `client`）。本仓把安装许可改到 `engines.dsh`，`@deepseek-ai/dsh-tools` 的 peer 保留为「宿主包要求 + 旧代次回退」，真机账本从 `dsh.compatibility.dshReleases` 迁到私有命名空间 `xrn1997.dshReleases`；理由是兼容窗口只能有一个官方家，实测记录不能冒充平台契约。

## 决定

1. **安装闸 = `engines.dsh`**：窗口 `>=0.2.2-rc.1 <0.4.0-0`，下界是窗口内最早的真机代次，天花板是下一条宿主线的起点（`<0.4.0` 在 `includePrerelease` 语义下挡不住 `0.4.0-alpha.1`）。宿主对窗口的判定口径与 `evaluatePluginCompatibility` 一致。
2. **peer 保留且同窗**：`@deepseek-ai/dsh-tools` 仍是运行期真实用到的宿主包（工具面类型与 `dsh-tools/pipeline` 动态入口），peer 区间与 `engines.dsh` 逐字相同。新宿主因 `engines.dsh` 存在而忽略 peer；不读 `engines.dsh` 的旧代次按 peer 回退，不会因为这次迁移放大支持面。
3. **真机账本进 `xrn1997.dshReleases`**：只写 `compatible`，只写真跑过的代次；它不是安装许可，宿主与市场都不读。
4. **公开 `dsh` 只放官方字段**：删掉 `dsh.compatibility`，也不再复制 `dsh.engines`；同一件事不开第二个家。
5. **投影跟着事实源走**：包形门、README「兼容性」与 Release 正文的「DSH 兼容窗口」都从 `engines.dsh` 投影，真机名单从 `xrn1997.dshReleases` 投影。

## 边界

- 旧代次宿主若不读 `engines.dsh`，peer 回退只判 `@deepseek-ai/dsh-tools`；不给其他 dsh 包补 peer 来「加强」闸门，那会把安装许可拆成多份。
- 账本不写窗口内没跑过的代次；README 与徽章仍只列账本里的代次，不把窗口当实测名单。
- `xrn1997` 是包私有命名空间，不构成平台契约；市场要读的是 `engines.dsh`。

## 后果

- dsh-market 的清单事实读 `engines.dsh`，市场卡片能显示窗口；`dsh.compatibility` 之前对它是隐形的。
- 包形门钉住窗口覆盖账本、下界/天花板语义、区间长度上限，以及 `dsh` 上不再出现 `compatibility` / `engines`。
- Release 正文与 README 的兼容窗口改为 `engines.dsh`；0.2.2-rc.1 起的旧代次仍可按同窗 peer 安装，窗口外宿主被 `engines.dsh` 拒绝。

## 被否掉的替代

- **只留 peer**：新宿主在 `engines.dsh` 缺失时逐条比对 dsh* peer，安装许可与实测账本会继续缠在 peer 上，市场也读不到窗口。
- **继续用 `dsh.compatibility`**：`dsh` 是平台声明面，塞入非官方字段会被读者误当契约；私有命名空间才放实测记录。
- **`dsh.engines.dsh` 再复制一份**：同一件事两个家，迟早写出两种结论。

锚点：`packages/plugin/package.json`（`engines.dsh` / `peerDependencies` / `xrn1997.dshReleases`）；`tests/packaging.test.ts`；`scripts/release-notes.ts`；`README.md`「兼容性」；`ADR-0020`。
