#!/usr/bin/env node
/**
 * GitHub Release 正文生成器：发版工作流（`.github/workflows/release.yml`）把它的输出交给
 * `gh release create --notes-file`。
 *
 * 为什么不用 `--generate-notes`：它只列 PR / commit 标题，读者看不到「这一版改了什么、
 * 兼容窗口是什么、升级需要注意什么」。各事实只认各自唯一的主人，本脚本只做投影：
 * - 📋 版本与兼容 ← `package.json`（`name` / `version` / `peerDependencies["@deepseek-ai/dsh-tools"]` / `engines.node` / `dsh.compatibility.dshReleases`）
 * - ✨ 更新内容 ← `CHANGELOG.md` 该版条目原文；文中的 `ADR-NNNN` 补成 GitHub 可点链接
 * - ✅ 发布验证 ← 发版工作流实跑项；门链从 `scripts.gates` 原样投影，不抄第二份清单
 * - 📦 安装 ← 由 `name` / `version` 派生的安装命令；compare 链接的上一版取 `CHANGELOG.md` 的上一条目
 *
 * `CHANGELOG.md` 查不到当前版本条目或条目为空就直接退出，不编造正文。
 *
 * 用法：node scripts/release-notes.ts [--root <仓根>] [--version <版本>] <输出文件>
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = '用法：node scripts/release-notes.ts [--root <仓根>] [--version <版本>] <输出文件>'

/** `package.json` 里本脚本真正投影的那几格；其余字段一概不读。 */
interface PackageFacts {
  name?: string
  version?: string
  engines?: { node?: string }
  scripts?: Record<string, string>
  peerDependencies?: Record<string, string>
  repository?: { url?: string } | string
  dsh?: { compatibility?: { dshReleases?: Record<string, string> } }
}

interface Options {
  root: string
  version: string | undefined
  out: string
}

interface Section {
  body: string
  previous: string | undefined
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/** 取一格读数；缺失是脚本自己的 bug，直接炸，不拿 undefined 冒充正文。 */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) fail(`内部读数缺失：${what}`)
  return value
}

function parseArgs(argv: string[]): Options {
  let root = DEFAULT_ROOT
  let version: string | undefined
  let out: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--root' || arg === '--version') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) fail(`${arg} 缺参数\n${USAGE}`)
      index += 1
      if (arg === '--root') root = resolve(value)
      else version = value
    } else if (arg.startsWith('-')) {
      fail(`未知参数：${arg}\n${USAGE}`)
    } else if (out === undefined) {
      out = arg
    } else {
      fail(`多余参数：${arg}\n${USAGE}`)
    }
  }
  if (out === undefined) fail(USAGE)
  return { root, version, out }
}

/**
 * 解析 `CHANGELOG.md` 中指定版本的条目正文与上一版本。
 * 同时兼容 `## 0.13.0 — 2026-11-23` 与 `## [0.13.0] - 2026-11-23` 两种标题格式；
 * 文件顺序为从新到旧。
 */
function changelogSection(markdown: string, version: string): Section | undefined {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const headings = [...normalized.matchAll(/^## (?:\[([^\]]+)\]|(\S+))\s+(?:—|-)\s+.*$/gm)]
  const index = headings.findIndex((match) => (match[1] ?? match[2]) === version)
  if (index === -1) return undefined

  const current = must(headings[index], `${version} 的标题`)
  const start = must(current.index, `${version} 标题起点`) + must(current[0], `${version} 标题原文`).length
  const end =
    index + 1 < headings.length
      ? must(must(headings[index + 1], '下一条标题').index, '下一条标题起点')
      : normalized.length
  const body = normalized.slice(start, end).trim()
  if (body.length === 0) {
    fail(`CHANGELOG.md 里 ${version} 的条目为空；先补写发布记录再发。`)
  }
  const next = headings[index + 1]
  return { body, previous: next === undefined ? undefined : (next[1] ?? next[2]) }
}

/** 将 `package.json` 的 `repository` 字段规约为仓库 Web URL。 */
function repoWebUrl(repository: PackageFacts['repository']): string {
  const raw = typeof repository === 'string' ? repository : (repository?.url ?? '')
  return raw
    .trim()
    .replace(/^git\+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
}

/** 读取 ADR 篇号 → 相对仓根路径；现行篇优先，`docs/archive/adr/` 兜底。 */
function adrFileMap(root: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const dir of ['docs/archive/adr', 'docs/adr']) {
    try {
      for (const name of readdirSync(join(root, dir))) {
        const number = /^(\d{4})-.+\.md$/.exec(name)?.[1]
        if (number !== undefined) map.set(number, `${dir}/${name}`)
      }
    } catch {
      // 目录缺席：另一处仍可读。
    }
  }
  return map
}

/** 将正文中的 `ADR-NNNN` 补成 GitHub 可点链接；完整 Markdown 链接与行内代码原样保留。 */
function linkifyAdr(text: string, root: string, repoUrl: string): string {
  const files = adrFileMap(root)
  if (files.size === 0) return text
  return text.replace(
    /(`+[^`]*`+|\[[^\]]*\]\([^)]*\))|(?<![[`])\bADR-(\d{4})\b/g,
    (whole: string, protectedSpan: string | undefined, num: string): string => {
      if (protectedSpan !== undefined) return whole
      const file = files.get(num)
      return file === undefined ? whole : `[${whole}](${repoUrl}/blob/main/${file})`
    },
  )
}

function buildNotes({
  pkg,
  version,
  section,
  root,
}: {
  pkg: PackageFacts
  version: string
  section: Section
  root: string
}): string {
  if (!pkg.name) fail('package.json 缺 name：包名没处可指')
  const packageName = pkg.name
  const repoUrl = repoWebUrl(pkg.repository)
  if (!repoUrl) fail('package.json 缺 repository.url：compare 与 ADR 链接没处可指')
  const dshRange = pkg.peerDependencies?.['@deepseek-ai/dsh-tools']
  if (!dshRange) fail("package.json 缺 peerDependencies['@deepseek-ai/dsh-tools']：DSH 兼容窗口没处可指")
  const nodeRange = pkg.engines?.node
  if (!nodeRange) fail('package.json 缺 engines.node：Node 要求没处可指')
  const gates = pkg.scripts?.gates
  if (!gates) fail('package.json 缺 scripts.gates：发布验证的门链没处可指')

  const ledger = Object.entries(pkg.dsh?.compatibility?.dshReleases ?? {})
    .filter(([, status]) => status === 'compatible')
    .map(([ver]) => ver)
  const tarball = `${packageName.replace(/^@/, '').replace('/', '-')}-${version}.tgz`
  const tag = (ver: string): string => `V${ver}`

  const lines = [
    '## 📋 版本与兼容',
    '',
    `- 插件版本：\`${packageName}@${version}\``,
    `- DSH 兼容窗口：\`${dshRange}\`（\`peerDependencies["@deepseek-ai/dsh-tools"]\`）`,
    `- Node 要求：\`${nodeRange}\``,
  ]
  if (ledger.length > 0) {
    lines.push(
      `- 真机实测：DSH ${ledger.map((ver) => `\`${ver}\``).join('、')}（实测账本 \`dsh.compatibility.dshReleases\`；窗口内未列的版本未实测）`,
    )
  }
  lines.push(
    '',
    '## ✨ 更新内容',
    '',
    linkifyAdr(section.body, root, repoUrl),
    '',
    '## ✅ 发布验证',
    '',
    `- 本次发版工作流实跑并通过 \`pnpm gates\`（\`${gates}\`）与 Release tarball 挂载产物断言`,
    '- 真机验证与真链路门（`DSH_*`）不在 CI 内：真跑过的宿主代次见上「真机实测」',
    '',
    '## 📦 安装',
    '',
    'npm（推荐）：',
    '',
    '```bash',
    `dsh plugin --profile <profile> add ${packageName}@${version}`,
    '```',
    '',
    `离线安装包（下载本页资产 \`${tarball}\`，无需构建工具链）：`,
    '',
    '```bash',
    `dsh plugin --profile <profile> add ./${tarball}`,
    '```',
    '',
    `装完重启宿主；其余装法（Release URL / 从源码装）与兼容说明见 [README「安装」](${repoUrl}#安装)。`,
  )
  if (section.previous) {
    lines.push(
      '',
      `完整变更记录：[${tag(section.previous)}...${tag(version)}](${repoUrl}/compare/${tag(section.previous)}...${tag(version)})`,
    )
  }
  return `${lines.join('\n')}\n`
}

const options = parseArgs(process.argv.slice(2))
const pluginManifest = join(options.root, 'packages', 'plugin', 'package.json')
const workspaceManifest = join(options.root, 'package.json')
// 兼容两种仓形：workspace（packages/plugin 是发布包）与旧单包（根即发布包）。
const pluginPkg = JSON.parse(
  readFileSync(existsSync(pluginManifest) ? pluginManifest : workspaceManifest, 'utf8'),
) as PackageFacts
const workspacePkg = JSON.parse(readFileSync(workspaceManifest, 'utf8')) as PackageFacts
const pkg: PackageFacts = {
  ...pluginPkg,
  ...(workspacePkg.scripts === undefined ? {} : { scripts: workspacePkg.scripts }),
}
const version = options.version ?? pkg.version
if (!version) fail('package.json 缺 version，且未传 --version')
const changelog = readFileSync(join(options.root, 'CHANGELOG.md'), 'utf8')
const section = changelogSection(changelog, version)
if (!section) fail(`CHANGELOG.md 里没有 ${version} 的条目；按发版流程先写发布记录再发。`)

const notes = buildNotes({ pkg, version, section, root: options.root })
const out = resolve(options.out)
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, notes, 'utf8')
console.log(
  `Release 正文已写入 ${out}（${version}${section.previous ? `，上一版 ${section.previous}` : '，首个版本无 compare 段'}）`,
)
