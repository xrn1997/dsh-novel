import type { EvalContext, Facet, SegmentLoc } from './types.js'

import type { ResponseHost } from './host-object.js'

import type { EvaluateRef } from './js-sandbox.js'
import type { SourceSession } from './session.js'

/** 协议实现的全部闭包依赖——每次求值构造一个 */
export interface BridgeDeps {
  ctx: EvalContext
  code: string
  loc: SegmentLoc
  facet: Facet
  /** 上一段结果序列化——getString* 的默认基内容 */
  result: string
  session: SourceSession
  /** cookie/源变量的按源隔离键（source 优先，缺则 baseUrl，再缺为空串） */
  sourceKey: string
  evaluateRef: EvaluateRef | undefined
  /** setContent 覆盖基内容（null = 未覆盖 → 用 result） */
  contentBase: string | null
  /** loginCheckJs 注入的响应对象（java.getStrResponse 无参/null 时可免二次请求直接复用） */
  resultHost?: ResponseHost
}

/** 沙箱侧挂载点 */
type Mount =
  | { readonly obj: 'java' }
  | { readonly obj: 'cookie'; readonly as: string }
  | { readonly obj: 'source'; readonly as: string }
  | { readonly obj: 'cache'; readonly as: string }

/** 表行 make 的返回签名约束（具体参数类型逐行精确声明，供 JavaBridge 推导） */
type HostFn = (...args: never[]) => unknown

/** 异步行在沙箱侧的同步桥壳形态（`asyncBridgeSource` 按它生成源码）：`body` 数据面是 body 串；`response`
 *  需 `materialize` 包成响应方法壳；`raw` 数据面即脚本要的形状；`connect` 额外包 `raw()/url()` 同值的壳。 */
export type BridgeShape = 'body' | 'response' | 'responseList' | 'raw' | 'connect'

export interface AsyncBridgeSpec {
  shim: BridgeShape
  /** 直接挂在 `g.java` 上的属性名；null = 只经别的入口到达（`java.get` 双参 / `URL.openConnection`） */
  mountAs: string | null
  /** 证明该行可达写法会被 `SYNC_WORKER_RE` 认出的脚本片段（测试逐行钉住；认不出时主线程抛哨兵，脚本自己的
   *  try/catch 会把它吞成 undefined）。 */
  routeProbe: string
  /** 本行在 `SYNC_WORKER_RE` 里的那一支（松散正则原文）：必须作为**正则**认得出本行的 routeProbe
   *  （挂空即该行写法退化成主线程撞哨兵单点兜底）。 */
  routePattern: string
}

interface JavaMethod<N extends string, F extends HostFn> {
  readonly name: N
  /** sync（缺省）：宿主同步返回；async：返回 Promise（沙箱侧由 `bridge` 生成同步桥） */
  readonly mode?: 'async'
  readonly bridge?: AsyncBridgeSpec
  readonly mount: Mount
  /** 宿主实现工厂：闭包捕获 deps；返回的函数即桥方法（内部自带 String()/Number() 防御转换） */
  readonly make: (d: BridgeDeps) => F
}

export function method<N extends string, F extends HostFn>(
  name: N,
  mount: Mount,
  make: (d: BridgeDeps) => F,
  mode?: 'async',
  bridge?: AsyncBridgeSpec,
): JavaMethod<N, F> {
  return {
    name,
    ...(mode === undefined ? {} : { mode }),
    ...(bridge === undefined ? {} : { bridge }),
    mount,
    make,
  }
}
