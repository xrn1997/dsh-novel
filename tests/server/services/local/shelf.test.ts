import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { backupPathOf } from '@dsh-novel/server/services/cache/storage.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import type { AddBookInput, BookPatch } from '@dsh-novel/server/services/local/shelf.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { must } from '../../../support/fixture.js'

/** 测试自持 Shelf：trackService 登记写侧收尾——add/updateProgress 的 100ms 尾沿防抖写若晚于删目录，
 *  writeJsonAtomic 的 mkdir -p 会把删掉的目录建回来（实测复活）。dir 供「重载往返」用例。 */
async function tmpShelf(): Promise<{ s: Shelf; dir: string }> {
  const dir = await makeTempDir('novel-shelf-')
  const s = trackService(await Shelf.load(dir))
  return { s, dir }
}

describe('Shelf', () => {
  it('旧书架含超界索引时备份原文，报告具体架位和字段', async () => {
    const dir = await makeTempDir('novel-invalid-position-')
    const file = path.join(dir, 'shelf.json')
    const row = {
      sourceId: 's',
      title: '旧书',
      addedAt: 0,
      progress: { chapterIndex: 3, offsetRatio: 0.5, updatedAt: 0 },
    }
    const raw = JSON.stringify([
      { ...row, bookKey: 'ok' },
      { ...row, bookKey: 'overflow', progress: { ...row.progress, chapterIndex: Number.MAX_SAFE_INTEGER + 1 } },
    ])
    await fs.writeFile(file, raw)
    await expect(Shelf.load(dir)).rejects.toMatchObject({
      name: 'CorruptJsonError',
      file,
      cause: { issues: [{ path: [1, 'progress', 'chapterIndex'] }] },
    })
    expect(await fs.readFile(backupPathOf(file), 'utf8')).toBe(raw)
    expect(await fs.readFile(file, 'utf8')).toBe(raw)
  })
  it('add → list → flush → 重载往返', async () => {
    const { s, dir } = await tmpShelf()
    s.add({ sourceId: 's1', bookKey: 'https://a.com/book/1', title: '斗罗大陆', author: '唐家三少' })
    await s.flush()
    const s2 = await Shelf.load(dir)
    expect(s2.list()).toHaveLength(1)
    expect(s2.get('https://a.com/book/1')).toMatchObject({
      title: '斗罗大陆',
      progress: { chapterIndex: 0, offsetRatio: 0 },
    })
  })
  it('同 bookKey 再加：更新元数据，保留 addedAt 与进度', async () => {
    const { s } = await tmpShelf()
    const b1 = s.add({ sourceId: 's1', bookKey: 'k', title: '旧名' })
    s.updateProgress('k', 5, 0.5)
    await s.flush()
    const b2 = s.add({ sourceId: 's2', bookKey: 'k', title: '新名', lastChapterName: '第6章' })
    expect(b2.addedAt).toBe(b1.addedAt)
    expect(b2.sourceId).toBe('s2')
    expect(b2.progress.chapterIndex).toBe(5)
    expect(b2.lastChapterName).toBe('第6章')
  })
  it('updateProgress 连续调用防抖合并为最后一次落地', async () => {
    const { s, dir } = await tmpShelf()
    s.add({ sourceId: 's1', bookKey: 'k', title: 't' })
    s.updateProgress('k', 1, 0.1)
    s.updateProgress('k', 2, 0.2)
    s.updateProgress('k', 3, 0.9)
    await s.flush()
    expect(must((await Shelf.load(dir)).get('k'), '读到的那一条').progress).toMatchObject({
      chapterIndex: 3,
      offsetRatio: 0.9,
    })
  })
  it('updateProgress 返回更新后的条目；不在架 → null（结果形状让门面删掉预检）', async () => {
    const { s } = await tmpShelf()
    expect(s.updateProgress('nope', 1, 0)).toBeNull()
    s.add({ sourceId: 's1', bookKey: 'k', title: 't' })
    const saved = must(s.updateProgress('k', 2, 0.25), '在架书的 updateProgress 返回值')
    expect(saved.progress).toMatchObject({ chapterIndex: 2, offsetRatio: 0.25 })
  })
  it('updateListen：落盘重读一致；progress 一字不动（听书细节轨不碰共用位置）', async () => {
    const { s, dir } = await tmpShelf()
    s.add({ sourceId: 's1', bookKey: 'k', title: 't' })
    s.updateProgress('k', 4, 0.4)
    const p = { chapterIndex: 2, paragraphIndex: 5, engineId: 'e1', voice: null, rate: 1.25, volume: 0.6 }
    const saved = must(s.updateListen('k', p), 'updateListen 的在架返回值')
    expect(must(saved.listen, 'saved.listen')).toEqual(p)
    expect(saved.progress).toMatchObject({ chapterIndex: 4, offsetRatio: 0.4 })
    await s.flush()
    const reloaded = must((await Shelf.load(dir)).get('k'), '重载后的那一条')
    expect(reloaded.listen).toEqual(p)
    expect(reloaded.progress).toMatchObject({ chapterIndex: 4, offsetRatio: 0.4 })
  })
  it('updateListen 连续调用防抖合并为最后一次；不在架 → null（不静默造书）', async () => {
    const { s, dir } = await tmpShelf()
    const p = { chapterIndex: 0, paragraphIndex: 0, engineId: null, voice: null, rate: 1, volume: 1 }
    expect(s.updateListen('nope', p)).toBeNull()
    expect(s.list()).toHaveLength(0)
    s.add({ sourceId: 's1', bookKey: 'k', title: 't' })
    s.updateListen('k', { ...p, paragraphIndex: 1 })
    s.updateListen('k', { ...p, paragraphIndex: 2 })
    await s.flush()
    expect(must((await Shelf.load(dir)).get('k'), '重载后的那一条').listen).toMatchObject({ paragraphIndex: 2 })
  })
  it('totalChapters：add 携带 → 落架；再 add 不带 → 保留（合并语义）', async () => {
    const { s } = await tmpShelf()
    s.add({ sourceId: 'u', bookKey: 'k1', title: 'T', totalChapters: 100 })
    expect(s.get('k1')?.totalChapters).toBe(100)
    s.add({ sourceId: 'u', bookKey: 'k1', title: 'T2', author: 'A' })
    expect(s.get('k1')?.totalChapters).toBe(100) // 不带不抹
    expect(s.get('k1')?.title).toBe('T2')
    s.add({ sourceId: 'u', bookKey: 'k1', title: 'T2', totalChapters: 120 })
    expect(s.get('k1')?.totalChapters).toBe(120) // 带则更新
  })
  it('totalChapters 落盘前归一化：floor + 负数钳 0', async () => {
    const { s } = await tmpShelf()
    s.add({ sourceId: 'u', bookKey: 'k1', title: 'T', totalChapters: 12.9 })
    expect(s.get('k1')?.totalChapters).toBe(12)
    s.add({ sourceId: 'u', bookKey: 'k2', title: 'T', totalChapters: -3 })
    expect(s.get('k2')?.totalChapters).toBe(0)
    s.update('k1', { totalChapters: 9.8 })
    expect(s.get('k1')?.totalChapters).toBe(9)
  })
  it('四兄弟（author/coverUrl/intro/lastChapterName）：add 不带键 → 保留（dispatch 条件展开同形）', async () => {
    const { s } = await tmpShelf()
    s.add({
      sourceId: 'u',
      bookKey: 'k',
      title: 'T',
      author: 'A',
      coverUrl: 'https://a.com/c.jpg',
      intro: '简介',
      lastChapterName: '第9章',
    })
    // 模拟 shelfPut 条件展开后的输出对象：非字符串字段 → 键缺席（绝不出现 `: undefined` 自有键抹值）
    s.add({ sourceId: 'u', bookKey: 'k', title: 'T', totalChapters: 50 })
    expect(s.get('k')).toMatchObject({
      author: 'A',
      coverUrl: 'https://a.com/c.jpg',
      intro: '简介',
      lastChapterName: '第9章',
      totalChapters: 50,
    })
    s.add({ sourceId: 'u', bookKey: 'k', title: 'T', author: 'A2' }) // 带键才更新单个
    expect(s.get('k')?.author).toBe('A2')
    expect(s.get('k')?.coverUrl).toBe('https://a.com/c.jpg')
  })
  it('remove', async () => {
    const { s, dir } = await tmpShelf()
    s.add({ sourceId: 's1', bookKey: 'k', title: 't' })
    expect(s.remove('k')).toBe(true)
    expect(s.get('k')).toBeUndefined()
    await s.flush()
    expect((await Shelf.load(dir)).list()).toHaveLength(0)
  })

  // ── 批量删（书架多选删除的服务端写口；N 次 remove 的替身）──────────────────
  describe('removeMany（一趟删多本）', () => {
    it('返回被删条目（按架内序）、未点名的留着，落盘一次', async () => {
      const { s, dir } = await tmpShelf()
      for (const k of ['a', 'b', 'c']) s.add({ sourceId: 'u', bookKey: k, title: k.toUpperCase() })
      const gone = s.removeMany(['a', 'c'])
      expect(gone.map((b) => b.bookKey)).toEqual(['a', 'c'])
      expect(s.list().map((b) => b.bookKey)).toEqual(['b'])
      await s.flush()
      expect((await Shelf.load(dir)).list().map((b) => b.bookKey)).toEqual(['b'])
    })
    it('未知键静默跳过、重复键幂等（不产出重复条目）', async () => {
      const { s } = await tmpShelf()
      s.add({ sourceId: 'u', bookKey: 'a', title: 'A' })
      expect(s.removeMany(['a', 'a', 'nope']).map((b) => b.bookKey)).toEqual(['a'])
      expect(s.removeMany(['nope', 'nope'])).toEqual([])
      expect(s.list()).toHaveLength(0)
    })
  })

  // ── patch 写口：「null/undefined 键 = 保值」语义住在 interface 上，
  //    不是调用方民俗 ──────────────
  describe('update（patch 写口）', () => {
    it('只带 totalChapters：其余元数据全保（ReaderView 回写场景——此前被迫重发 sourceId+title）', async () => {
      const { s } = await tmpShelf()
      s.add({ sourceId: 's1', bookKey: 'k', title: 'T', author: 'A', coverUrl: 'https://c/x.jpg', intro: '简介' })
      const patched = s.update('k', { totalChapters: 300 })
      expect(patched).toMatchObject({
        sourceId: 's1',
        title: 'T',
        author: 'A',
        coverUrl: 'https://c/x.jpg',
        intro: '简介',
        totalChapters: 300,
      })
    })
    it('显式 null/undefined 键同样保值（调用方可以直接透传未知形状，不必先筛键）', async () => {
      const { s } = await tmpShelf()
      s.add({ sourceId: 's1', bookKey: 'k', title: 'T', author: 'A' })
      // 透传的这份「未知形状」自有键 `coverUrl`、值为 undefined：wire 的 JSON 带不出这一档，
      // 进程内的直接透传带得出——patch 写口承诺不筛键也保值（`applyPatch` 的 `v === undefined` 分支）。
      // 类型面 `ShelfMetaPatch` 按 wire 口径不收显式 undefined，所以这一档只能越过类型构造。
      const passthrough = { author: null, coverUrl: undefined, lastChapterName: '第3章' } as unknown as BookPatch
      s.update('k', passthrough)
      expect(s.get('k')).toMatchObject({ author: 'A', lastChapterName: '第3章' })
      expect('coverUrl' in must(s.get('k'), 's 里查到的那一条')).toBe(false)
    })
    it('带值则更新；不在架 → null（不静默造书）', async () => {
      const { s } = await tmpShelf()
      s.add({ sourceId: 's1', bookKey: 'k', title: 'T', author: 'A' })
      expect(s.update('k', { author: 'B' })?.author).toBe('B')
      expect(s.update('nope', { author: 'B' })).toBeNull()
    })
    it('add 对已有书 = patch 语义：显式 undefined 自有键不再抹值（旧 {...existing,...input} 的雷）', async () => {
      const { s } = await tmpShelf()
      s.add({ sourceId: 's1', bookKey: 'k', title: 'T', author: 'A' })
      // 模拟调用方构造的 input 带 `: undefined` 自有键——保值语义同样适用，author 不被抹掉
      // （越过类型构造的理由同上：`AddBookInput` 的元数据位来自 wire 的 `ShelfMetaPatch`）
      const input = { sourceId: 's1', bookKey: 'k', title: 'T2', author: undefined } as unknown as AddBookInput
      s.add(input)
      expect(s.get('k')).toMatchObject({ title: 'T2', author: 'A' })
    })
  })
})
