# 本地文档以页或章节索引同一份文字，PDF 原版按需渲染

Status: accepted

> 本文中的版本号指本地书元数据的 `schemaVersion` 字段。EPUB 的值为 `2`，PDF、Markdown、HTML 和 DOCX 的值为 `3`。

本地书加入 PDF、Markdown、HTML 和 DOCX。沿用一个架位、一份进度与现有的文字出口，新增 v3 文档索引。PDF 每页占一个章号，让原版、重排和没有文字层的扫描页共用位置。

## 决定

- 文件签名优先。PDF 签名进入 PDF 解析，ZIP 通过同一轮预检后从包内清单区分 EPUB 和 DOCX。容器失败不回退到 TXT。纯文本缺少可区分的签名，按明确的扩展名解释 Markdown 和 HTML，保留普通 TXT 中的字面标记。此处收窄 ADR-0014、ADR-0065 的分流范围，保留原有发布顺序和异常输入拒绝规则。
- 原件和一份按 UTF-8 字节索引的正文一起发布。按章只读一个区间，旧 TXT 字符偏移表与 EPUB v2 文档树继续由各自的读口处理。沿用 ADR-0086 的版本判定，不改写旧书。
- PDFium 在 Node 工作线程中读文字、按请求渲染有限尺寸的 PNG。浏览器只收到页图资源标识和文字，不运行原文脚本。页图和文字共用页序，单页无文字时显示原版。朗读、助手与导出只读文字层。
- 拒收名册新增三处。DOCX 缺少正文或类型清单，结构化文档没有可发布的正文索引，PDF 无法打开或生成页索引，这些都影响整份原件。可选书目损坏只回退到文件名，单页提取出错保留页码，图片和嵌入内容降级时写入导入说明。存储失败按服务错误处理。

## 被否方案

- 把 PDF 转成一本 TXT 和一本图片书。切换会丢失页码关联，扫描页还会造成章序漂移。
- 导入时把所有页转成位图。等待时间和磁盘占用随页数增加，即便只读文字也要先渲染整本。
- 直接嵌入上传的 PDF 或 HTML。宿主对文档脚本、外部资源和阅读进度将失去统一控制。

锚点：`packages/server/src/services/local/localbooks.ts` 的 `detectFormat`；`packages/server/src/services/local/local-meta.ts` 的 `decodeLocalMeta`；`packages/server/src/services/local/documents.ts` 的 `LocalDocuments`；`packages/server/src/services/local/pdf.ts` 的 `PdfPages`；`tests/integration/local-documents-loop.test.ts` 的 `importAndReload`；ADR-0014；ADR-0065；ADR-0086。
