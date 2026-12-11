/**
 * 写动作的确认门：`dshnovel_*` 里会改用户数据的调用，在宿主 `tools/pre-execute` 瀑布上问一次
 * 审批（`{kind:'ask'}`）；宿主没有审批服务时**放行并记一条 info**——不假装自己有确认门。
 *
 * 为什么是这一层：工具的 schema 不该为「要不要确认」长出字段（那是策略不是入参），而六个工具
 * 的一批动作（导入、删源、启停、AI 标记、加书/移出/存进度）都由模型发起、用户看不见。确认门的
 * 判据只住这一张表：工具名 → 写动作集；读动作（list / probe / 搜索 / 读章 / 目录）一律不问。
 */

/** 宿主瀑布的决策形状（只声明本仓会返回的两档；`deny`/`cancel` 归宿主与审批服务）。 */
export type PreToolDecision =
  | { readonly kind: 'allow' }
  | {
      readonly kind: 'ask'
      readonly reason: string
      readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
    }

/** 宿主执行对象在本仓用到的窄面（`ADR-0020`：只声明用到的成员）。 */
export interface PendingToolCall {
  readonly name: string
  readonly arguments: unknown
}

/** 本仓在 `tools/pre-execute` 上需要的窄口：订阅事件 + 可选服务读口。 */
export interface WriteGateHost {
  on(
    event: 'tools/pre-execute',
    listener: (exec: PendingToolCall, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
  ): () => unknown
  get(name: string): unknown
}

export interface WriteGateLog {
  info(message: string): void
  warn(message: string): void
}

/** 写动作表：工具名 → 会改数据的 action；`'*'` 表示整个工具都是写（导入没有只读形态）。 */
export const WRITE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  dshnovel_import_source: ['*'],
  dshnovel_shelf: ['add', 'remove', 'save_progress'],
  dshnovel_source: ['remove', 'enable', 'disable', 'ai-enable', 'ai-disable'],
}

/** 一次调用是不是写：认工具名 + action 字段；`arguments` 不是对象时按「不认识的调用」放过（不替它判形）。 */
export function writeActionOf(name: string, args: unknown): string | null {
  const actions = WRITE_ACTIONS[name]
  if (actions === undefined) return null
  if (actions.includes('*')) return '*'
  if (typeof args !== 'object' || args === null) return null
  const action = (args as Record<string, unknown>).action
  return typeof action === 'string' && actions.includes(action) ? action : null
}

/** 审批文案：一次调用一把；具体改了什么不写死在这里（理由只讲「会改数据」这一类）。 */
function reasonOf(name: string, action: string): string {
  return action === '*' ? `${name} 会写入本地书源库` : `${name} 的 ${action} 会修改本地数据`
}

/**
 * 装门：返回卸载函数。宿主没有 `approval` 服务时**不返回 ask**（老宿主上 ask 会被折成拒绝，
 * 等于把写动作全封死），只放行并记一条 info——「没有确认门」是明确取舍，不是静默降级。
 */
export function installWriteGate(host: WriteGateHost, log: WriteGateLog): () => void {
  let warnedMissing = false
  let dispose: () => unknown
  try {
    dispose = host.on('tools/pre-execute', async (exec, next) => {
      const action = writeActionOf(exec.name, exec.arguments)
      if (action === null) return next()
      if (host.get('approval') === undefined) {
        if (!warnedMissing) {
          warnedMissing = true
          log.info('宿主没有 approval 服务：写动作的确认门缺席，本轮按放行处理（只记这一次）')
        }
        return next()
      }
      return {
        kind: 'ask',
        reason: reasonOf(exec.name, action),
        displayReason: {
          en: `Allow ${exec.name} to modify your local novel data?`,
          'zh-CN': `允许 ${exec.name} 修改本地小说数据吗？`,
        },
      }
    })
  } catch (e) {
    // 事件不存在（更老的宿主）：如实记一条，不假装门装上了
    log.warn(`tools/pre-execute 订阅失败，写动作无确认门：${e instanceof Error ? e.message : String(e)}`)
    return () => undefined
  }
  return () => {
    void dispose()
  }
}
