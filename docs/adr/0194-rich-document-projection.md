# 可重排文档只存一份图文正文，按需投影为文字

Status: accepted

Markdown、HTML 和 DOCX 入库时丢掉结构，阅读器便无法从段落还原表格、脚注和插图。沿用 ADR-0193 的按章字节索引，把这三种格式的正文区间改为受限图文树。所有版式、听书与文字出口以它为准。

## 决定

- 格式解析器各自识别标题、资源和引用，写出与 EPUB 同形的正文。只在章内导航的小标题不增加章数，脚注单独索引。阅读进度用原来的章号和章内比例，听书保留独立的播放单元序号。
- 在同一棵树上生成文字行、节点与播放单元的对应关系。表格、图片占位和换行都会影响段号。若每个视图各自提取文字，读者从某段起听就可能听到下一段。
- 调整时，支持导入 Markdown、HTML 和 DOCX 的插件版本尚未发布，因此直接修改这三种格式的章节索引，不迁移开发期间生成的纯文本副本。TXT 的字符索引、EPUB 的文档树和 PDF 的物理页规则不变。发布后改动章序或文字投影需要同时评估阅读位置和听书存档。

## 被否方案

- 为图文另存一份纯文本。修正结构后要同步失效文字、段落和位置映射，否则显示、导出和起听会读到不同内容。
- 保存原始标记交给各版式重新解析。首屏、资源访问与行序都取决于具体渲染器，切换版式无法保证段落对应。
- 每个小标题都独立成章。它会把篇内导航变成新章号，改变导出范围和连播边界。

锚点：`packages/server/src/services/local/rich-document.ts` 的 `RichDocument.finish`；`packages/server/src/services/local/documents.ts` 的 `LocalDocuments.rich`；`packages/shared/src/chapter-text.ts` 的 `richChapterLines` 与 `playUnitStartsByNode`；`tests/integration/local-documents-loop.test.ts` 的 `importAndReload`；ADR-0193。
