import vm from 'node:vm'

/**
 * 沙箱求值体的**唯一实现**（闭包自由）：主线程 `runInline` 直调，worker 侧经 `toString()` 注入。
 *
 * 单独成文件是为了打破「worker 会话要复用求值体 / 求值体所在模块又要引用会话」的环：
 * 本模块不 import 任何仓内模块，任何模块级符号引用都会让 `toString()` 注入在 worker 里变成
 * ReferenceError（`tests/engine/js-sandbox.test.ts` 的闭包自由钉子）。
 *
 * 错误约定：bootstrap / jsLib / compile 三段 catch 挂 `phase` 与 `timedOut` 后 rethrow **原错误**；
 * 异步完成值抛错不打标。前缀映射住主线程侧（`prefixOfPhase`）；worker 边界按 phase → 同一张表。
 */
export function runInContextVm(
  vmMod: typeof vm,
  deps: {
    hostCall: (name: string, argsJson: string) => string | Promise<string>
    bootstrap: string
    bootstrapScript?: vm.Script
    init: string
    jsLib: string
    jsLibScript?: vm.Script
    code: string
    wrapped: string
    compiledScript?: vm.Script
    /** 可复用的编译入口（worker 内按文本缓存 `vm.Script`）：缺席时退回每次 `new vm.Script`。 */
    compileScript?: (text: string) => vm.Script
    timeout: number
    scriptForm: boolean
    urlHook?: boolean
  },
): unknown {
  // 本函数经 toString() 注入 worker（闭包自由）：串化只能就地定义，不许引用模块级符号。
  const asText = (v: unknown): string => String(v)
  const tag = (e: unknown, phase: 'bootstrap' | 'jsLib' | 'compile'): unknown => {
    if (e !== null && typeof e === 'object') {
      const t = e as { phase?: string; timedOut?: boolean }
      // 冻结/不可扩展的抛错对象在严格模式下赋值会抛 TypeError，那会盖掉原错误——打标失败就放弃标记
      try {
        t.phase = phase
        t.timedOut = /Script execution timed out/i.test(asText((e as { message?: unknown }).message ?? e))
      } catch {
        /* 打标只是旁注，原错误照原样 rethrow */
      }
    }
    return e
  }
  const context = vmMod.createContext(
    { __host_call__: deps.hostCall, __init__: deps.init },
    { codeGeneration: { strings: true, wasm: false } },
  )

  try {
    if (deps.bootstrapScript !== undefined) {
      deps.bootstrapScript.runInContext(context, { timeout: deps.timeout })
    } else {
      vmMod.runInContext(deps.bootstrap, context, { timeout: deps.timeout })
    }
  } catch (e) {
    throw tag(e, 'bootstrap')
  }

  // jsLib（源级全局函数库）：先于用户代码在同一上下文执行，函数定义落全局供用户 @js 直调。抛错如实上报
  // （jsLib 坏了整源的 js 都不可信）；两条路必须用同一份**已解析**文本。
  if (deps.jsLib.trim() !== '') {
    try {
      if (deps.jsLibScript !== undefined) {
        deps.jsLibScript.runInContext(context, { timeout: deps.timeout })
      } else {
        vmMod.runInContext(deps.jsLib, context, { timeout: deps.timeout })
      }
    } catch (e) {
      throw tag(e, 'jsLib')
    }
  }

  // key/page/result/baseUrl/source/src/book/chapter 已由 bootstrap 注入为全局——wrapper 不再声明同名参数
  // （`let page = java.get("page")` 的重声明会撞 Identifier already declared）。
  const compileUser = (text: string): vm.Script =>
    deps.compileScript !== undefined ? deps.compileScript(text) : new vmMod.Script(text)
  let started: unknown
  try {
    if (deps.compiledScript !== undefined) {
      started = deps.compiledScript.runInContext(context, { timeout: deps.timeout })
    } else if (deps.scriptForm) {
      // 脚本形态：完成值即结果；**编译期** SyntaxError（顶层 return/await）回落函数体形态。判别必须在编译期
      // （new Script 只编译不执行）：按运行时异常类名判会把运行时 SyntaxError 误当顶层 return，表达式脚本
      // 恒 Miss。跨 realm `instanceof SyntaxError` 不成立，按 constructor.name 判定。
      let candidate: vm.Script | undefined
      try {
        candidate = compileUser(deps.code)
      } catch (e) {
        if ((e as { constructor?: { name?: string } }).constructor?.name !== 'SyntaxError') throw e
      }
      const chosen = candidate ?? compileUser(deps.wrapped)
      started = chosen.runInContext(context, { timeout: deps.timeout })
    } else {
      started = compileUser(deps.wrapped).runInContext(context, { timeout: deps.timeout })
    }
  } catch (e) {
    throw tag(e, 'compile')
  }
  // 只有 UrlOption.js 使用原始字符串完成值。必须先等顶层 return / Promise，再在两条
  // 执行通道的通用串化之前判型（worker 的 sanitizeForPost 会拆箱 String 对象）。
  if (deps.urlHook) return Promise.resolve(started).then((value: unknown) => (typeof value === 'string' ? value : null))
  return started
}

/** 完成值过界前的清洗（唯一实现）：null/undefined→null、String 对象→原文、function→String、object→JSON 兜底。
 *  **闭包自由**——与 runInContextVm 同款经 toString() 注入 worker。 */
export function sanitizeForPost(v: unknown): unknown {
  // 原值留一份 unknown 形 alias：下面把 v 收窄成对象后，兜底串化仍按**过线原值**口径走（循环引用 / 含
  // BigInt 的对象过不去 JSON，回退 String(original)）。
  const original: unknown = v
  if (v === null || v === undefined) return null
  const t = Object.prototype.toString.call(v)
  if (t === '[object String]') return String(original)
  if (typeof v === 'function') return String(original)
  if (typeof v === 'object') {
    try {
      return JSON.parse(JSON.stringify(v))
    } catch {
      return String(original)
    }
  }
  return v
}
