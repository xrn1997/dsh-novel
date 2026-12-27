import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { log } from '../http/log.js'

/** 数据根目录：$DSH_HOME ?? ~/.dsh，再拼 'novel'（布局钉死） */
export function novelDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'novel')
}

/** 原子写与损坏备份的命名约定——**唯一住址**。低层写与消费方（`localbooks.discard`）都从这里取值；各自写死 `.tmp`/`.bak` 去猜，
 *  改名就只靠没人改过命名而不是有守卫。 */
const TEMP_SUFFIX = '.tmp'
const BACKUP_SUFFIX = '.bak'

/** 那次原子写的临时件路径（与主文件同目录；pid + 随机段避免并发撞名） */
export function tempPathOf(file: string): string {
  return `${file}.${process.pid}.${Math.random().toString(36).slice(2)}${TEMP_SUFFIX}`
}

/** 损坏 JSON 的备份路径 */
export function backupPathOf(file: string): string {
  return `${file}${BACKUP_SUFFIX}`
}

/** 逐行校验失败时的隔离路径：坏行留在这里，合法行仍可加载（失败半径只到那一行）。 */
export function quarantinePathOf(file: string): string {
  return `${file}.invalid.json`
}

/** 目录项 `entry`（**裸文件名**，不带目录）是不是 `file` 那次原子写留下的残留 */
export function isAtomicTemp(file: string, entry: string): boolean {
  return entry.startsWith(`${path.basename(file)}.`) && entry.endsWith(TEMP_SUFFIX)
}

/** 原子写的权限口径：敏感文件给 `mode: 0o600`（新父目录 `dirMode: 0o700`），缺省沿用 umask。
 *  临时件按 `mode` 建成、rename 后目标继承同一 inode，所以权限是**创建那一刻**定的，不需要事后 chmod。 */
export interface AtomicWriteOptions {
  /** 主文件权限位；缺省 0o666（受 umask 约束）。 */
  mode?: number
  /** 新建父目录的权限位；只对这次真的新建的目录生效，存量目录由 `hardenDataDir` 纠偏。 */
  dirMode?: number
}

/** 权限纠偏的文件名清单：**只列凭据会落进去的那几份**（`secrets.json` 拆出后，前两份只在迁移未完成时还带 auth）。
 *  每份连同损坏备份（`.bak`）与坏行隔离（`.invalid.json`）一起收紧——它们是原文副本，旧数据根按 0644 复制出来的
 *  恰是「备份被拷走 / 贴进 issue」的暴露面。书架与本地书不敏感——目录 0700 之后它们不需要逐文件收紧，
 *  否则启动改成 0600、下一次缺省写又漂回 0644，两边口径打架。 */
const HARDENED_FILES = ['sources.json', 'tts-engines.json', 'source-state.json', 'secrets.json'] as const
const HARDENED_SUFFIXES = ['', '.bak', '.invalid.json'] as const

/** 存量权限纠偏（POSIX）：数据根 0700、凭据文件 0600。Windows 上 mode 不生效，直接跳过。
 *  失败只留痕不抛：权限收紧是加固，不该让插件因为一个 chmod 起不来。**必须在读文件之前调用**，
 *  同时处理既有损坏备份与隔离文件。 */
export async function hardenDataDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const tighten = async (target: string, mode: number): Promise<void> => {
    try {
      await fs.chmod(target, mode)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      log.warn(`数据根权限纠偏失败（不影响读写）：${target}`, e)
    }
  }
  await tighten(dir, 0o700)
  for (const name of HARDENED_FILES) {
    for (const suffix of HARDENED_SUFFIXES) await tighten(path.join(dir, `${name}${suffix}`), 0o600)
  }
}

/** 数据文件存在但解析失败——与「文件不存在」是两回事，见 readJson。 */
export class CorruptJsonError extends Error {
  readonly file: string
  readonly backup: string | null
  override readonly cause: unknown

  constructor(file: string, cause: unknown, backup: string | null) {
    const why = cause instanceof Error ? cause.message : String(cause)
    const result = backup === null ? '备份失败，请先另存原文件' : `原文件已备份为 ${backup}`
    super(`数据文件损坏，拒绝按空结果继续（${result}）：${file}（${why}）`)
    this.backup = backup
    this.name = 'CorruptJsonError'
    this.file = file
    this.cause = cause
  }
}

/** 整份拒收时留存原字节，写入失败不覆盖旧备份，原始解析错误始终作为 cause。 */
export async function rejectCorruptJson(file: string, cause: unknown): Promise<never> {
  let backup: string | null = backupPathOf(file)
  try {
    await writeFileAtomicBytes(backup, await fs.readFile(file), { mode: 0o600 })
  } catch (error) {
    log.warn(`备份失败 ${backup}`, error)
    backup = null
  }
  const fault = new CorruptJsonError(file, cause, backup)
  log.error(fault.message)
  throw fault
}

/** 只有 ENOENT 才用初始值。损坏文件不能当空表，否则下次编辑会覆盖原数据。 */
export async function readJson<T>(
  file: string,
  fallback: T,
  validate?: (raw: unknown) => void,
  opts: Pick<AtomicWriteOptions, 'mode'> = {},
): Promise<T> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw e // 权限/IO 错误也不许伪装成空结果
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    validate?.(parsed)
    return parsed as T
  } catch (e) {
    // V8 的 JSON.parse 错误可能摘录原文。敏感文件只保留错误名。
    const cause = opts.mode === 0o600 ? new Error(`${e instanceof Error ? e.name : 'Error'}（内容略）`) : e
    return rejectCorruptJson(file, cause)
  }
}

/** 同文件写串行化：并发 rename 同一目标在 Windows 上互斥失败（EPERM——批量导入与并发读正文都会触发）。按文件名排队，后写等前写落地。
 *  这是**所有**落盘的唯一低层写路径；PageCache 不要自抄一份无排队的写，与导出/工具并发抓同章即 EPERM→500。 */
const renameChains = new Map<string, Promise<void>>()

/** 瞬时 rename 冲突的有限重试：Windows 上杀软/索引器短暂持有目标文件会报 EPERM/EBUSY；只重这两个码，EACCES 这类持久性权限错直接抛。 */
const RENAME_RETRYABLE = new Set(['EPERM', 'EBUSY'])
const RENAME_RETRY_DELAYS_MS = [10, 50, 200]
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function renameWithRetry(tmp: string, file: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      // 取不到这一档延迟即重试次数用尽：与「不可重试的码」同一条出口，不拿 0 冒充一次等待
      if (!RENAME_RETRYABLE.has(code ?? '') || delay === undefined) throw e
      await sleep(delay)
    }
  }
}

/** 临时文件 + rename 原子写（文本与字节共用一条写链）；自动建父目录。入队先于任何 await（含 mkdir）：否则「谁先排进链」由 mkdir 完成
 *  顺序决定，最后调用的那次不保证最后落盘。 */
async function writeAtomic(
  file: string,
  data: string | Uint8Array | Iterable<string>,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  const key = path.resolve(file)
  const prev = renameChains.get(key) ?? Promise.resolve()
  // 链值 = 上一次写的结果（吞掉其错误——排队者只关心「轮到我」，不被前者的失败带崩）
  const run = prev
    .catch(() => undefined)
    .then(async () => {
      await fs.mkdir(path.dirname(file), {
        recursive: true,
        ...(opts.dirMode === undefined ? {} : { mode: opts.dirMode }),
      })
      const tmp = tempPathOf(file)
      const mode = opts.mode ?? 0o666
      try {
        if (typeof data === 'string') await fs.writeFile(tmp, data, { encoding: 'utf8', mode })
        else await fs.writeFile(tmp, data, { mode })
        await renameWithRetry(tmp, file)
      } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw e
      }
    })
  const tail = run.catch(() => undefined)
  renameChains.set(key, tail)
  try {
    await run
  } finally {
    if (renameChains.get(key) === tail) renameChains.delete(key) // 自己是链尾才清（有后继排队则留给后继）
  }
}

/** 文本原子写 */
export async function writeFileAtomic(file: string, data: string, opts: AtomicWriteOptions = {}): Promise<void> {
  await writeAtomic(file, data, opts)
}

/** 字节原子写（音频缓存这类二进制产物）：与文本写共用同一条文件链，同一路径的并发写仍按调用顺序落盘。 */
export async function writeFileAtomicBytes(
  file: string,
  data: Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  await writeAtomic(file, data, opts)
}

/** 临时文件 + rename 原子写（JSON）；与 writeFileAtomic 同一低层路径 */
export async function writeJsonAtomic(file: string, data: unknown, opts: AtomicWriteOptions = {}): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(data, null, 2), opts)
}

// 仅用于已独立取样的注册表快照。分段交给 fs.writeFile，段间让出事件循环，最终只替换一次目标文件。
const ROWS_PER_CHUNK = 256
function* jsonRows(rows: readonly unknown[]): Generator<string> {
  for (let start = 0; start < rows.length; start += ROWS_PER_CHUNK) {
    const end = start + ROWS_PER_CHUNK
    // 保留 JSON.stringify(rows, null, 2) 的缩进和换行，中间分段去掉外侧数组括号。
    const block = JSON.stringify(rows.slice(start, end), null, 2)
    yield (start === 0 ? '[' : ',') + block.slice(1, end < rows.length ? -2 : undefined)
  }
}

/** 防抖窗口的缺省值——**唯一主人在这里**。书架直接用缺省，注册表在自己的调用点显式给窗口；阈值不归本模块。 */
export const PERSIST_WINDOW_MS = 100

/** 普通编辑累计到阈值即写。批量新增按首笔待写起算窗口，持续导入也定期写，不让后续调度无限推迟。
 * 每次实际写入都只取最新快照，任务结束由 flush 等齐。 */
export function createDebouncedWriter(
  delayMs = PERSIST_WINDOW_MS,
  opts: { threshold?: number; snapshotRows?: boolean } & AtomicWriteOptions = {},
) {
  /** `data` 可为惰性 thunk：真正写盘时才求值（防抖窗里被顶替的调度不付快照/序列化成本）。 */
  type PendingWrite = { data: unknown; timer: ReturnType<typeof setTimeout>; deadline: number }
  const pending = new Map<string, PendingWrite>()
  const counts = new Map<string, number>()
  const threshold = opts.threshold ?? Number.POSITIVE_INFINITY
  // 已离开 pending、尚未落地的写。定时器一触发 pending 就删了；rename 在途这段窗口若不算「挂起」，flush 会误判静默而提前 resolve。
  const inflight = new Map<string, Promise<void>>()
  // 定时器触发的写没有调用方可接 rejection；失败留在这里，下一次 flush 如实抛给调用方
  const failed = new Map<string, unknown>()
  const takeFailure = (file?: string): { error: unknown } | undefined => {
    if (file !== undefined) {
      if (!failed.has(file)) return undefined
      const error = failed.get(file)
      failed.delete(file)
      return { error }
    }
    const first = failed.keys().next()
    if (first.done === true) return undefined
    const error = failed.get(first.value)
    failed.delete(first.value)
    return { error }
  }
  /** 摘一笔挂起写（清计时器）；摘走后它的失败归调用方的合同管。阈值计数**不在这里**复位：只有阈值触发那一次清零。 */
  const takePending = (file: string): PendingWrite | undefined => {
    const p = pending.get(file)
    if (!p) return undefined
    clearTimeout(p.timer)
    pending.delete(file)
    return p
  }
  /** 开写 + 在途登记（inflight 只摘自己：后继写可能已顶替）；失败合同由调用侧的入口定 */
  const launchWrite = (file: string, job: Promise<void>): Promise<void> => {
    inflight.set(file, job)
    const settled = (): void => {
      if (inflight.get(file) === job) inflight.delete(file)
    }
    job.then(settled, settled)
    return job
  }
  /** 落盘的唯一开写口：成功清旧失败账，rejection 原样留给调用侧。有人接的（阈值路径 / flush）默认如实抛、**不记账**；调用方若要
   *  把失败留给下一次 flush，显式用 `retainFailure` 记一笔。同步求值 thunk 的异常折成 rejected Promise，不让它在定时器里裸抛。 */
  const dataOf = (p: PendingWrite): unknown => (typeof p.data === 'function' ? (p.data as () => unknown)() : p.data)
  const startWrite = (file: string, p: PendingWrite): Promise<void> => {
    let data: unknown
    try {
      data = dataOf(p)
    } catch (e) {
      return launchWrite(file, Promise.reject(e instanceof Error ? e : new Error(String(e))))
    }
    const write =
      opts.snapshotRows && Array.isArray(data) && data.length > ROWS_PER_CHUNK
        ? writeAtomic(file, jsonRows(data), opts)
        : writeJsonAtomic(file, data, opts)
    return launchWrite(
      file,
      write.then(() => {
        failed.delete(file)
      }),
    )
  }
  /** 定时器触发的那一笔：这一支没有调用方可接 rejection，所以失败由这里记账（留给下一次 flush 如实抛）并留下日志现场。 */
  const flushDeferred = (file: string): void => {
    const p = takePending(file)
    if (!p) return
    startWrite(file, p).catch((e: unknown) => {
      failed.set(file, e)
      log.error(`防抖落盘失败（等待下一次写重试）：${file}`, e)
    })
  }
  /** 摘走挂起写并落盘，失败如实抛；没挂起的只等在途那笔（计时器已触发、rename 在途的窗口也算挂起）。 */
  const flushOne = (file: string): Promise<void> => {
    const p = takePending(file)
    if (!p) return inflight.get(file) ?? Promise.resolve()
    return startWrite(file, p)
  }
  return {
    schedule(file: string, data: unknown, mode: 'edit' | 'batch' = 'edit'): Promise<void> | undefined {
      const old = pending.get(file)
      if (old) clearTimeout(old.timer)
      const now = performance.now()
      const deadline = mode === 'batch' && old ? old.deadline : now + delayMs
      const count = (counts.get(file) ?? 0) + 1
      counts.set(file, count)
      pending.set(file, {
        data,
        deadline,
        timer: setTimeout(() => flushDeferred(file), mode === 'batch' ? Math.max(0, deadline - now) : delayMs),
      })
      // 批内不按条数重写全表。遇普通编辑时立即沿用累计阈值，不延后独立操作。
      if (mode === 'batch' ? now < deadline : count < threshold) return undefined
      if (count >= threshold) counts.delete(file)
      return flushOne(file)
    },
    /** 暂停指定文件的防抖定时器（事务隔离用）：调用方修改共享内存并在异步提交前挂起它，防止上一次的惰性快照
     *  在事务中途序列化未提交状态；返回恢复口——事务回滚/跳过写盘时重挂定时器，已被新 `schedule` / `flush` 顶替则 no-op。 */
    hold(file: string): () => void {
      const held = pending.get(file)
      if (held === undefined) return () => undefined
      clearTimeout(held.timer)
      let released = false
      return () => {
        if (released) return
        released = true
        if (pending.get(file) !== held) return
        held.timer = setTimeout(() => flushDeferred(file), Math.max(0, held.deadline - performance.now()))
      }
    },
    /** 调用方接住了一次写失败、但仍要让下一次 flush 看见时，把它记入失败账；同一文件下一次写成功即清账。 */
    retainFailure(file: string, error: unknown): void {
      failed.set(file, error)
    },
    /** 等齐落盘：排到**静默**，不是排「调用那一刻的快照」——只取一次快照的话，第一轮 I/O 在途时新 schedule 的那笔写在进程收尾后
     *  才自己烧，表现为未处理拒绝。「挂起」同时算计时器里的 pending 与已开写未落地的 inflight；终止条件是「这一轮没有挂起写」，**刻意
     *  不设轮次上限**（加上限等于把同一个逃逸窗口藏回去）。指定 file 时只等那一支。 */
    async flush(file?: string): Promise<void> {
      for (;;) {
        const files =
          file === undefined
            ? [...new Set([...pending.keys(), ...inflight.keys()])]
            : pending.has(file) || inflight.has(file)
              ? [file]
              : []
        if (files.length === 0) {
          const failure = takeFailure(file)
          if (failure !== undefined) throw failure.error
          return
        }
        await Promise.all(files.map((f) => flushOne(f)))
      }
    },
  }
}
