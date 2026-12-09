import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 递归列出目录下的 `.ts` 文件（测试里扫源码用）。两处守卫各抄过一份，改成一处。 */
export function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return tsFiles(full)
    return entry.name.endsWith('.ts') ? [full] : []
  })
}
