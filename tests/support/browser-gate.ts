import { fileURLToPath } from 'node:url'
import type { Locator } from 'playwright'

/** 只使用已安装的浏览器。DSH_EPUB_BROWSER 是本地脚本沿用的旧名。 */
export const BROWSER_GATE_ENABLED = process.env.DSH_BROWSER_GATE === '1' || process.env.DSH_EPUB_BROWSER === '1'

/** 交互夹具和生产组件一起打包，组件接口由 tsc 核对。jsdom 收集用例时不能预先加载 esbuild。 */
export async function browserFixture(entry: URL, globalName: string): Promise<string> {
  const { build } = await import('esbuild')
  const bundle = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    format: 'iife',
    globalName,
    write: false,
    target: 'chrome120',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const script = bundle.outputFiles[0]?.text
  if (!script) throw new Error(`没有生成浏览器测试脚本 ${globalName}`)
  return script
}

export async function box(locator: Locator) {
  const rect = await locator.boundingBox()
  if (!rect) throw new Error(`元素未显示 ${locator.toString()}`)
  return {
    ...rect,
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    center: rect.x + rect.width / 2,
  }
}
