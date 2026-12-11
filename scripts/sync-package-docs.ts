#!/usr/bin/env node
/**
 * 把仓根的 README / LICENSE 同步进 `packages/plugin`（发布包根）。
 *
 * 文档事实源只住仓根：GitHub 首页与 npm 包读同一份，不维护第二份抄本。
 * 这两份是**构建期产物**（`.gitignore` 里列出），`prepack` 先同步再打包。
 */
import { copyFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const plugin = join(root, 'packages', 'plugin')

for (const file of ['README.md', 'LICENSE']) {
  const from = join(root, file)
  if (!existsSync(from)) throw new Error(`缺发布文档：${from}`)
  copyFileSync(from, join(plugin, file))
}
