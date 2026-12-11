import type { CopyKey, Translate } from '../copy/index.js'

/** 伪装工作区根目录里的「布景文件」：不是书的内容，只让文件树与预览像一个真工程。
 *  内容全部是静态假数据；中文部分走文案表，JSON / 忽略名单这类结构文本留在本模块。 */

export type MoyuProjectFileId = 'gitignore' | 'changelog' | 'package' | 'tsconfig'
export type MoyuProjectFileIcon = 'git' | 'md' | 'json'

export interface MoyuProjectFile {
  readonly id: MoyuProjectFileId
  readonly name: string
  readonly icon: MoyuProjectFileIcon
  readonly kind: 'markdown' | 'code'
  /** 代码视图工具栏里的语言标记。 */
  readonly langKey: CopyKey
}

const FILES: Record<MoyuProjectFileId, MoyuProjectFile> = {
  gitignore: { id: 'gitignore', name: '.gitignore', icon: 'git', kind: 'code', langKey: 'reader.moyu.code.langText' },
  changelog: {
    id: 'changelog',
    name: 'CHANGELOG.md',
    icon: 'md',
    kind: 'markdown',
    langKey: 'reader.moyu.code.langText',
  },
  package: { id: 'package', name: 'package.json', icon: 'json', kind: 'code', langKey: 'reader.moyu.code.langJson' },
  tsconfig: { id: 'tsconfig', name: 'tsconfig.json', icon: 'json', kind: 'code', langKey: 'reader.moyu.code.langJson' },
}

export const MOYU_PROJECT_FILES: readonly MoyuProjectFile[] = [
  FILES.gitignore,
  FILES.changelog,
  FILES.package,
  FILES.tsconfig,
]

export function moyuProjectFileOf(id: MoyuProjectFileId): MoyuProjectFile {
  return FILES[id]
}

const GITIGNORE_TEXT = 'node_modules/\ndist/\n*.log\n.DS_Store\n'

const PACKAGE_TEXT = `{
  "name": "novel-lab",
  "private": true,
  "version": "0.3.12",
  "type": "module",
  "scripts": {
    "build": "tsc -p .",
    "check": "tsc --noEmit"
  }
}
`

const TSCONFIG_TEXT = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "strict": true,
    "noEmit": true
  },
  "include": ["chapters"]
}
`

export function moyuProjectFileContent(t: Translate, id: MoyuProjectFileId): string {
  if (id === 'changelog') return t('reader.moyu.projectFile.changelog')
  if (id === 'gitignore') return GITIGNORE_TEXT
  if (id === 'package') return PACKAGE_TEXT
  return TSCONFIG_TEXT
}
