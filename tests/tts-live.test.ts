import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'tts-live.ts')

/**
 * `scripts/` 的审计脚本由 `node` 原生类型剥离直接跑（机制与后果住 `docs/development.md`
 * 「已知的环境坑」）。tsc 照收、Node 剥不动的语法（如装饰器）只有真跑一次才现形，而真链路
 * 审计要联网、缺构建产物还会提前退，所以这里只钉最狭的一格：**这个文件 Node 能执行**。
 * `--help` 在读构建产物与数据根之前就退出，不需要 `pnpm build`。
 */
describe('tts-live：脚本能被 node 原生类型剥离执行', () => {
  it('--help 打印用法并以 0 退出', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('用法: node scripts/tts-live.ts')
    expect(result.stdout).toContain('退出码: 0 可用 / 1 不可用 / 2 未测或没跑成。')
  })
})
