/**
 * 沙箱宿主侧调用分派：引导层（BOOTSTRAP）只认 `(name, argsJson) → JSON 字符串` 这一个入口。
 * `java.*` 查协议表；`console.*` / `__elem.*` / `__pkg.*` / `java.headerMap` 写口是同族内部桥，在此特判。
 * `HMAP_OPS` 是 headerMap 写口的 op 名册，同时被 BOOTSTRAP 物化侧插值——定义在本 module，
 * 公开面 `js-sandbox.ts` 只 re-export，避免两处字面量各写一份。
 */
import { invokeJavaMethod } from './js-protocol.js'
import type { BridgeDeps } from './js-protocol.js'
import { elemHostOp } from './host-surface-elem.js'
import { pkgHostOp } from './host-surface-pkg.js'
import { textOf } from './js-utils.js'
/* 宿主注入面只借 console 一格 shape；定义仍住公开面 `js-sandbox.ts`（`import type` 不构成值环）。 */
import type { JsHost } from './js-sandbox.js'

/**
 * URL 选项 js 钩子的请求头表内部桥 op 名册（**唯一登记点**）：沙箱侧 materialize 的 put/remove 与宿主侧
 * makeHostCall 分派共用这两个名字。不进 `JAVA_PROTOCOL`——它不是 java.* 面，而是与 `__elem.*` / `__pkg.*`
 * 同族的内部桥；散成两处字面量会让改名只改一边、脚本写头静默丢失。
 */
export const HMAP_OPS = { put: '__hmap.put', remove: '__hmap.remove' } as const

/** 协议响应恒为 JSON 串：`JSON.stringify` 类型面声明返回 string，但 undefined / function / symbol 实参运行期
 *  返回 undefined——桥必须回一条脚本能 JSON.parse 的串，故兜底 'null'。 */
function jsonText(v: unknown): string {
  const text: unknown = JSON.stringify(v)
  return typeof text === 'string' ? text : 'null'
}

/** 引导层载荷（`__elem.*` / `__pkg.*` 的实参）：BOOTSTRAP 恒送 JSON 对象，非对象按空载荷走。 */
function wireRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

/** 宿主侧唯一入口：与引导层约定 (name, argsJson) → JSON 字符串（ajax 为 Promise<string>）。方法分派查
 *  协议表，无逐案 switch；console.* 是日志通道、不属 java 协议，在此特判。 */
export function makeHostCall(
  deps: BridgeDeps,
  logs: string[],
  hostConsole?: JsHost['console'],
): (name: string, argsJson: string) => string | Promise<string> {
  return (name: string, argsJson: string): string | Promise<string> => {
    if (name === 'console.log' || name === 'console.error') {
      const parsed: unknown = JSON.parse(argsJson)
      const arr: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
      logs.push(arr.join(' '))
      if (name === 'console.log') hostConsole?.log(...arr)
      else hostConsole?.error(...arr)
      return 'null'
    }
    // 元素包装对象的宿主侧求值（__elem.*）：cheerio 在宿主 realm 求值，返回纯 JSON。不进协议表——它是
    // 沙箱包装对象的内部桥、不是 java.* 面，与 console.* 同为特判通道
    if (name.startsWith('__elem.')) {
      const payload: unknown = JSON.parse(argsJson)
      return jsonText(elemHostOp(name.slice('__elem.'.length), wireRecord(payload)))
    }
    // Packages.* 的宿主重活（__pkg.*）：PNG 解码 / AES-CBC / HMAC / 字节→串——它是 Packages 包路径面、
    // 不是 java.* 方法，故不进协议表，返回纯 JSON
    if (name.startsWith('__pkg.')) {
      const payload: unknown = JSON.parse(argsJson)
      return jsonText(pkgHostOp(name.slice('__pkg.'.length), wireRecord(payload), deps.ctx))
    }
    // URL 选项 js 的 java.headerMap 写口：结果直接落 EvalContext.requestHeaders（钩子跑完后由
    // SourceRequest 合并回请求计划）。与 __elem./__pkg. 同族内部桥：不是 java.* 面，不进协议表。
    if (name === HMAP_OPS.put || name === HMAP_OPS.remove) {
      const parsed: unknown = JSON.parse(argsJson)
      const args: unknown[] = Array.isArray(parsed) ? parsed : []
      const sink = deps.ctx.requestHeaders
      const key = textOf(args[0])
      if (sink !== undefined && key !== '') {
        // 大小写不敏感地归并：put 先摘同义键再落新拼写，remove 摘掉所有同义拼写（HTTP 头语义）。
        for (const k of Object.keys(sink)) if (k.toLowerCase() === key.toLowerCase()) Reflect.deleteProperty(sink, k)
        if (name === HMAP_OPS.put) sink[key] = textOf(args[1])
      }
      return 'null'
    }
    const parsed: unknown = JSON.parse(argsJson)
    const args: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
    const out = invokeJavaMethod(deps, name, args)
    if (out instanceof Promise) return out.then(jsonText)
    return jsonText(out)
  }
}
