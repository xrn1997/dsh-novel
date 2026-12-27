import { execFileSync, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { jsonOf, stringsAt, textAt } from './support/manifest.js'

const repo = process.cwd()
const plugin = path.join(repo, 'packages', 'plugin')
const manifest = jsonOf(path.join(plugin, 'package.json'))
const PLUGIN_ID = textAt(manifest, 'name')
const PLUGIN_VERSION = textAt(manifest, 'version')
const PROFILE = 'novel-smoke'

/** 每种安装方式独占临时 home。即使构建或 CLI 出错，也不读取、清理用户同名 profile。 */
function isolatedHost() {
  const home = mkdtempSync(path.join(tmpdir(), 'dsh novel-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const profile = path.join(home, 'profiles', PROFILE)
  const bundles = () => stringsAt(jsonOf(path.join(profile, 'package.json')), 'dsh', 'profile', 'bundles')

  function run(cmd: 'pnpm' | 'dsh', args: string[], cwd = repo) {
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: home }
    if (process.platform !== 'win32') return execFileSync(cmd, args, { cwd, env, encoding: 'utf8' })

    // Windows 通过 .cmd 启动。路径只经环境变量传入，保留空格及特殊字符。
    const argv = args.map((arg, i) => {
      const key = `DSH_INSTALL_ARG_${i}`
      env[key] = arg
      return `"%${key}%"`
    })
    return execSync(`${cmd} ${argv.join(' ')}`, { cwd, env, encoding: 'utf8' })
  }

  function roundTrip(target: string) {
    const command = ['plugin', '--profile', PROFILE]
    run('dsh', [...command, 'add', target])
    expect(bundles()).toContain(PLUGIN_ID)
    const installed = path.join(profile, 'node_modules', PLUGIN_ID)
    for (const file of ['lib/client.js', 'lib/pdf-worker.js', 'lib/markup-worker.js', 'cordis.patch.yml']) {
      expect(existsSync(path.join(installed, file)), file).toBe(true)
    }
    // 宿主 remove 解除认领，允许包文件暂留在 node_modules。
    run('dsh', [...command, 'remove', PLUGIN_ID])
    expect(bundles()).not.toContain(PLUGIN_ID)
  }

  return { home, run, roundTrip }
}

describe.skipIf(process.env.DSH_INSTALL_CHECK !== '1')('真装载链路', () => {
  it('从构建后的源码目录安装、挂载并移除', { timeout: 300_000 }, () => {
    const { run, roundTrip } = isolatedHost()
    // link 安装不触发对端 prepare，要显式构建。
    run('pnpm', ['build'])
    roundTrip(plugin)
  })

  it('从 Release 同名 tarball 安装、挂载并移除', { timeout: 300_000 }, () => {
    const { home, run, roundTrip } = isolatedHost()
    const output = run('pnpm', ['pack', '--pack-destination', home], plugin)
    const printed = output.trim().split(/\r?\n/).filter(Boolean).at(-1)
    if (!printed?.endsWith('.tgz')) throw new Error(`pnpm pack 的末行不是 tarball 路径：${printed ?? '<empty>'}`)
    const tgz = path.resolve(home, printed)
    expect(path.basename(tgz)).toBe(`${PLUGIN_ID.replace(/^@/, '').replace('/', '-')}-${PLUGIN_VERSION}.tgz`)
    roundTrip(tgz)
  })
})
