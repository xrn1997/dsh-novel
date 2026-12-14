import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { makeTempDir, trackService } from '../temp-dir.js'

describe('凭据文件损坏的失败半径', () => {
  it('secrets.json 损坏：service 仍启动、列表可用、.bak 保留原文', async () => {
    const dir = await makeTempDir('novel-cred-corrupt-')
    const corrupt = '{"version":1,"entries":'
    await fs.writeFile(path.join(dir, 'secrets.json'), corrupt, 'utf8')

    const svc = trackService(
      await ReadingService.create({ dir, fetchImpl: async () => new Response('', { status: 404 }) }),
    )
    expect(svc.listPublicSources()).toEqual([])
    expect(await fs.readFile(path.join(dir, 'secrets.json.bak'), 'utf8')).toBe(corrupt)
  })
})
