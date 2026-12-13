# 大 TXT 导入的解码/切章/元数据写进 worker

Status: accepted

`LocalBooks.import` 对 100MB 级 TXT 在主线程同步做「解码 → 空字符/空白校验 → `splitChapters` → 写元数据」。实测导入期间事件循环最长停顿 **376ms**（100MB、27.7 万章的病态语料）。决定：**超过 4MB 的 TXT** 先把原文落盘，再把「读盘解码、校验、切章、序列化元数据、原子写 JSON」整段交给一次性 worker；主线程只拿 `{encoding, chapterCount}`。

## 背景

- TXT 的章节偏移表随正文规模线性增长，`text.split('\n')` 与逐行正则都在主线程，输入越大停顿越长。
- 两条看似更简单的路都实测失败：把 100MB `Buffer` 拷进 worker 仍要主线程复制；worker 回传 `chapters` 数组（27.7 万个对象）反序列化又要 **~400ms**。
- EPUB 路径已是流式包解析 + 按文档落盘，120MB 语料的实测最长停顿 39ms，不需要同样处理（见 `tests/server/services/local/import-longtask-gate.test.ts`）。

## 决定

1. **阈值**：`buf.length >= TEXT_IMPORT_WORKER_MIN_BYTES`（4MB）走 worker；小文件保持原同步路径，不为每本书付 worker 启动。
2. **输入走文件**：主线程先 `writeFile(<id>.txt)`，worker 自己 `readFileSync` 解码——不跨线程复制 100MB。
3. **输出只回计数**：worker 在内部 `splitChapters`、拼 `StoredTextMeta`、`JSON.stringify`，用与 `storage.ts` 同形的临时文件 + rename 原子写 `<id>.json`；只回 `encoding` 与 `chapterCount`。
4. **判据不复制**：worker 源码由生产函数 `decodeLocalText` / `splitChapters` / `assertReadableDecodedText` 的 `toString()` 拼成（与 `engine/worker-session.ts` 同一手法），解码/切章/错误文案仍只有一份实现。
5. **失败半径**：worker 内的解码/校验错误回传 `LocalImportError`（400 类目），`publishLargeText` 的 catch 统一 `discard(id)`；worker 启动/退出失败保持普通异常（500），不被折成「导入内容不成立」。

## 边界

- 落盘形态不变：`<uuid>.txt` + 无 schemaVersion 的 `<uuid>.json`，字段与同步路径逐字段一致。
- 4MB 以下仍同步；EPUB 路径不动。
- 回归门：`tests/server/services/local/localbooks.test.ts` 的大 TXT 用例；`DSH_IMPORT_PERF=1` 的长任务门（TXT 13ms / EPUB 39ms，均 <50ms）。

## 被否方案

- **worker 回传 chapters**：27.7 万对象的结构化克隆 ≈400ms，主线程照样卡。
- **主线程 parse worker 回的 JSON 字符串再原子写**：10MB+ 字符串解析仍要几十毫秒。
- **所有 TXT 都走 worker**：小文件多付一次 worker 启动，测试与单章导入都变慢。
- **把 EPUB 一并塞进 worker**：现有流式解析已达标，搬进去只会复制一套包解析状态。

锚点：`packages/server/src/services/local/text-import.ts` 的 `WORKER_SRC` / `decodeLocalText` / `splitTextInWorker`；`packages/server/src/services/local/localbooks.ts` 的 `publishText`；`tests/server/services/local/import-longtask-gate.test.ts`；`ADR-0014` / `ADR-0065`。
