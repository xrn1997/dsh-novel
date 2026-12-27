import fs from 'node:fs'
import path from 'node:path'
import { createRuleVarStore } from '@dsh-novel/engine/index.js'
import type { RuleVarStore, SourceSession } from '@dsh-novel/engine/index.js'
import { log } from '../http/log.js'
import { backupPathOf, CorruptJsonError, tempPathOf } from '../cache/storage.js'

type Bucket = 'vars' | 'cache' | 'cookies'

interface State {
  vars: Record<string, Record<string, string>>
  strings: Record<string, string>
  cache: Record<string, Record<string, string>>
  cookies: Record<string, Record<string, string>>
}

// 四张表用无原型对象：键来自源 baseUrl / 脚本变量名，`__proto__` 之类的键不许改到表原型
const emptyState = (): State => ({
  vars: Object.create(null) as State['vars'],
  strings: Object.create(null) as State['strings'],
  cache: Object.create(null) as State['cache'],
  cookies: Object.create(null) as State['cookies'],
})

const BUCKETS: readonly Bucket[] = ['vars', 'cache', 'cookies']

/** 状态与原文备份都遵循同步写例外（ADR-0013）。先按 0600 写临时件，完成后再替换。 */
function writeState(file: string, data: string | Uint8Array): void {
  const tmp = tempPathOf(file)
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* 清理残留不能掩盖原始错误 */
    }
    throw error
  }
}

function corrupt(file: string, cause: unknown): never {
  let backup: string | null = backupPathOf(file)
  try {
    writeState(backup, fs.readFileSync(file))
  } catch (error) {
    log.warn(`备份失败 ${backup}`, error)
    backup = null
  }
  const fault = new CorruptJsonError(file, cause, backup)
  log.error(fault.message)
  throw fault
}

/** 读侧与 storage.readJson 同判据：ENOENT → 空表；存在但损坏 → 备份 + 抛（不折叠成空表，
 *  否则下一次写入会用空表覆盖掉全部源变量/会话 cookie）。 */
function readState(file: string): State {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw e
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    // V8 的 SyntaxError 会摘录原文：source-state.json 含 cookie 垫片，只留错误名（与 readJson 敏感口径一致）。
    corrupt(file, new Error(`${e instanceof Error ? e.name : 'Error'}（内容略）`))
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    corrupt(file, new Error('根不是对象'))
  }
  const obj = parsed as Record<string, unknown>
  const state = emptyState()
  for (const bucket of BUCKETS) {
    const table = obj[bucket]
    if (table === undefined) continue
    if (table === null || typeof table !== 'object' || Array.isArray(table)) {
      corrupt(file, new Error(`${bucket} 不是对象`))
    }
    const tableEntries: Array<[string, unknown]> = Object.entries(table)
    for (const [key, entries] of tableEntries) {
      if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
        corrupt(file, new Error(`${bucket}.${key} 不是键值表`))
      }
      const pairs: Record<string, string> = Object.create(null) as Record<string, string>
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v !== 'string') corrupt(file, new Error(`${bucket}.${key}.${k} 不是字符串`))
        pairs[k] = v
      }
      state[bucket][key] = pairs
    }
  }
  if (obj.strings !== undefined) {
    if (obj.strings === null || typeof obj.strings !== 'object' || Array.isArray(obj.strings)) {
      corrupt(file, new Error('strings 不是对象'))
    }
    for (const [k, v] of Object.entries(obj.strings)) {
      if (typeof v !== 'string') corrupt(file, new Error(`strings.${k} 不是字符串`))
      state.strings[k] = v
    }
  }
  return state
}

/** 源状态持久化：写操作只标脏（脚本方法面同步），求值边界/卸载时 flush 一次整份落盘——
 *  同一段脚本的多次 set 合并成一次写；跨重启保留源变量/单串槽/cache/cookie 垫片。
 *
 *  **同步写是 ADR-0013 的刻意例外**：SourceSession 的方法面是同步的（脚本 `source.get`/`cache.get`
 *  不能等 IO），所以 flush 用同一种 tmp+rename（命名仍走 storage 的 `tempPathOf`/`backupPathOf`），
 *  由单线程同步调用保证同一文件的写不会互相插队。写失败只记日志、不打断读链路，脏标记留到
 *  下一次 flush 重试；进程崩溃最多丢当前求值批的写入（源状态是派生数据）。 */
class PersistentMap extends Map<string, string> {
  private readonly onChange: () => void

  constructor(entries: Record<string, string>, onChange: () => void) {
    super()
    // onChange 在 super() 之后才赋值，而下面的灌入若走被覆写的 set 就会在赋值前调到它——
    // 所以直呼 Map.prototype.set。
    this.onChange = onChange
    for (const [k, v] of Object.entries(entries)) Map.prototype.set.call(this, k, v)
  }

  override set(k: string, v: string): this {
    super.set(k, v)
    this.onChange()
    return this
  }

  override delete(k: string): boolean {
    const removed = super.delete(k)
    if (removed) this.onChange()
    return removed
  }

  override clear(): void {
    super.clear()
    this.onChange()
  }
}

export class FileSourceSession implements SourceSession {
  private state: State
  private readonly file: string
  private readonly maps = new Map<string, PersistentMap>()
  /** 进程内跨调用作用域表（chapter / book / ruleData）：不落盘 */
  private readonly scoped: RuleVarStore = createRuleVarStore()
  /** 内存已变、盘未落：同一批脚本写入合并成一次同步写。 */
  private dirty = false

  constructor(dir: string) {
    this.file = path.join(dir, 'source-state.json')
    this.state = readState(this.file)
  }

  private persist(): void {
    if (!this.dirty) return
    this.syncMaps()
    try {
      writeState(this.file, JSON.stringify(this.state))
      this.dirty = false
    } catch (e) {
      // 不打断读链路；保留 dirty，下一次 flush 重试（源状态是派生数据，正文/书架另有原子写）
      log.error(`源状态落盘失败（下一次 flush 重试）：${this.file}`, e)
    }
  }

  /** 加载过的 Map 才是该源的真相：落盘前一次性折回 state，避免每次 set 都整表 Object.fromEntries。 */
  private syncMaps(): void {
    for (const [id, map] of this.maps) {
      const sep = id.indexOf('\n')
      const bucket = id.slice(0, sep) as Bucket
      const sourceKey = id.slice(sep + 1)
      if (map.size > 0 || this.state[bucket][sourceKey] !== undefined) {
        this.state[bucket][sourceKey] = Object.fromEntries(map)
      }
    }
  }

  /** 建表读口：`create` 为 true 时保证返回（调用点因此不必写非空断言）；两个签名把这件事写进类型面 */
  private mapOf(bucket: Bucket, sourceKey: string, create: true): Map<string, string>
  private mapOf(bucket: Bucket, sourceKey: string, create: boolean): Map<string, string> | undefined
  private mapOf(bucket: Bucket, sourceKey: string, create: boolean): Map<string, string> | undefined {
    const id = `${bucket}\n${sourceKey}`
    const held = this.maps.get(id)
    if (held !== undefined) return held
    const entries = this.state[bucket][sourceKey]
    if (entries === undefined && !create) return undefined
    const map = new PersistentMap(entries ?? {}, () => {
      this.dirty = true
    })
    this.maps.set(id, map)
    return map
  }

  cookieJar(sourceKey: string): Map<string, string> {
    return this.mapOf('cookies', sourceKey, true)
  }

  sourceVars(sourceKey: string): Map<string, string> {
    return this.mapOf('vars', sourceKey, true)
  }

  peekSourceVars(sourceKey: string): Map<string, string> | undefined {
    return this.mapOf('vars', sourceKey, false)
  }

  sourceString(sourceKey: string): string {
    return this.state.strings[sourceKey] ?? ''
  }

  setSourceString(sourceKey: string, value: string | null): void {
    if (value === null) Reflect.deleteProperty(this.state.strings, sourceKey)
    else this.state.strings[sourceKey] = value
    this.dirty = true
  }

  cacheStore(sourceKey: string): Map<string, string> {
    return this.mapOf('cache', sourceKey, true)
  }

  ruleVars(scopeKey: string): Map<string, string> {
    return this.scoped.ruleVars(scopeKey)
  }

  peekRuleVars(scopeKey: string): Map<string, string> | undefined {
    return this.scoped.peekRuleVars(scopeKey)
  }

  /** 删源时清掉该源的全部源级状态（键值表/单串槽/cache/cookie 垫片/作用域缓存）。
   *  sourceKey 是脚本侧键（`baseUrl`），不是书源 id——调用方负责按 id 取 baseUrl。
   *  删完当场落盘（不押到下一次 flush），并把句柄从 `maps` 摘掉：此后那个 Map 的写入不再进账——
   *  已删源的状态不许靠一条晚到的写复活。 */
  forget(sourceKey: string): void {
    this.scoped.forgetSource(sourceKey)
    let changed = false
    for (const bucket of BUCKETS) {
      if (this.state[bucket][sourceKey] !== undefined) {
        Reflect.deleteProperty(this.state[bucket], sourceKey)
        changed = true
      }
      this.maps.delete(`${bucket}\n${sourceKey}`)
    }
    if (this.state.strings[sourceKey] !== undefined) {
      Reflect.deleteProperty(this.state.strings, sourceKey)
      changed = true
    }
    if (changed) {
      this.dirty = true
      this.persist()
    }
  }

  /** 求值边界/卸载时落盘；没有脏数据时零 I/O。 */
  flush(): void {
    this.persist()
  }
}

export function createFileSourceSession(dir: string): FileSourceSession {
  return new FileSourceSession(dir)
}
