import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { load } from 'cheerio'
import { describe, expect, it } from 'vitest'

/**
 * 文档链接门（`AGENTS.md` 的「文档与 ADR」）：仓内 Markdown 互引一律写文件相对路径，且能按包含
 * 它的文件解析到磁盘上真实存在、大小写一致的文件；指本仓文件的 `blob` / `tree` / `raw` 绝对
 * 地址判红——它把 tag、旧版本页与 fork 上的读者送回 main。服务页（徽章、Actions、Issues、npm）
 * 仍用绝对地址，放行。
 *
 * 判据检查 Markdown 和内嵌 HTML 链接：围栏代码与行内代码里的写法是示例，不算。相对路径逐段比对磁盘
 * 大小写——GitHub 区分大小写、Windows 不区分，写错大小写本地能开、线上 404。
 *
 * 生成物按路径排除：`packages/plugin/README.md` 由 `prepack` 从仓根 README 复制、
 * `tests/replay/report.md` 由 `test:compat` 每次覆盖写，它们不是被评审的文档。
 */
const ROOT = process.cwd()

/** 与仓根 `.gitignore` 同口径：这些目录下的 `.md` 不是被评审的文档。 */
const SKIP_DIRS = new Set([
  '.git',
  '.pnpm-store',
  '.superpowers',
  '.task-scratch',
  '.tmp',
  '.worktrees',
  'coverage',
  'lib',
  'node_modules',
  'test-results',
])

const SKIP_FILES = new Set(['packages/plugin/README.md', 'tests/replay/report.md'])

const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i
const SELF_FILE_ROUTE = /^(?:blob|tree|raw)\//

interface LinkAt {
  readonly line: number
  readonly target: string
}

/** 折叠表格里的 HTML 链接也按所在文档解析。用 HTML 解析器区分真正的属性、注释和示例。 */
function htmlLinks(html: string): LinkAt[] {
  if (!/<(?:a|img)\s/i.test(html)) return []
  const $ = load(html, { sourceCodeLocationInfo: true })
  const links: LinkAt[] = []
  for (const element of $('a[href], img[src]').toArray()) {
    const target = $(element)
      .attr(element.name === 'a' ? 'href' : 'src')
      ?.trim()
    const line = element.sourceCodeLocation?.startLine
    if (line !== undefined && target !== undefined) links.push({ line, target })
  }
  return links
}

/** 留空代码围栏所在的行，让跨行 HTML 的源行号与原文件一致。 */
function linksIn(markdown: string): LinkAt[] {
  const links: LinkAt[] = []
  const lines = markdown.split('\n')
  let fence: string | undefined
  for (const [index, raw] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1]
    if (fence !== undefined || marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker?.startsWith(fence) && raw.trim() === marker) fence = undefined
      lines[index] = ''
      continue
    }
    const line = raw.replace(/(`+)([\s\S]*?)\1/g, '')
    lines[index] = line
    for (const match of line.matchAll(/\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1]
      if (target !== undefined) links.push({ line: index + 1, target })
    }
  }
  return links.concat(htmlLinks(lines.join('\n')))
}

/** 逐段核对磁盘上的真实大小写（Windows 上 `existsSync` 不区分）。 */
function caseExact(inside: string, root: string): boolean {
  let current = root
  for (const segment of inside.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue
    let names: string[]
    try {
      names = readdirSync(current)
    } catch {
      return false
    }
    if (!names.includes(segment)) return false
    current = join(current, segment)
  }
  return true
}

/** 相对目标按包含它的文件解析；返回问题描述，`undefined` 表示没问题。 */
function targetProblem(from: string, target: string, root: string): string | undefined {
  if (target.startsWith('#') || EXTERNAL.test(target)) return undefined
  const pathPart = target.split(/[#?]/)[0] ?? ''
  if (pathPart === '') return undefined
  if (pathPart.startsWith('/')) return '仓根绝对路径：GitHub 不按仓库根解析'
  const absolute = resolve(root, dirname(from), pathPart)
  const inside = relative(root, absolute)
  if (inside === '' || inside.startsWith('..')) return '解析到仓库之外'
  if (!existsSync(absolute)) return '目标文件不存在'
  if (statSync(absolute).isDirectory()) return '指向目录：链接应指具体文件'
  return caseExact(inside, root) ? undefined : '大小写与磁盘不一致：GitHub 区分大小写'
}

/** 本仓文件被写成 `blob` / `tree` / `raw` 绝对地址时判红；服务页地址放行。 */
function selfFileUrlProblem(target: string, repoUrl: string): string | undefined {
  if (!/^https?:/i.test(target) || !target.startsWith(`${repoUrl}/`)) return undefined
  return SELF_FILE_ROUTE.test(target.slice(repoUrl.length + 1)) ? '自指文件链接：改用相对路径' : undefined
}

function problemsIn(docs: Readonly<Record<string, string>>, root: string, repoUrl: string): readonly string[] {
  const problems: string[] = []
  for (const [file, text] of Object.entries(docs)) {
    for (const link of linksIn(text)) {
      const reason = selfFileUrlProblem(link.target, repoUrl) ?? targetProblem(file, link.target, root)
      if (reason !== undefined) problems.push(`${file}:${link.line} ${reason} → ${link.target}`)
    }
  }
  return problems
}

/**
 * 仓库地址从**发布清单**派生（仓根 `package.json` 是 private workspace，没有 `repository`）：
 * 取不到就抛，而不是让自指判据静默全过。
 */
function repoWebUrl(): string {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'packages/plugin/package.json'), 'utf8')) as {
    repository?: { url?: string }
  }
  const url = manifest.repository?.url ?? ''
  if (url === '') throw new Error('发布清单缺 repository.url：自指绝对地址判据会静默全过')
  return url
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
}

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) markdownFiles(join(dir, entry.name), out)
    } else if (entry.name.endsWith('.md')) {
      out.push(join(dir, entry.name))
    }
  }
  return out
}

/** 仓内相对路径统一用 `/`，与文档里写的链接同一形状。 */
const repoPath = (absolute: string): string => relative(ROOT, absolute).split(sep).join('/')

function repoDocs(): Record<string, string> {
  const docs: Record<string, string> = {}
  for (const absolute of markdownFiles(ROOT).sort()) {
    const file = repoPath(absolute)
    if (SKIP_FILES.has(file)) continue
    docs[file] = readFileSync(absolute, 'utf8')
  }
  return docs
}

describe('文档链接门', () => {
  it('真仓：相对链接按包含它的文件解析得到，且没有自指文件的绝对地址', () => {
    const docs = repoDocs()
    // 走查塌成空集时下面的 toEqual([]) 会静默通过，先钉住它确实读到了仓内文档。
    expect(Object.keys(docs)).toContain('README.md')
    expect(Object.keys(docs)).toContain('docs/adr/README.md')
    const problems = problemsIn(docs, ROOT, repoWebUrl())
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('HTML 只读取实际链接，并保留跨行标签的起始行号', () => {
    const doc = [
      '<!-- <a href="./comment.md">注释</a> -->',
      '<a href=./plain.md>无引号</a>',
      `<a title='see href="./example.md"' href="./real.md">其他属性</a>`,
      '<img',
      "  SRC='../more.png'>",
    ].join('\n')
    expect(linksIn(doc)).toEqual([
      { line: 2, target: './plain.md' },
      { line: 3, target: './real.md' },
      { line: 4, target: '../more.png' },
    ])
  })

  it('判据认得出缺失、大小写、目录、仓根与自指（负例）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-doc-links-'))
    try {
      // 自指判据拿真仓派生出的地址做负例：派生断了这里就少一条，不会假绿。
      const repoUrl = repoWebUrl()
      mkdirSync(join(dir, 'docs'))
      const doc = [
        '[ok](../b.md)',
        '[missing](../gone.md)',
        '[case](../B.md)',
        '[root](/b.md)',
        '[dir](../docs)',
        `[self](${repoUrl}/blob/main/b.md)`,
        `[service](${repoUrl}/actions/workflows/ci.yml)`,
        '[external](https://example.com/x.md)',
        '[anchor](#x)',
        '<a href="../b.md">OK</a>',
        '<tr><td><a href="./html-missing.md">missing</a></td></tr>',
        '<img alt="missing" src="../image-missing.png">',
        '`<a href="./example.md">example</a>`',
        '`[code](../gone.md)`',
        '```',
        '[fenced](../gone.md)',
        '<a href="./example.md">example</a>',
        '```',
      ].join('\n')
      writeFileSync(join(dir, 'docs', 'a.md'), doc)
      writeFileSync(join(dir, 'b.md'), '')
      const problems = problemsIn({ 'docs/a.md': doc }, dir, repoUrl)
      const text = problems.join('\n')
      // Markdown 和 HTML 都要能报错，行内代码和围栏示例除外。
      expect(problems).toHaveLength(7)
      expect(text).toContain('html-missing.md')
      expect(text).toContain('image-missing.png')
      expect(text).not.toContain('example.md')
      expect(text).toContain('gone.md')
      expect(text).toContain('B.md')
      expect(text).toContain('指向目录')
      expect(text).toContain('仓根绝对路径')
      expect(text).toContain('自指文件链接')
      expect(text).not.toContain('actions/workflows')
      expect(text).not.toContain('example.com')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
