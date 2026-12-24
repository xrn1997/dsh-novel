/** Agent 动作授权：宿主 `tools/pre-execute` 决定放行 / 拒绝 / 询问，`tools.guard` 在审批后复核。 */
import { AGENT_CAPABILITIES, AGENT_KEYS, type AgentCapability } from '@dsh-novel/shared/config-names.js'
import { LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import type { ResolvedConfig } from '../config.js'
import { ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { AgentToolsMode } from '../config.js'
import type { ToolPolicyTarget } from './tools.js'

type Access = 'deny' | 'ask' | 'allow'
type Decision = Exclude<PreToolDecision, { kind: 'cancel' }>

interface AccessRecord {
  readonly key: AgentCapability
  readonly access: Access
}

const DENIED_INFO = { name: 'NovelToolDeniedError', code: 'NOVEL_TOOL_DENIED' } as const

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function has(values: readonly string[], value: unknown) {
  return typeof value === 'string' && values.includes(value)
}

export function capabilityOf(name: string, args: Record<string, unknown>): AgentCapability | undefined {
  const local = args.sourceId === LOCAL_SOURCE_ID
  return AGENT_KEYS.find((key) => {
    const rule = AGENT_CAPABILITIES[key]
    if (!has(rule.tools, name)) return false
    if (name === 'dshnovel_read' || name === 'dshnovel_toc') return local === (key === 'agentLocalRead')
    return rule.actions.length === 0 || has(rule.actions, args.action)
  })
}

function clean(value: unknown): string {
  if (typeof value !== 'string') return ''
  return (
    value
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
      .replace(/(https?:\/\/)[^/\s]*@/gi, '$1')
      .split(/[?#]/)[0]
      ?.slice(0, 120) ?? ''
  )
}

function target(key: AgentCapability, args: Record<string, unknown>): string {
  if (key === 'agentImport' && typeof args.sourceJson === 'string') {
    let raw: unknown
    try {
      raw = JSON.parse(args.sourceJson)
    } catch {
      throw new ToolArgsError(['书源 JSON 解析失败'])
    }
    const rows: unknown[] = Array.isArray(raw) ? raw : [raw]
    if (!rows.some((item) => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      throw new ToolArgsError(['至少需要一个书源对象'])
    }
    const labels = rows.slice(0, 5).map((row) => {
      if (!row || typeof row !== 'object') return '?'
      const item = row as Record<string, unknown>
      return clean(item.bookSourceName) || clean(item.bookSourceUrl) || '?'
    })
    return `${rows.length} × ` + labels.join(', ') + (rows.length > 5 ? ' …' : '')
  }
  const details = [args.action, args.title, args.sourceId, args.bookKey, args.keyword].map(clean).filter(Boolean)
  if (typeof args.chapterIndex === 'number') details.push(`#${args.chapterIndex}`)
  return details.join(' · ')
}

function denied(reason: string): Decision {
  return { kind: 'deny', reason, info: DENIED_INFO }
}

function validateInput(target: ToolPolicyTarget, input: Record<string, unknown>): void {
  // 宿主 createExecution 只把参数物化成无损 JSON，不按工具 schema 验形；defineTool 的验形又在
  // execute 内部（晚于审批）。询问之前先按注册时的同一份 schema 与动作行排除无效调用。
  const errors = validateJsonSchemaValue(target.parameters, input, '')
  if (errors.length) throw new ToolArgsError(errors)
  target.checkAction(input)
  for (const field of ['sourceId', 'bookKey', 'title', 'keyword']) {
    const value = input[field]
    if (typeof value === 'string' && !value.trim()) throw new ToolArgsError([field + ' 不能为空'])
  }
  if (typeof input.chapterIndex === 'number' && input.chapterIndex < 0)
    throw new ToolArgsError(['chapterIndex 不能为负'])
  if (typeof input.offsetRatio === 'number' && (input.offsetRatio < 0 || input.offsetRatio > 1))
    throw new ToolArgsError(['offsetRatio 必须在 [0,1] 内'])
}

/** 档位读数的唯一裁决：任一动作仍有权限配置就按 agentTools 档走，全部拒绝才折成 off。 */
export function agentToolsModeOf(config: ResolvedConfig): AgentToolsMode {
  return AGENT_KEYS.some((key) => config[key] !== 'deny') ? config.agentTools : 'off'
}

export function createAgentGate(config: ResolvedConfig, visible: (agent: unknown) => boolean) {
  const targets = new Map<string, ToolPolicyTarget>()
  const records = new WeakMap<object, AccessRecord>()
  const permitted = (name: string) =>
    config.agentTools !== 'off' &&
    AGENT_KEYS.some((key) => has(AGENT_CAPABILITIES[key].tools, name) && config[key] !== 'deny')
  const mode = (): AgentToolsMode => agentToolsModeOf(config)

  function bind(target: ToolPolicyTarget): void {
    targets.set(target.name, target)
  }

  function evaluate(targetPolicy: ToolPolicyTarget, exec: ToolExecution): Decision {
    if (!isObject(exec.arguments)) throw new ToolArgsError(['工具参数必须是对象'])
    const input = exec.arguments
    if (!isObject(exec.agent) || !visible(exec.agent) || !permitted(exec.name)) {
      return denied('未授权此小说工具')
    }
    validateInput(targetPolicy, input)
    const key = capabilityOf(exec.name, input)
    if (!key) return denied('未授权此小说工具')
    const access = config[key]
    if (access !== 'allow' && access !== 'ask') return denied('未授权此小说操作')
    records.set(exec, { key, access })
    if (access === 'allow') return { kind: 'allow' }
    const summary = exec.name + ' ' + target(key, input)
    const remove = key === 'agentShelfRemove'
    return {
      kind: 'ask',
      reason: exec.name + ' / ' + key,
      displayReason: {
        en: 'Allow ' + summary + '?' + (remove ? ' Removing a local book deletes its stored copy.' : ''),
        zh: '允许 ' + summary + ' 吗？' + (remove ? ' 移出本地书会删除磁盘副本。' : ''),
      },
    }
  }

  const preExecute = async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const targetPolicy = targets.get(exec.name)
    if (targetPolicy === undefined) return next()
    const decision = evaluate(targetPolicy, exec)
    if (decision.kind === 'deny') return decision
    if (decision.kind === 'ask') {
      // 更严格的策略（如宿主拒绝 / 取消）优先于本插件的询问；本插件只要求按目标详情征得批准。
      const downstream = await next()
      if (downstream.kind === 'deny' || downstream.kind === 'cancel') return downstream
      return decision
    }
    return next()
  }

  /** 单调守卫：宿主审批结束后再读一次当前权限 / 可见性；审批期间的配置变化使本次调用失效。 */
  const guard = (exec: ToolExecution): string | undefined => {
    if (!targets.has(exec.name)) return undefined
    if (!isObject(exec.agent) || !visible(exec.agent) || !permitted(exec.name)) {
      return '小说工具权限已变化，请重新发起操作'
    }
    if (!isObject(exec.arguments)) return '未授权此小说工具'
    const key = capabilityOf(exec.name, exec.arguments)
    if (!key) return '未授权此小说工具'
    const access = config[key]
    if (access !== 'allow' && access !== 'ask') return '未授权此小说操作'
    const record = records.get(exec)
    if (record === undefined || record.key !== key) {
      // 没有经过本插件 pre-execute 的调用：只有「始终允许」能直接放行，需询问的不得跳过审批。
      return access === 'allow' ? undefined : '此小说操作需要审批，请重新发起'
    }
    if (record.access === 'allow' && access !== 'allow') return '小说工具权限已变化，请重新发起操作'
    return undefined
  }

  return {
    permitted,
    mode,
    bind,
    preExecute,
    guard,
  }
}
