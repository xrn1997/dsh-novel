/** Agent 动作授权。宿主自己的前置策略仍先执行。本插件只认本次调用拿到的一次性审批。 */
import { AGENT_CAPABILITIES, AGENT_KEYS, type AgentCapability } from '@dsh-novel/shared/config-names.js'
import { LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import type { ResolvedConfig } from '../config.js'
import { ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { CheckAction, ToolDefinition } from './tools.js'

interface Approval {
  request(question: {
    agent: object
    callId: string
    toolName: string
    signal: AbortSignal
    reason: string
    displayReason: { en: string; zh: string }
  }): Promise<unknown>
}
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

export function createAgentGate(config: ResolvedConfig, approval: () => unknown, warn: (message: string) => void) {
  let lifetime = new AbortController()
  let warned = false
  const permitted = (name: string) =>
    config.agentTools !== 'off' &&
    AGENT_KEYS.some((key) => has(AGENT_CAPABILITIES[key].tools, name) && config[key] !== 'deny')
  const mode = () => (AGENT_KEYS.some((key) => config[key] !== 'deny') ? config.agentTools : 'off')
  function protect(
    tool: ToolDefinition,
    visible: (agent: object) => boolean,
    checkAction: CheckAction,
  ): ToolDefinition {
    const name = tool.name
    const parameters = { ...tool.parameters, additionalProperties: false }
    return {
      ...tool,
      parameters,
      async execute(args, exec) {
        const agent = exec.agent
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolArgsError(['工具参数必须是对象'])
        // 与宿主工具调用的快照语义一致，审批展示和执行始终使用同一份参数。
        const input = structuredClone(args) as Record<string, unknown>
        if (!agent || !visible(agent) || !permitted(name)) throw new Error('未授权此小说工具')
        const signal = AbortSignal.any([exec.signal, lifetime.signal])
        signal.throwIfAborted()
        // defineTool 在 execute 内才验形。询问前先用注册时的同一份 schema 和动作行排除无效调用，
        // 包括未知 action：capabilityOf 认不出动作时也要给出参数错误，而不是误报工具未授权。
        const errors = validateJsonSchemaValue(parameters, input, '')
        if (errors.length) throw new ToolArgsError(errors)
        checkAction(input)
        for (const field of ['sourceId', 'bookKey', 'title', 'keyword']) {
          const value = input[field]
          if (typeof value === 'string' && !value.trim()) throw new ToolArgsError([field + ' 不能为空'])
        }
        if (typeof input.chapterIndex === 'number' && input.chapterIndex < 0)
          throw new ToolArgsError(['chapterIndex 不能为负'])
        if (typeof input.offsetRatio === 'number' && (input.offsetRatio < 0 || input.offsetRatio > 1))
          throw new ToolArgsError(['offsetRatio 必须在 [0,1] 内'])
        const key = capabilityOf(name, input)
        if (!key) throw new Error('未授权此小说工具')
        const access = config[key]
        if (access !== 'allow' && access !== 'ask') throw new Error('未授权此小说操作')
        if (access === 'ask') {
          const service = approval() as Approval | undefined
          if (typeof service?.request !== 'function' || !exec.callId) {
            if (!warned) {
              warned = true
              warn('宿主缺少可用的 approval 服务或调用标识，需审批的小说操作已拒绝')
            }
            throw new Error('无法发起审批，已拒绝此操作')
          }
          const summary = name + ' ' + target(key, input)
          const remove = key === 'agentShelfRemove'
          const result = await service.request({
            agent,
            callId: exec.callId,
            toolName: name,
            signal,
            reason: name + ' / ' + key,
            displayReason: {
              en: 'Allow ' + summary + '?' + (remove ? ' Removing a local book deletes its stored copy.' : ''),
              zh: '允许 ' + summary + ' 吗？' + (remove ? ' 移出本地书会删除磁盘副本。' : ''),
            },
          })
          signal.throwIfAborted()
          if (result !== 'allowed-once') throw new Error('本次操作未获批准')
        }
        if (!visible(agent) || !permitted(name) || config[key] !== access)
          throw new Error('小说工具权限已变化，请重新发起操作')
        // 在途读取不再向模型返回数据。已经提交的写操作仍如实回报结果，避免误导重试。
        const read =
          key === 'agentSearch' ||
          key === 'agentToc' ||
          key === 'agentRead' ||
          key === 'agentLocalRead' ||
          key === 'agentShelfRead' ||
          key === 'agentSourceRead'
        if (!read && key !== 'agentSourceProbe') return tool.execute(input, exec)
        const result = await tool.execute(input, { ...exec, signal })
        signal.throwIfAborted()
        return result
      },
    }
  }
  return {
    permitted,
    mode,
    protect,
    invalidate() {
      lifetime.abort()
      lifetime = new AbortController()
    },
    dispose() {
      lifetime.abort()
    },
  }
}
