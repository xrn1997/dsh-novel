import type { Facet, ParsedRule, RuleUsage } from '@dsh-novel/engine/types.js'

/**
 * 规则前端 conformance **语料 C**（characterization 基线，入库）：一张「规则串 → 现状产物」的冻结表。
 *
 * 为什么钉「现状」而不是「应有」：本轮要在不改语义的前提下换掉编译器前端，等价性只能对着删旧前唯一入口
 * **真跑出来的**产物判。故每条 `expect` 都是 2026-12-04 用删旧前唯一入口（当时 `parseRule`，后由 T1 收编为
 * `compileRulePlan`）跑一遍后由生成器抄录冻结的，不是读代码推的；看着不对的形态也照抄
 * （如 `<js>` 块被 `##` 替换尾整段吞进 pattern、裸 `+` 在 value 用途落成选择器）——修它们是 P2
 * 的判决，不是本表的职责。
 *
 * 形状约束（Task 2 要把它 `JSON.stringify` 成语料 JSON 落到本机过程目录（不入库），`.mjs` differ 直接读）：
 * 纯 JSON 可序列化数据，无函数/类/运行期计算。`usage` 每条显式写出（runner 的缺省虽是 `'list'`，
 * 表不依赖缺省值），只有 JSON 模式那条带 `mode: 'json'`。
 *
 * 消费方：Task 5/7/9/10 经 `tests/engine/rule-conformance.test.ts` 的同一入口回放。新增/改期望必须
 * 重跑现量，并写明是哪条行为变了——否则这张表就从「现量」退化成「史书」。
 *
 * 2026-12-05 语义修复（区间排除收进 `ExcludeSpec`，理由见 `ADR-0148`）：`d-exclude-bracket-range` 是按
 * 修复后的现量重取的新用例；`d-exclude-bracket`（字母形态 `li[!a:b]`）的期望不动——它仍落隐式 CSS。
 *
 * 2026-12-05 用法门控（`:` 开头的整链 AllInOne 只属 list 用途，理由见 `ADR-0149`）：`e-value-leading-pseudo`
 * 与 `e-allinone-list-multistage` 是按门控后的现量重取的新用例；`a-allinone`（list 用途）的期望不动。
 *
 * 2026-12-06 P4 按语料 A 拒收桶补取：覆盖门（`DSH_RULE_COVERAGE=1`）暴露现库 10 条 / 8 源的裸数字段与
 * 4 条 / 4 源的 `{baseUrl}` 占位符段没有 conformance 代表，按本机覆盖报告 `rejects[].sample` 的原文在表尾
 * 追加 `p4-coverage-unknown-hash` / `p4-coverage-unknown-brace`（追加在表尾：插中部会位移 printer fuzz 的
 * 固定变体序）。两条期望是旧前端入口的现量真跑值（同 name/facet/segmentIndex 口径），不是推的。
 */
export interface ConformanceCase {
  /** 稳定标识：Task 2 按 id 落 cases.json；改 id 等于换 corpus 条目，别随规则串一起改 */
  id: string
  /** 被测规则串原文（含空白与换行——解析面的空白裁剪也是被钉住的现状） */
  rule: string
  /** 用途：同串在 value/list 下链尾未知词语义不同（value = HTML 属性名、list = CSS），故每条都显式记下 */
  usage?: RuleUsage
  /** JSON 模式：整支一条 JSONPath，不按选择器/段语法切分 */
  mode?: 'json'
  /** 二选一：解析产物的完整深相等值，或解析期拒错的类名 + 段级定位（facet/segmentIndex） */
  expect: { kind: 'plan'; plan: ParsedRule } | { kind: 'throw'; name: string; facet: Facet; segmentIndex: number }
}

export const CASES: ConformanceCase[] = [
  // ── A · 段十种 kind：default / css / jsonpath / xpath / allinone / js（at-js 与 inline）/ put / getvar / literal / regexRow ──
  // default 段：白名单词、无实参、无位置后缀时 `arg: null` 与 `index: null` 都在场（不是省略字段）
  {
    id: 'a-default-value',
    rule: 'text',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'default', mode: 'text', arg: null, index: null }], raws: ['text'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // default 选择段 + 取值段；`.0` 位置后缀进 index
  {
    id: 'a-default-chain',
    rule: 'class.odd.0@text',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'odd', index: { kind: 'index', value: 0 } },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.odd.0', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // 显式 `@css:` 前缀 → css 段（raws 记剥前缀后的原文）
  {
    id: 'a-css',
    rule: '@css:li.clearfix',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: 'li.clearfix' }], raws: ['css:li.clearfix'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `$.` 开头 → jsonpath 段（路径一字不动）
  {
    id: 'a-jsonpath',
    rule: '$.info.Datas',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'jsonpath', path: '$.info.Datas' }], raws: ['$.info.Datas'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `//` 开头 → 整条 xpath 段（斜杠属性步留在 path 内）
  {
    id: 'a-xpath',
    rule: '//div[@id="x"]/a/@href',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'xpath', path: '//div[@id="x"]/a/@href' }], raws: ['//div[@id="x"]/a/@href'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 首字符 `:` → 整链一条 AllInOne 正则段，flags 恒空串
  {
    id: 'a-allinone',
    rule: ':href="(/read[^"]*html)">([^<]*)',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'allinone', pattern: 'href="(/read[^"]*html)">([^<]*)', flags: '' }],
            raws: [':href="(/read[^"]*html)">([^<]*)'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `@js:` 是链尾段（at-js），其前的选择/取值段照常切
  {
    id: 'a-js-at',
    rule: '@css:.x@text@js:result.replace(/a/,"b")',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: '.x' },
              { kind: 'default', mode: 'text', arg: null, index: null },
              { kind: 'js', code: 'result.replace(/a/,"b")', form: 'at-js' },
            ],
            raws: ['css:.x', 'text', 'js:result.replace(/a/,"b")'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `<js>…</js>` 块形态（inline）
  {
    id: 'a-js-inline',
    rule: '<js>result + "!"</js>',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          { segments: [{ kind: 'js', code: 'result + "!"', form: 'inline' }], raws: ['<js>result + "!"</js>'] },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@put:` 段只记 pairsRaw，不产出新值
  {
    id: 'a-put',
    rule: '@put:{bid:"123"}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'put', pairsRaw: '{bid:"123"}' }], raws: ['put:{bid:"123"}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@get:{…}` 花括号形态只剥括号，name 是体内文本
  {
    id: 'a-getvar',
    rule: '@get:{n}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'getvar', name: 'n' }], raws: ['@get:{n}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `{{…}}` 或 URL 形态 → 模板字面段，整段原样进 AST
  {
    id: 'a-literal',
    rule: 'https://example.com/list/{{page}}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'literal', raw: 'https://example.com/list/{{page}}' }],
            raws: ['https://example.com/list/{{page}}'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 支内含 `$1`/`$2` → 整支行模板段（regexRow），不再按规则解析
  {
    id: 'a-regexrow',
    rule: '第$1章 $2',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'regexRow', raw: '第$1章 $2' }], raws: ['第$1章 $2'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `$0` = 整段匹配：任何 `$n` 标记都让整支成为行模板段（raws 记原文）
  {
    id: 'a-regexrow-zero',
    rule: '$0',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'regexRow', raw: '$0' }], raws: ['$0'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // ── B · 三种组合符各一 + 混用拒：|| → first / && → and / %% → zip；混用是解析期错（段号 0）──
  // `||` → first（首个命中即停）
  {
    id: 'b-first',
    rule: 'text||html',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          { segments: [{ kind: 'default', mode: 'text', arg: null, index: null }], raws: ['text'] },
          { segments: [{ kind: 'default', mode: 'html', arg: null, index: null }], raws: ['html'] },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `&&` → and（逐支都要命中）
  {
    id: 'b-and',
    rule: 'text&&href',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          { segments: [{ kind: 'default', mode: 'text', arg: null, index: null }], raws: ['text'] },
          { segments: [{ kind: 'default', mode: 'href', arg: null, index: null }], raws: ['href'] },
        ],
        combinator: 'and',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `%%` → zip
  {
    id: 'b-zip',
    rule: 'text%%href',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          { segments: [{ kind: 'default', mode: 'text', arg: null, index: null }], raws: ['text'] },
          { segments: [{ kind: 'default', mode: 'href', arg: null, index: null }], raws: ['href'] },
        ],
        combinator: 'zip',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 混用连接符 → 解析期 UnsupportedRuleError；段号取现抛真值
  {
    id: 'b-mixed-reject',
    rule: 'a||b&&c',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 0 },
  },
  // ── C · ## 替换尾：多步 / ### OnlyOne / 奇数残项 / 空替换尾 ──
  // `##` 尾两两配对成替换步
  {
    id: 'c-tail-multi',
    rule: 'class.item@text##甲##乙##丙##丁',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'item', index: null },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [
          { pattern: '甲', flags: '', replacement: '乙' },
          { pattern: '丙', flags: '', replacement: '丁' },
        ],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 以 `##` 开头 → branches 为空（独立净化：对 all 结果整体替换）；`###` 置 onlyOne 并把尾 # 剥掉
  {
    id: 'c-tail-onlyone',
    rule: '##:author"[^"]+"([^"]*)##$1###',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: ':author"[^"]+"([^"]*)', flags: '', replacement: '$1' }],
        onlyOne: true,
        usage: 'value',
      },
    },
  },
  // 奇数残项非空 → 只收 pattern、replacement 为空串（不丢也不猜）
  {
    id: 'c-tail-odd',
    rule: 'all##甲##乙##丙',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'default', mode: 'all', arg: null, index: null }], raws: ['all'] }],
        combinator: 'first',
        reverse: false,
        replaces: [
          { pattern: '甲', flags: '', replacement: '乙' },
          { pattern: '丙', flags: '', replacement: '' },
        ],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 空替换尾（replacement 空串）不被空白段过滤吃掉
  {
    id: 'c-tail-empty-replacement',
    rule: '.chapter-content@html##<!--[\\s\\S]*?-->##',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: '.chapter-content' },
              { kind: 'default', mode: 'html', arg: null, index: null },
            ],
            raws: ['.chapter-content', 'html'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: '<!--[\\s\\S]*?-->', flags: '', replacement: '' }],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── D · 位置索引与 ! 排除：闭区间（含 step）/ 负索引 / 多条目 / 整数排除 / 两语法互斥 ──
  // 方括号闭区间 `[-1:0]`：AST 不带 step（求值层按方向自动 -1）；list 用途回落 css 段
  {
    id: 'd-index-range-list',
    rule: 'li[-1:0]',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'css', selector: 'li', index: { kind: 'range', from: -1, to: 0 } }],
            raws: ['li[-1:0]'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // 同串在 value 用途：链尾裸词 `li` 按 HTML 属性名读 → attr 段（usage 影响的不止 usage 字段）
  {
    id: 'd-index-range-value',
    rule: 'li[-1:0]',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'default', mode: 'attr', arg: 'li', index: { kind: 'range', from: -1, to: 0 } }],
            raws: ['li[-1:0]'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 段内负索引 `.-2`（不是链首反序）
  {
    id: 'd-index-negative',
    rule: 'tag.a.-2',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'default', mode: 'tag', arg: 'a', index: { kind: 'index', value: -2 } }],
            raws: ['tag.a.-2'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 显式 step 只在写明时进 AST
  {
    id: 'd-index-range-step',
    rule: 'tag.div[0:4:2]',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'default', mode: 'tag', arg: 'div', index: { kind: 'range', from: 0, to: 4, step: 2 } }],
            raws: ['tag.div[0:4:2]'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 多条目并集：方括号 `[0,2]` 收 multi
  {
    id: 'd-index-multi',
    rule: 'tag.a[0,2]',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              {
                kind: 'default',
                mode: 'tag',
                arg: 'a',
                index: {
                  kind: 'multi',
                  entries: [
                    { kind: 'index', value: 0 },
                    { kind: 'index', value: 2 },
                  ],
                },
              },
            ],
            raws: ['tag.a[0,2]'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `!` 排除按 `:` 分隔整数，负号保留
  {
    id: 'd-exclude-colon',
    rule: 'tag.a!0:-1',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'default', mode: 'tag', arg: 'a', index: null, exclude: [0, -1] }],
            raws: ['tag.a!0:-1'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `[!a:b]` 含字母 → 不认成排除/索引语法；现状落成 css 选择器（不抛错），照抄现状
  {
    id: 'd-exclude-bracket',
    rule: 'li[!a:b]',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: 'li[!a:b]' }], raws: ['li[!a:b]'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 数字区间条目 → `ExcludeSpec` 的 range 条目（闭区间；字母形态不认，仍落隐式 CSS）
  {
    id: 'd-exclude-bracket-range',
    rule: 'li[!1:3]@text',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: 'li', exclude: [{ kind: 'range', from: 1, to: 3 }] },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['li[!1:3]', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // 位置索引与 `!` 排除混写 → 解析期拒（两语法互斥，唯一判据在 classifyDefault）
  {
    id: 'd-index-exclude-conflict',
    rule: 'class.item.0!1',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 0 },
  },
  // ── E · 链首前缀：@css: / @xpath: / @json: / @js: / @put: / @get: / @@ / - 反序 / + 列表入口（仅 list 用途剥）──
  // `@css:` 前缀剥后成 css 段
  {
    id: 'e-prefix-css',
    rule: '@css:.x',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: '.x' }], raws: ['css:.x'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@XPath:` 前缀大小写不敏感 → xpath 段（path 剥前缀）
  {
    id: 'e-prefix-xpath',
    rule: '@XPath:.//a/text()',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'xpath', path: './/a/text()' }], raws: ['@XPath:.//a/text()'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@JSON:` 前缀大小写不敏感 → jsonpath 段（归一后路径）
  {
    id: 'e-prefix-json',
    rule: '@JSON:$.a.b',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'jsonpath', path: '$.a.b' }], raws: ['JSON:$.a.b'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 链首 `@js:` 吞整条链（代码里的 `||` 是 JS 运算，不是组合符）
  {
    id: 'e-prefix-js',
    rule: '@js:var k = key || "";\nreturn k',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'js', code: 'var k = key || "";\nreturn k', form: 'at-js' }],
            raws: ['js:var k = key || "";\nreturn k'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@put:` 链首 → put 段
  {
    id: 'e-prefix-put',
    rule: '@put:{k:"v"}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'put', pairsRaw: '{k:"v"}' }], raws: ['put:{k:"v"}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@get:` 无花括号形态 → getvar
  {
    id: 'e-prefix-get',
    rule: '@get:n',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'getvar', name: 'n' }], raws: ['get:n'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `@@` 在段内先剥一个 `@`；raws 记剥前原文（「@@<rule> 强制按 Default 处理」形态）
  {
    id: 'e-prefix-atat',
    rule: '@@css:.x',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: '.x' }], raws: ['@css:.x'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // 链首 `-` 剥成 reverse 标志，不误伤段内负索引
  {
    id: 'e-prefix-minus',
    rule: '-class.item@text',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'item', index: null },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: true,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // list 用途剥 `+`（历史列表入口标记），链体照常解析
  {
    id: 'e-prefix-plus-list',
    rule: '+class.item@text',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'item', index: null },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // value 用途不剥 `+`：`+` 是 CSS 特征字符 → 落成 css 选择器（与上一条同串不同产物）
  {
    id: 'e-prefix-plus-value',
    rule: '+class.item@text',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: '+class.item' },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['+class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── F · 受保护区：区内 ## / || / @ 是值内文本，不是规则级分隔符 ──
  // js 块内的 `||` 与 `##` 都是代码文本，不是规则级连接符/替换尾
  {
    id: 'f-protect-js',
    rule: '<js>a||b##c</js>',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'js', code: 'a||b##c', form: 'inline' }], raws: ['<js>a||b##c</js>'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `{{…}}` 区内的 `||` 不切分支；整段按模板字面段产出
  {
    id: 'f-protect-brace',
    rule: '{{a||b}}',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'literal', raw: '{{a||b}}' }], raws: ['{{a||b}}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `@put:{…}` 值区先整块剥离，区内 `##` 不切替换尾
  {
    id: 'f-protect-put',
    rule: '@put:{k##v}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'put', pairsRaw: '{k##v}' }], raws: ['put:{k##v}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `{{…}}` 区内的 `@`（含 `@@` 与 `@text`）都不切段——插值先于任何 `@` 切分
  {
    id: 'f-protect-brace-at',
    rule: '{{@@h1@text}}',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'literal', raw: '{{@@h1@text}}' }], raws: ['{{@@h1@text}}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `@put:{…}` 值内的 `@` 与 `||` 都是值内规则文本：不切段、不切分支、不当连接符
  {
    id: 'f-protect-put-at',
    rule: '@put:{n:"[property$=og:title]@content",l:"[a]@content||[b]@content"}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [{ kind: 'put', pairsRaw: '{n:"[property$=og:title]@content",l:"[a]@content||[b]@content"}' }],
            raws: ['put:{n:"[property$=og:title]@content",l:"[a]@content||[b]@content"}'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── G · 模板态：受保护区外的 {{…}} / @get:{…} 让整支按字面段产出（@ 不切段）──
  // 受保护区外出现 `@get:{…}` → 整支模板态：纯文本段 + `@` 不切段，整段按字面
  {
    id: 'g-template-literal',
    rule: '最近更新：@get:{time}',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'literal', raw: '最近更新：@get:{time}' }], raws: ['最近更新：@get:{time}'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── H · 带段级定位的拒错（facet 恒 rule，segmentIndex 是现抛真值）：全角冒号 / <<js> 笔误 ──
  // `.author.1@text：` 尾部全角冒号：段 1「text：」无法识别（现抛真值，段号不预测）
  {
    id: 'h-reject-fullwidth-colon',
    rule: '.author.1@text：',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 1 },
  },
  // `<<js>` 笔误 =「游离 `<`」+ 合法 `<js>…</js>` 块：块被整块跳过，首段只剩 `<`（段 0）
  {
    id: 'h-reject-double-angle-js',
    rule: '<<js>\nconst requestHeader = {\n    "client-device": "0a88"\n}\nreturn requestHeader\n</js>',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 0 },
  },
  // ── I · Review Focus 2：空串 / 纯空白 / 裸前缀（@、-、+）的现状；+ 的结局随 usage 变 ──
  // 空串 → 零分支、不炸（与「剥空」同路）
  {
    id: 'rf2-empty',
    rule: '',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: { branches: [], combinator: 'first', reverse: false, replaces: [], onlyOne: false, usage: 'list' },
    },
  },
  // 纯空白：parseTails 先 trim → 同上，零分支
  {
    id: 'rf2-whitespace',
    rule: '  \n  ',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: { branches: [], combinator: 'first', reverse: false, replaces: [], onlyOne: false, usage: 'list' },
    },
  },
  // 裸 `@`：切分段列表为空 → 零分支（不是抛错）
  {
    id: 'rf2-bare-at',
    rule: '@',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: { branches: [], combinator: 'first', reverse: false, replaces: [], onlyOne: false, usage: 'list' },
    },
  },
  // 裸 `-`：只置 reverse，链体剥空 → 零分支
  {
    id: 'rf2-bare-minus',
    rule: '-',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: { branches: [], combinator: 'first', reverse: true, replaces: [], onlyOne: false, usage: 'list' },
    },
  },
  // 裸 `+`（list）：`+` 被剥掉 → 零分支
  {
    id: 'rf2-bare-plus-list',
    rule: '+',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: { branches: [], combinator: 'first', reverse: false, replaces: [], onlyOne: false, usage: 'list' },
    },
  },
  // 裸 `+`（value）：不剥，`+` 构成选择器特征 → css 选择器「+」（现状如此）
  {
    id: 'rf2-bare-plus-value',
    rule: '+',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: '+' }], raws: ['+'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── J · Review Focus 3：selector##pat<js>x</js> —— 替换尾之后的 js 块另起一片（片级尾，2026-12-06 重取）──
  // 首个 `##` 之后的 `<js>` 块不再被吞进 pattern：替换尾先作用于被截文本，js 以替换后的结果为种子独立成片
  // 求值。旧期望（整块进 pattern、js 不跑）是片级尾修复前的现量，只在真修时按现量重取（见 ADR-0156）。
  {
    id: 'rf3-js-block-swallowed',
    rule: 'class.item@text##广告<js>result.replace(/广告/g,"")</js>',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'item', index: null },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: '广告', flags: '', replacement: '' }],
        onlyOne: false,
        usage: 'value',
        pieces: [
          {
            branches: [
              {
                segments: [
                  { kind: 'default', mode: 'class', arg: 'item', index: null },
                  { kind: 'default', mode: 'text', arg: null, index: null },
                ],
                raws: ['class.item', 'text'],
              },
            ],
            combinator: 'first',
            reverse: false,
            replaces: [{ pattern: '广告', flags: '', replacement: '' }],
            onlyOne: false,
          },
          {
            branches: [
              {
                segments: [{ kind: 'js', code: 'result.replace(/广告/g,"")', form: 'inline' }],
                raws: ['<js>result.replace(/广告/g,"")</js>'],
              },
            ],
            combinator: 'first',
            reverse: false,
            replaces: [],
            onlyOne: false,
          },
        ],
      },
    },
  },
  // ── K · Review Focus 4：同一条串在 value/list 下产物不同（不是只有 usage 字段在变）──
  // `bookId`（list）：隐式 CSS 回落 → css 选择器
  {
    id: 'rf4-attr-list',
    rule: 'bookId',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'css', selector: 'bookId' }], raws: ['bookId'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `bookId`（value）：链尾未知词按 HTML 属性名读 → attr 段
  {
    id: 'rf4-attr-value',
    rule: 'bookId',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'default', mode: 'attr', arg: 'bookId', index: null }], raws: ['bookId'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // `class`（list）：白名单词、无实参 → default(class, null, null)
  {
    id: 'rf4-known-mode-list',
    rule: 'class',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'default', mode: 'class', arg: null, index: null }], raws: ['class'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `class`（value）：白名单三词裸词在链尾按属性名读 → attr（「词本身两义」的裁决）
  {
    id: 'rf4-known-mode-value',
    rule: 'class',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'default', mode: 'attr', arg: 'class', index: null }], raws: ['class'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── L · JSON 模式：整支一条 JSONPath，不按选择器/段语法切分 ──
  // `mode: json`：整支一条 JSONPath（raws 保留原文，path 归一补 `$.`）
  {
    id: 'json-mode-bare',
    rule: 'data[*]',
    usage: 'list',
    mode: 'json',
    expect: {
      kind: 'plan',
      plan: {
        branches: [{ segments: [{ kind: 'jsonpath', path: '$.data[*]' }], raws: ['data[*]'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // ── M · 2026-12-05 用法门控（「`:` 开头只属 list 用途」与多阶段 `&&`，见 ADR-0149）──
  // 下面两条的 `e-` 前缀 id 沿用 brief 指定（稳定优先，改 id 等于换 corpus 条目），内容属 M 段。
  // value 用途：前导伪类按隐式 CSS 读（首段 css、末段是白名单取值段 href），不再整链 AllInOne
  {
    id: 'e-value-leading-pseudo',
    rule: ':contains(下一页)@href',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: ':contains(下一页)' },
              { kind: 'default', mode: 'href', arg: null, index: null },
            ],
            raws: [':contains(下一页)', 'href'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // list 用途：整链仍是单条 allinone 段，`&&` 原样留在 pattern 里（阶段切分在求值层，解析层不切）
  {
    id: 'e-allinone-list-multistage',
    rule: ':正文卷[\\s\\S]*?/dl&&href ="([^"]+)">([^<]+)',
    usage: 'list',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              {
                kind: 'allinone',
                pattern: '正文卷[\\s\\S]*?/dl&&href ="([^"]+)">([^<]+)',
                flags: '',
              },
            ],
            raws: [':正文卷[\\s\\S]*?/dl&&href ="([^"]+)">([^<]+)'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
        usage: 'list',
      },
    },
  },
  // `@js:` 内联段与规则级替换尾同链：`##` 仍按替换尾切（C4 characterization 钉子，来历见 ADR-0151）
  {
    id: 'a-js-at-inline-replace-tail',
    rule: 'a@js:code##p##r',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'css', selector: 'a' },
              { kind: 'js', code: 'code', form: 'at-js' },
            ],
            raws: ['a', 'js:code'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: 'p', flags: '', replacement: 'r' }],
        onlyOne: false,
        usage: 'value',
      },
    },
  },
  // ── N · 片级尾（`@js:` 同轴）：`##` 之后的 `@js:` 段另起一片、以片 1 结果为种子 ──
  // 与 `rf3-js-block-swallowed` 同一条语义的两个入口（`<js>` 块 / `@js:` 内联）；追加在表尾以避开
  // printer fuzz 的 PRNG 输入位移（P2b T5 教训：插表中部会让既有 fuzz 流整体漂移）。
  {
    id: 'a-js-at-inline-after-tail',
    rule: 'class.item@text##广告@js:result.replace(/广告/g,"")',
    usage: 'value',
    expect: {
      kind: 'plan',
      plan: {
        branches: [
          {
            segments: [
              { kind: 'default', mode: 'class', arg: 'item', index: null },
              { kind: 'default', mode: 'text', arg: null, index: null },
            ],
            raws: ['class.item', 'text'],
          },
        ],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: '广告', flags: '', replacement: '' }],
        onlyOne: false,
        usage: 'value',
        pieces: [
          {
            branches: [
              {
                segments: [
                  { kind: 'default', mode: 'class', arg: 'item', index: null },
                  { kind: 'default', mode: 'text', arg: null, index: null },
                ],
                raws: ['class.item', 'text'],
              },
            ],
            combinator: 'first',
            reverse: false,
            replaces: [{ pattern: '广告', flags: '', replacement: '' }],
            onlyOne: false,
          },
          {
            branches: [
              {
                segments: [{ kind: 'js', code: 'result.replace(/广告/g,"")', form: 'at-js' }],
                raws: ['js:result.replace(/广告/g,"")'],
              },
            ],
            combinator: 'first',
            reverse: false,
            replaces: [],
            onlyOne: false,
          },
        ],
      },
    },
  },
  // ── P4 按语料 A 拒收桶补取（2026-12-06）：覆盖门暴露的两个无代表形态，规则原文照 `rejects[].sample` 抄 ──
  // 裸数字段（`ruleSearch.kind` 现库 10 条 / 8 源）：default 段白名单之外 → 段 0
  {
    id: 'p4-coverage-unknown-hash',
    rule: '0',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 0 },
  },
  // `{baseUrl}` 占位符段（`ruleToc.chapterUrl` 现库 4 条 / 4 源）：白名单之外 → 段 0
  {
    id: 'p4-coverage-unknown-brace',
    rule: '{baseUrl}',
    usage: 'value',
    expect: { kind: 'throw', name: 'UnsupportedRuleError', facet: 'rule', segmentIndex: 0 },
  },
]
