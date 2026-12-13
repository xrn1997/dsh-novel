#!/usr/bin/env node
/**
 * 把仓根的 README / LICENSE 与 README 截图同步进 `packages/plugin`（发布包根）。
 *
 * 文档事实源只住仓根：GitHub 首页与 npm 包读同一份，不维护第二份抄本。
 * `README.md` / `LICENSE` 是**构建期产物**（`.gitignore` 里列出），`prepack` 先同步再打包；截图规则见下方。
 */
import { copyFileSync, cpSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const plugin = join(root, 'packages', 'plugin')

for (const file of ['README.md', 'LICENSE']) {
  const from = join(root, file)
  if (!existsSync(from)) throw new Error(`缺发布文档：${from}`)
  copyFileSync(from, join(plugin, file))
}

/**
 * 截图有两处读口，所以包内那份是**入库镜像**而不是纯构建产物：
 * npm 页面按包根解析 README 里的相对路径；市场按条目 URL（`packages/plugin`）读包内的
 * `screenshots.json`，指不到的图在 GitHub 上就是 404。仓根 `docs/screenshots` 仍是唯一
 * 事实源，这里在 pack 前把镜像刷新一遍；两侧一致性由 `tests/packaging.test.ts` 钉住，
 * 所以改完图要把刷新结果一起提交。
 */
const screenshots = join(plugin, 'docs', 'screenshots')
rmSync(screenshots, { recursive: true, force: true })
cpSync(join(root, 'docs', 'screenshots'), screenshots, { recursive: true })
