import { describe, expect, it, vi } from 'vitest'
import { loadAgentToolRegistry } from '@dsh-novel/server/tools/agent-surface.js'

/**
 * 取不到分面注册表时**必须回 undefined 而不是抛**：旧宿主的 dsh-tools 没有 `./pipeline` 子路径或没有
 * `AgentToolRegistry` 导出，装载期这一手如果抛出去，插件整棵树都挂不上——退化常驻那条后备根本没机会跑。
 * 这一格用 mock 把 import 打崩来验（真模块在编译所依里是在的，验不到旧宿主的形状）。
 */
vi.mock('@deepseek-ai/dsh-tools/pipeline', () => {
  throw new Error('旧宿主没有这个子路径')
})

describe('loadAgentToolRegistry：取不到时退化', () => {
  it('import 失败 → undefined（交调用方走旧路径），不向上抛', async () => {
    await expect(loadAgentToolRegistry()).resolves.toBeUndefined()
  })
})
