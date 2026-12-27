import { promises as fs } from 'node:fs'
import { getEventListeners } from 'node:events'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { enterReadingDir } from '@dsh-novel/server/services/reading/reading-assembly.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { setLogSink } from '@dsh-novel/server/services/http/log.js'
import { makeTempDir } from '../../../temp-dir.js'
import { deferred, tick } from '../../../support/async.js'
import { must } from '../../../support/fixture.js'

/**
 * 书源写入交接（卸载收尾）：先让书源写任务等在途工作走完、结果落盘，再封注册表写闸；
 * 同数据根重建的新实例经 `create` 等这次交接完成——旧探针跨过停用时刻也改不到新清单。
 */

const SEARCH_HTML =
  '<html><body><div class="b"><a href="/book/1/">斗罗大陆</a><span>唐家三少</span></div></body></html>'
const HTML = { headers: { 'content-type': 'text/html; charset=utf-8' } }

const rawOf = (name: string, base: string) => ({
  bookSourceName: name,
  bookSourceUrl: base,
  searchUrl: `${base}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
})

describe('书源写入交接：同目录重启等在途写落盘并封闸', () => {
  it.each(['原路径', '目录别名', '模块重载'])('%s：旧探针在途时重建，导入 B 后重载保留 A、B', async (mode) => {
    const dir = await makeTempDir('novel-handover-')
    let nextDir = dir
    let NextService = ReadingService
    if (mode === '目录别名') {
      if (process.platform === 'win32') nextDir = dir.replace('novel-handover-', 'NOVEL-HANDOVER-')
      else {
        nextDir = path.join(await makeTempDir(), 'alias')
        await fs.symlink(dir, nextDir, 'dir')
      }
    } else if (mode === '模块重载') {
      vi.resetModules()
      NextService = (await import('@dsh-novel/server/services/reading/reading.js')).ReadingService
      expect(NextService).not.toBe(ReadingService)
    }
    const probeGate = deferred<undefined>()
    const probeHit = deferred<undefined>()
    const old = await ReadingService.create({
      dir,
      fetchImpl: async () => {
        probeHit.resolve(undefined)
        await probeGate.promise
        return new Response(SEARCH_HTML, HTML)
      },
    })
    try {
      const a = await old.importOne(rawOf('A', 'https://a.handover.example'))
      const idA = must(a.sourceId, 'A 的 sourceId')
      old.startBatchProbeJob([idA])
      await probeHit.promise
      await old.flush()
      expect(old.jobStatus()).toMatchObject({ phase: 'running', stopRequested: false, cancelled: false })

      // 组合根顺序：发起停用（不 await）+ 立刻重开同目录的新实例（create 应等旧实例交接完成）
      const closing = old.shutdown()
      expect(old.jobStatus()?.stopRequested).toBe(true) // 停止已受理：运行卡据此说「正在停止」
      const nextPromise = NextService.create({ dir: nextDir })
      // 给未等待交接的实现读到旧清单的机会，不能在 create 的第一次 await 前就放行探针。
      await Promise.race([nextPromise, tick(100)])
      probeGate.resolve(undefined)
      const next = await nextPromise
      await closing
      try {
        expect(next.listPublicSources()).toMatchObject([{ name: 'A', status: 'verified' }])
        // 旧实例已封闸：任何迟到写（导入 / 单源探针 / 管理编辑走的都是 registry.edit）一律拒绝
        await expect(old.importOne(rawOf('C', 'https://c.handover.example'))).rejects.toThrow(/写闸/)
        await expect(next.importOne(rawOf('B', 'https://b.handover.example'))).resolves.toMatchObject({ ok: true })
        await next.flush()
        await old.shutdown() // 幂等：重复收尾拿同一份
      } finally {
        await next.shutdown()
      }
      const final = await SourceRegistry.load(dir)
      expect(
        final
          .list()
          .map((s) => s.name)
          .sort(),
      ).toEqual(['A', 'B'])
      // 旧探针的结论在封闸前已提交并落盘：A 经探针写回为 verified（不是停在 probing）
      expect(
        must(
          final.list().find((s) => s.name === 'A'),
          'A 行',
        ).status,
      ).toBe('verified')
    } finally {
      probeGate.resolve(undefined)
    }
  })

  it('卸载一开始就拒绝旧入口的迟到启动，收尾完成也不能重新启动', async () => {
    const dir = await makeTempDir('novel-after-close-')
    const fetchImpl = vi.fn(async () => new Response(SEARCH_HTML, HTML))
    const svc = await ReadingService.create({ dir, fetchImpl })
    const { sourceId } = await svc.importOne(rawOf('A', 'https://late.example'))
    const id = must(sourceId, 'A 的 sourceId')
    const closing = svc.shutdown()
    try {
      expect(() => svc.startImportJob([])).toThrow(/卸载/)
      expect(() => svc.startSearchJob('A')).toThrow(/卸载/)
      expect(() => svc.startExploreJob(id, '玄幻')).toThrow(/卸载/)
      expect(() => svc.loadMoreExploreJob()).toThrow(/卸载/)
    } finally {
      await closing
    }
    expect(() => svc.startBatchProbeJob([id])).toThrow(/卸载/)
    await expect(svc.probe(id)).rejects.toThrow(/卸载/)
    expect(svc.jobStatus()).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['空闲', '批量验证在途'])('%s：卸载时落盘失败经日志报告，并继续封闸', async (mode) => {
    const dir = await makeTempDir('novel-handover-log-')
    const hit = deferred<undefined>()
    const release = deferred<undefined>()
    const svc = await ReadingService.create({
      dir,
      fetchImpl: async () => {
        hit.resolve(undefined)
        await release.promise
        return new Response(SEARCH_HTML, HTML)
      },
    })
    const a = await svc.importOne(rawOf('A', 'https://a-log.handover.example'))
    if (mode === '批量验证在途') {
      svc.startBatchProbeJob([must(a.sourceId, 'A 的 sourceId')])
      await hit.promise
      await svc.flush()
    }
    const realRename = fs.rename
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(dir, 'sources.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return realRename(from, to)
    })
    const seen: string[] = []
    setLogSink({
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => {
        seen.push(args.map(String).join(' '))
      },
    })
    try {
      const closing = svc.shutdown()
      release.resolve(undefined)
      await closing
    } finally {
      setLogSink(console)
      spy.mockRestore()
    }
    expect(seen.some((line) => line.includes('卸载前落盘失败') && line.includes('denied'))).toBe(true)
    await expect(svc.importOne(rawOf('B', 'https://b-log.handover.example'))).rejects.toThrow(/写闸/)
  })
})

describe('创建期取消（AbortSignal）：卸载发生在 create 完成前', () => {
  it('创建前已中止：拒绝为取消原因，未碰任何数据文件', async () => {
    const dir = await makeTempDir('novel-abort-before-')
    const ctrl = new AbortController()
    const reason = new Error('插件已卸载')
    ctrl.abort(reason)
    await expect(ReadingService.create({ dir, signal: ctrl.signal })).rejects.toBe(reason)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it('初始化占位：同目录的两个等待者唤醒后仍要互斥，目录别名也不能并入', async () => {
    const dir = await makeTempDir('novel-abort-hold-')
    const first = await enterReadingDir(dir)
    let active = 0
    let peak = 0
    const run = async (root: string): Promise<void> => {
      const entry = await enterReadingDir(root)
      peak = Math.max(peak, ++active)
      await tick()
      active--
      entry.release()
    }
    const pending = Promise.all([run(dir), run(`${dir}/.`)])
    await tick(50)
    expect(peak, '占位未释放时后来者已进入').toBe(0)
    first.release()
    await pending
    expect(peak).toBe(1)
  })

  it('读盘期间中止：等同目录新实例在交接上等完旧实例收口，随后可正常创建', async () => {
    const dir = await makeTempDir('novel-abort-mid-')
    const ctrl = new AbortController()
    const reason = new Error('插件已卸载')
    const hit = deferred<undefined>()
    const gate = deferred<undefined>()
    const deviceFile = path.join(dir, 'device-id')
    const realRename = fs.rename
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === deviceFile) {
        hit.resolve(undefined)
        await gate.promise
      }
      return realRename(from, to)
    })
    let next: ReadingService | null = null
    try {
      const creating = ReadingService.create({ dir, signal: ctrl.signal })
      await hit.promise
      let nextDone = false
      const nextPromise = ReadingService.create({ dir }).then((s) => {
        nextDone = true
        return s
      })
      await tick(50)
      expect(nextDone, '旧实例初始化未收尾时新实例就进入读盘').toBe(false)
      ctrl.abort(reason)
      gate.resolve(undefined)
      await expect(creating).rejects.toBe(reason)
      next = await nextPromise
      expect(nextDone).toBe(true)
      expect(next.listPublicSources()).toEqual([])
    } finally {
      gate.resolve(undefined)
      spy.mockRestore()
      if (next !== null) await next.shutdown()
    }
  })

  it('create 完成后 abort 同步触发 shutdown；正常收尾摘除监听', async () => {
    const dir = await makeTempDir('novel-abort-late-')
    const ctrl = new AbortController()
    const svc = await ReadingService.create({ dir, signal: ctrl.signal })
    try {
      expect(getEventListeners(ctrl.signal, 'abort')).toHaveLength(1)
      ctrl.abort(new Error('插件已卸载'))
      expect(() => svc.startImportJob([])).toThrow(/卸载/)
    } finally {
      await svc.shutdown()
    }
    expect(getEventListeners(ctrl.signal, 'abort'), '正常收尾后监听应已摘除').toHaveLength(0)
  })
})
