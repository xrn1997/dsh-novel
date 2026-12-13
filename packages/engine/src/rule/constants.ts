import { braceRegion, jsRegionEnd, putRegionEnd } from '../grammar.js'

/**
 * 规则前端常量与受保护区掩码的**唯一住址**。
 *
 * - `TEMPLATE_MARK`：模板态标记（受保护区之外出现 `@get:{` 或字面 `{{`）。parser / semantic / printer 共用
 *   这一条；printer 旧副本的交替顺序是 `/{{|@get:\{/` 而消费点全是 `.test()`（无 `/g`），合并后行为中性。
 * - `XPATH_HEAD`：XPath 主导链的头判据（与旧前端入口的 `XPATH_HEAD` 同一条）。
 * - `maskRegions`：`<js>…</js>` 块 / 链内联 `js:` / `@put:{…}` 值区 / `{{…}}` 区各替换为**等长空格**——模板态
 *   判定只看区外标记。同序扫描 `jsRegionEnd` → `putRegionEnd` → `braceRegion`（端点判据全部复用
 *   `grammar.ts` 的既有符号，不在这里另写第二份扫描）。
 *
 * 为什么单点：parser（段切分与模板态）、semantic（分支模板判定）、printer（规范串的模板态/`@` 折叠）三处
 * 判据必须逐字节同义，各自留一份逐字抄本时改一处就会长成两种读法。旧前端入口的同名副本已随删旧退场
 * ——`FRONTEND_REVERSE_BANNED` 禁止求值期判据叶子反向 import 前端。
 */

/** 模板态标记：受保护区之外的 `@get:{` 或字面 `{{`。 */
export const TEMPLATE_MARK = /@get:\{|{{/

/** XPath 主导链的头：`@xpath:` / `//` / `.//` / `/`（大小写不敏感）。 */
export const XPATH_HEAD = /^(@xpath:|\/\/|\.\/\/|\/)/i

/** 受保护区掩码：三类区（js / put / 花括号）各替换为等长空格，区外字符原样保留。 */
export function maskRegions(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const jsEnd = jsRegionEnd(text, i)
    if (jsEnd !== null) {
      out += ' '.repeat(jsEnd - i)
      i = jsEnd
      continue
    }
    const putEnd = putRegionEnd(text, i)
    if (putEnd !== null) {
      out += ' '.repeat(putEnd - i)
      i = putEnd
      continue
    }
    const brace = braceRegion(text, i)
    if (brace !== null) {
      out += ' '.repeat(brace.end - i)
      i = brace.end
      continue
    }
    out += text.charAt(i)
    i++
  }
  return out
}
