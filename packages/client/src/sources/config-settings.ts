/** Loader 行 id（`cordis.patch.yml` 的 `id`），也是设置面命名空间的键。 */
export const ENTRY_ID = 'dsh-novel'

/** 与宿主设置面同一条 wire 语义的窄镜像（`ADR-0020`）：只声明配置页用到的成员。
 *  写协议与值域仍归宿主 schema；这里只给表单面一个可替换的类型缝。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export type SettingsPathOp = { op: 'set'; path: string[]; value: JsonValue } | { op: 'unset'; path: string[] }

/** ui-settings 的共享表单只返回写入是否被接受。初读失败由同一面镜像报告。 */
export interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: unknown
  base: unknown
  user: unknown
  writable: boolean
  revision: number | undefined
}

export interface SettingsSurface {
  form: {
    getSnapshot(): ConfigFormSnapshot
    subscribe(listener: () => void): () => void
    mutate(ops: readonly SettingsPathOp[], expectedRevision: number): Promise<boolean>
  }
  mirror: {
    getSnapshot(): { error: string | null }
    subscribe(listener: () => void): () => void
    ensure(): Promise<void>
  }
}

export interface ConfigForms {
  get(entryId: string): SettingsSurface['form']
  describe(): SettingsSurface['mirror']
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
