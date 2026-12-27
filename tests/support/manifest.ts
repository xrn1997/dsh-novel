import { readFileSync } from 'node:fs'

/**
 * `package.json` / locale 文件的读数面：`JSON.parse` 交出来的是 unknown，这里按路径逐段取。
 * 这是**发布产物清单门**，所以取法必须是「取不到就抛」——静默读到 undefined 会让下面的
 * toBe 断言变成「两个 undefined 相等」的假绿。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function at(root: unknown, ...path: string[]): unknown {
  let cur = root
  for (const key of path) {
    if (!isRecord(cur)) throw new Error(`清单路径 ${path.join('.')} 在 ${key} 处不是对象`)
    if (!(key in cur)) throw new Error(`清单缺键：${path.join('.')}`)
    cur = cur[key]
  }
  return cur
}

export function textAt(root: unknown, ...path: string[]): string {
  const value = at(root, ...path)
  if (typeof value !== 'string') throw new Error(`清单 ${path.join('.')} 不是字符串`)
  return value
}

export function recordAt(root: unknown, ...path: string[]): Record<string, unknown> {
  const value = at(root, ...path)
  if (!isRecord(value)) throw new Error(`清单 ${path.join('.')} 不是对象`)
  return value
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

export function stringsAt(root: unknown, ...path: string[]): string[] {
  const value = at(root, ...path)
  if (!isStringArray(value)) throw new Error(`清单 ${path.join('.')} 不是字符串数组`)
  return value
}

export const jsonOf = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'))
