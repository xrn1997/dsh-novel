'use strict'

/**
 * `eslint-plugin-boundaries` 的解析器适配（`eslint-import-resolver-node` 认不出本仓的写法）。
 *
 * 为什么需要：仓内 import 一律写 `.js` 后缀而磁盘上是 `.ts`（NodeNext 风格），三个私有
 * workspace 包经 `package.json` 的 `exports` 把 `@dsh-novel/x/*.js` 映射到 `packages/x/src/*.ts`。
 * 宿主自带的 node 解析器只认 `.js/.json/.node`，两处都解析不动——解析不动的目标会被当成
 * 「未知本地面」，方向规则于是对它们静默失明。这里只补这一小截：相对 specifier 与三个
 * workspace 前缀；其余（npm 包、`node:` 内建）交回默认口径（boundaries 自己按来源判外部/内建）。
 */

const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')

/** workspace 包前缀 → 源码目录（与 `pnpm-workspace.yaml` 的三个包一一对应） */
const WORKSPACE = new Map([
  ['@dsh-novel/shared', 'packages/shared/src'],
  ['@dsh-novel/engine', 'packages/engine/src'],
  ['@dsh-novel/epub', 'packages/epub/src'],
  ['@dsh-novel/server', 'packages/server/src'],
  ['@dsh-novel/client', 'packages/client/src/src'],
])

/** 试过的扩展名顺序：`.ts` 在前——`.js` 是写法，不是磁盘事实 */
const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']

/** 把去掉后缀的 stem 落到真实文件；桶形（`x/index.ts`）与文件同权 */
function fileOf(stem) {
  for (const ext of EXTENSIONS) {
    if (fs.existsSync(stem + ext)) return stem + ext
  }
  for (const ext of EXTENSIONS) {
    const index = path.join(stem, `index${ext}`)
    if (fs.existsSync(index)) return index
  }
  return null
}

const stripExtension = (spec) => spec.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '')

exports.interfaceVersion = 2

exports.resolve = function resolve(source, file) {
  for (const [prefix, dir] of WORKSPACE) {
    if (source === prefix || source.startsWith(`${prefix}/`)) {
      const rest = stripExtension(source.slice(prefix.length).replace(/^\/+/, ''))
      const resolved = fileOf(path.join(ROOT, dir, rest))
      return resolved === null ? { found: false } : { found: true, path: resolved }
    }
  }
  if (!source.startsWith('.')) return { found: false }
  const resolved = fileOf(stripExtension(path.resolve(path.dirname(file), source)))
  return resolved === null ? { found: false } : { found: true, path: resolved }
}
