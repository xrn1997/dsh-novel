# EPUB 包层交出 by-path 视图与归档名册，import 不再重建

Status: accepted

`readEpubPackage` 交出 manifest map，却把归档名册与路径索引留在自己手里；`import.ts` 于是重建一份 path→item 索引、又写一遍「先声明者胜」，`enqueue` 还把与 `parseSpine` 相同的三段谓词再查一遍。决定：包层一次交出 by-path 视图与归档名册，「可读 XHTML」的判据只留一份。

## 决定

1. `EpubPackage` 增 `manifestByPath`（同一路径只认**先声明**的 id）与 `archiveNames`（归档里实际存在的条目名）；`readEpubPackage` 从 OPF 与归档一次建好。
2. `xhtmlRejectionOf(item, archiveNames)` 是可读 XHTML 的唯一判据：路径缺席与媒体类型不是 XHTML 两种理由分列，调用方各自映射后果。
3. `parseSpine`（声明级剪除）与 `import.enqueue`（引用级剪除）都走这条判据；`import` 不再重建索引或名册。
4. `pruneDeadTargets` 仍只查存在（导航的弱半径，`ADR-0061`），不升级成媒体类型检查。

## 边界

- 不改变 `parseSpine` 的剪除半径与导航剪除半径；只把判据与数据来源收成一份。
- 路径索引只认先声明者；spine 的接纳仍按 idref 各自判，两者不是同一个问题。
- 不把 `manifestByPath` 塞进 `manifest` Map 的键空间：id 身份与 path 身份必须分开。

## 被否方案

- **让 `import` 自己重建**：判据的第二份抄本；同一路径被两个 id 声明时，读面可能换一种媒体类型解释。
- **把 by-path 索引放进 `manifest`**：id 与 path 混用，调用方分不清身份，重复 id 的拒绝规则也会被绕过。
- **让 `pruneDeadTargets` 也走 `xhtmlRejectionOf`**：会把导航的「只查存在」升级成「还查媒体类型」，改变 `ADR-0061` 的弱半径。

## 后果

- `import.ts` 的链接、资源、封面与导航查询共用包层的同一份路径视图。
- `parseSpine` 与 `enqueue` 的拒绝理由由同一个 helper 给出，文案与后果仍各自拥有。
- 重复路径夹具只需断言包层视图；import 测试不再需要为「重建索引」单独造路径样本。

锚点：`src/services/epub/package.ts` 的 `EpubPackage.manifestByPath` / `archiveNames` / `xhtmlRejectionOf` / `parseSpine` / `pruneDeadTargets`；`src/services/epub/import.ts` 的 `enqueue` / `manifestByPath`；`tests/services/epub/epub-package.test.ts`；`tests/services/epub/epub-import.test.ts`；`ADR-0061` / `ADR-0063`。
