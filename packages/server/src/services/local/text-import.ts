import { Worker } from 'node:worker_threads'
import type { ChapterSpan } from './local-meta.js'

export class LocalImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/** 解码器窄面：worker 源码由 `decodeLocalText.toString()` 拼成，函数体只能引用**参数**与全局，
 *  不能引用模块级 import（打包器会把 `iconv` 改写成 `import_lib.default`，跨线程作用域里不存在）。 */
export interface TextCodec {
  decode(buf: Buffer, encoding: string): string
}

/** 本地文件解码链（不复用 fetcher.decodeBody——其兜底是 UTF-8，GBK 会乱码；本地文件也没有 Content-Type）：
 *  BOM 优先 → UTF-8 严格探测 → GBK 回退。codec 由调用方注入：同步路径传 `iconv`，worker 传它自己
 *  `createRequire` 解析到的那一份。 */
export function decodeLocalText(
  buf: Buffer,
  codec: TextCodec,
  knownEncoding?: string,
): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: codec.decode(buf.subarray(2), 'utf16-le'), encoding: 'utf-16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: codec.decode(buf.subarray(2), 'utf16-be'), encoding: 'utf-16be' }
  }
  // 元数据已记录编码是落盘时实测的结论：gbk 直解，省掉冷读时先跑一遍注定失败的严格 UTF-8 探测。
  if (knownEncoding === 'gbk') return { text: codec.decode(buf, 'gbk'), encoding: 'gbk' }
  // Buffer.toString('utf8') 会把非法字节静默换成 U+FFFD——必须用 fatal TextDecoder
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }
  } catch {
    return { text: codec.decode(buf, 'gbk'), encoding: 'gbk' } // 启发式固有误差（GBK 猜错即乱码）
  }
}

/** 章节标题行（钉死的正则）：第X章/卷/回/节/集/部/篇（中文数字含大写，含「卷二」单位在前形态）+ 序章楔子番外尾声后记 + Chapter N */
export const CHAPTER_RE =
  /^\s*(?:第[0-9零一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟萬億]+[章卷回节集部篇]|[章卷回节集部篇][0-9零一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟萬億]+|序章|楔子|番外|尾声|后记|Chapter\s*\d+)\s*[:：.、\s]*(.*)$/

/** 按标题行切章，返回字符偏移表（start=标题行之后，end=下一标题行之前/EOF） */
export function splitChapters(text: string, maxTitleLength = Infinity): ChapterSpan[] {
  const spans: ChapterSpan[] = []
  let segStart = 0
  let name: string | null = null
  let offset = 0
  const len = text.length
  // 逐行 indexOf 扫描：百万行 TXT 不再一次性分配整份行数组，也不产生逐行切片数组。
  for (;;) {
    const nl = text.indexOf('\n', offset)
    const lineEnd = nl === -1 ? len : nl
    const rawLine = text.slice(offset, lineEnd)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.length <= maxTitleLength && CHAPTER_RE.test(line)) {
      if (name !== null)
        spans.push({ name, start: segStart, end: Math.max(segStart, offset - 1) }) // 上一段：结束于本行行首前
      else if (offset > 0 && text.slice(0, offset).trim() !== '') {
        spans.push({ name: '正文', start: 0, end: offset - 1 }) // 标题前的引言段
      }
      name = line.trim()
      segStart = Math.min(len, offset + rawLine.length + 1) // 标题行之后（+1 = \n）
    }
    if (nl === -1) break
    offset = nl + 1
  }
  if (name !== null) spans.push({ name, start: segStart, end: len })
  else spans.push({ name: '正文', start: 0, end: len }) // 无标题 → 单章
  return spans
}

/** 解码后的可读性判据：空字符与全空白都拒，但保留原有错误文案（导入失败类目）。 */
export function assertReadableDecodedText(text: string): void {
  if (text.includes('\u0000')) {
    throw new LocalImportError(
      '文件解码后含空字符（U+0000）：这不是可读文本（可能是被清零/截断的二进制，或本插件不支持的无 BOM 的 UTF-16 一类编码）',
    )
  }
  if (text.trim() === '') {
    throw new LocalImportError('文件里没有可读的内容（全文只有空白）：不按「一章空白正文」入架')
  }
}

/** 超过这个字节数才 offload：小文件同步解码更快，也不为每本书付一次 worker 启动。 */
export const TEXT_IMPORT_WORKER_MIN_BYTES = 4 * 1024 * 1024

/** 工作线程源码：把生产函数原样序列化进去（同一份实现，不复制第二套解码/切章判据）。
 *
 *  直接在 worker 内写元数据，只回传编码和章数。回传整张章节表会让主线程在反序列化时
 *  再次长时间阻塞，抵消切章移出主线程的收益（实测与被否方案见 ADR-0178）。
 *
 *  `iconv-lite` 不能写成裸 `require`：`eval` worker 的裸 require 从**宿主进程 cwd** 解析，发布包里
 *  的 cwd 没有 `node_modules`，会在启动期直接 `Cannot find module`。用 `createRequire` 锚到本模块
 *  （打包后是 `lib/index.js`），按包位置解析 `package.json` 里声明的运行时依赖；cwd 再换也不影响。 */
const WORKER_SRC = `
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { parentPort, workerData } = require('node:worker_threads')
const iconv = createRequire(workerData.requireBase)('iconv-lite')
class LocalImportError extends Error {}
const decodeLocalText = ${decodeLocalText.toString()}
const CHAPTER_RE = ${CHAPTER_RE.toString()}
const splitChapters = ${splitChapters.toString()}
const assertReadableDecodedText = ${assertReadableDecodedText.toString()}
try {
  const buf = fs.readFileSync(workerData.file)
  // codec 走参数而不是模块绑定：打包器可能把模块 import 改名，序列化后的函数体不能引用它。
  const { text, encoding } = decodeLocalText(buf, iconv)
  assertReadableDecodedText(text)
  const chapters = splitChapters(text)
  const meta = { title: workerData.title, originalName: workerData.originalName, importedAt: workerData.importedAt, encoding, chapters, length: text.length }
  const json = JSON.stringify(meta, null, 2)
  const file = workerData.jsonPath
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  fs.writeFileSync(tmp, json, 'utf8')
  // Windows 上目标文件可能被杀软 / 索引短暂占用（EPERM / EBUSY）：短暂同步退避后重试改名。
  let renamed = false
  let lastErr = null
  for (let attempt = 0; attempt < 4 && !renamed; attempt++) {
    try {
      fs.renameSync(tmp, file)
      renamed = true
    } catch (e) {
      lastErr = e
      const code = e && e.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
      // 还有下一次尝试才退避：最后一轮失败不再空等。
      if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1))
    }
  }
  if (!renamed) { try { fs.rmSync(tmp, { force: true }) } catch {} ; throw lastErr }
  parentPort.postMessage({ ok: true, encoding, chapterCount: chapters.length })
} catch (e) {
  // 只有内容校验失败能直接回显。I/O 和线程故障保留异常链，交给主线程映射。
  if (!(e instanceof LocalImportError)) throw e
  parentPort.postMessage({ ok: false, message: e.message })
}
`

export interface TextImportData {
  encoding: string
  chapterCount: number
}

/** 在 worker 里解码 + 校验 + 切章：100MB 级 TXT 的主线程只付一次 worker 启动与落盘。 */
export function splitTextInWorker(input: {
  file: string
  title: string
  originalName: string
  importedAt: number
  jsonPath: string
}): Promise<TextImportData> {
  return new Promise((resolve, reject) => {
    const { file, title, originalName, importedAt, jsonPath } = input
    const worker = new Worker(WORKER_SRC, {
      eval: true,
      // `createRequire` 的解析基准：模块位置（打包后即 `lib/index.js`），不是宿主 cwd。
      workerData: { file, title, originalName, importedAt, jsonPath, requireBase: import.meta.url },
    })
    let settled = false
    const finish = (settle: () => void): void => {
      if (settled) return
      settled = true
      settle()
    }
    worker.once('message', (message: unknown) => {
      const m = message as { ok: boolean; encoding?: string; chapterCount?: number; message?: string }
      finish(() => {
        if (m.ok && m.encoding !== undefined && m.chapterCount !== undefined) {
          resolve({ encoding: m.encoding, chapterCount: m.chapterCount })
        } else {
          reject(new LocalImportError(m.message ?? 'TXT 导入 worker 失败'))
        }
      })
    })
    worker.once('error', (e: Error) => {
      finish(() => {
        reject(new Error('TXT 导入未完成，请检查存储空间、文件占用和目录权限后重试', { cause: e }))
      })
    })
    worker.once('exit', (code) => {
      finish(() => {
        reject(new Error(`TXT 导入 worker 提前退出（${code}）`))
      })
    })
  })
}
