import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { ScriptCompiler, isSyntaxError, rewriteRhinoParamShadowLet } from '@dsh-novel/engine/js-compiler.js'

describe('ScriptCompiler 预编译缓存与 Rhino 兼容重写', () => {
  it('compileBootstrap 命中返回同一 vm.Script，超过 4 条清空缓存', () => {
    const compiler = new ScriptCompiler()
    const s1 = compiler.compileBootstrap('var a = 1;')
    expect(compiler.compileBootstrap('var a = 1;')).toBe(s1)
    compiler.compileBootstrap('var b = 2;')
    compiler.compileBootstrap('var c = 3;')
    compiler.compileBootstrap('var d = 4;')
    compiler.compileBootstrap('var e = 5;')
    expect(compiler.compileBootstrap('var a = 1;')).not.toBe(s1)
  })

  it('compileJsLib 与 compileUserScript 按 LRU 命中并在满容量时淘汰最久未用', () => {
    const compiler = new ScriptCompiler(2, 2)

    const l1 = compiler.compileJsLib('function f1(){ return 1 }')
    expect(compiler.compileJsLib('function f1(){ return 1 }')).toBe(l1)
    const l2 = compiler.compileJsLib('function f2(){ return 2 }')
    expect(compiler.compileJsLib('function f1(){ return 1 }')).toBe(l1)
    compiler.compileJsLib('function f3(){ return 3 }')
    expect(compiler.compileJsLib('function f1(){ return 1 }')).toBe(l1)
    expect(compiler.compileJsLib('function f2(){ return 2 }')).not.toBe(l2)

    const u1 = compiler.compileUserScript('1 + 1')
    expect(compiler.compileUserScript('1 + 1')).toBe(u1)
    const u2 = compiler.compileUserScript('2 + 2')
    // 刷新 u1 热度后写入 u3，u2 被淘汰
    expect(compiler.compileUserScript('1 + 1')).toBe(u1)
    compiler.compileUserScript('3 + 3')
    expect(compiler.compileUserScript('1 + 1')).toBe(u1)
    expect(compiler.compileUserScript('2 + 2')).not.toBe(u2)

    compiler.clear()
    expect(compiler.compileUserScript('1 + 1')).not.toBe(u1)
  })

  it('compileWithRhinoFallback：透传非重声明语法错，仅对形参遮蔽重声明做词法降级', () => {
    const compiler = new ScriptCompiler()
    expect(() => compiler.compileWithRhinoFallback('const bad = ;')).toThrow()
    const ok = compiler.compileWithRhinoFallback('function g(key){ let key = "v"; return key } g("x")')
    expect(ok.code).toContain('var key = "v"')
    const ctx = vm.createContext({})
    expect(ok.script.runInContext(ctx)).toBe('v')
    expect(isSyntaxError(new SyntaxError('x'))).toBe(true)
    expect(isSyntaxError(new Error('x'))).toBe(false)
  })
})

describe('rewriteRhinoParamShadowLet 词法扫描与重写边界', () => {
  it('数字 / 字符串 / 模板字面量 / 自增之后的 `/` 识别为除法，不误吞后续 let 声明', () => {
    const samples = [
      'function f(key) { var n = 10 / 2; let key = n; return key }',
      'function f(key) { var n = "10" / 2; let key = n; return key }',
      'function f(key) { var n = `10` / 2; let key = n; return key }',
      'function f(key) { var x = 10; var n = x++ / 2; let key = n; return key }',
    ]
    for (const src of samples) {
      const out = rewriteRhinoParamShadowLet(src)
      expect(out, src).not.toBeNull()
      expect(out).toContain('var key = n')
    }
  })

  it('跳过字符串、注释与正则字面量内部，支持多形参重声明与模板插值表达式', () => {
    const src = [
      'function f(a, b) {',
      '  var s = "let a = 1";',
      '  // let b = 2',
      '  var r = /let a = 3/;',
      '  var t = `x/${/re/.test("re") ? 1 : 2}`;',
      '  let a = "A";',
      '  const b = "B";',
      '  return [s, r.source, t, a, b].join("|")',
      '}',
      'f(0, 0)',
    ].join('\n')
    const out = rewriteRhinoParamShadowLet(src)
    expect(out).not.toBeNull()
    if (out === null) throw new Error('词法重写应命中但返回了 null')
    expect(out).toContain('"let a = 1"')
    expect(out).toContain('// let b = 2')
    expect(out).toContain('/let a = 3/')
    expect(out).toContain('var a = "A"')
    expect(out).toContain('var b = "B"')
    const res: unknown = new vm.Script(out).runInContext(vm.createContext({}))
    expect(res).toBe('let a = 1|let a = 3|x/1|A|B')
  })

  it('顶层无函数形参匹配时回落降级顶层重声明，超过最大重写轮数返回 null', () => {
    expect(rewriteRhinoParamShadowLet('let x = 1; let x = 2;')).toBe('var x = 1; var x = 2;')
    const many = Array.from({ length: 18 }, (_, i) => `function f${i}(p${i}){ let p${i} = ${i}; }`).join('\n')
    expect(rewriteRhinoParamShadowLet(many)).toBeNull()
  })
})
