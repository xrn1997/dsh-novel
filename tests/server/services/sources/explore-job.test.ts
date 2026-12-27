import { describe, expect, it } from 'vitest'
import { ExploreJobs, MAX_EXPLORE_PAGES } from '@dsh-novel/server/services/sources/explore-job.js'
import type { SearchGroup, SearchHit } from '@dsh-novel/shared/wire.js'
import { tick } from '../../../support/async.js'
import { must, pick } from '../../../support/fixture.js'

/** 单源分类轮次的持有者：一轮 = **一个源 + 一个类**，跨页累积与「零新增即到底」的记忆都住在这里
 *  （浏览器半刻意什么都不握，读面是整帧替换的全量快照）。
 *  单源轴别按多源语义加用例：跨源累积 / `skip` 静默契约 / 「哪些源到底了」的多源清单都属
 *  「一轮打多个源」，而一轮只打一个源，那些对象不存在。 */

const hit = (title: string, over: Partial<SearchHit> = {}): SearchHit => ({
  title,
  author: '甲',
  url: `https://s1/${title}`,
  coverUrl: null,
  intro: null,
  lastChapterName: null,
  kind: null,
  wordCount: null,
  ...over,
})

/** 组自带源身份（执行体交回的形状就是如此）；测试默认与提交时点名的那个源一致。
 *  无地址的命中要自己凑：去重退路键那一侧得能被钉住。 */
const group = (hits: SearchHit[], sourceId = 's1'): SearchGroup => ({
  sourceId,
  sourceName: sourceId,
  status: 'verified',
  hits,
})

const blankGroup: SearchGroup = { sourceId: 's1', sourceName: 's1', status: 'verified', hits: [] }

describe('ExploreJobs 单源轮次：跨页累积与到底判据', () => {
  it('单源跨页：同一轮累积、页码递增、快照整帧替换', async () => {
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j1' })
    const r1 = jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a'), hit('b')]))
    })
    await tick(5)
    const first = must(jobs.snapshot(), '轮次快照')
    expect(first.id).toBe('j1')
    expect(first.phase).toBe('done')
    expect(first.page).toBe(1)
    expect(first.sourceId).toBe('s1')
    expect(first.sourceName).toBe('s1')
    expect(first.books.map((b) => b.name)).toEqual(['a', 'b'])

    const r2 = jobs.advance('玄幻', async (emit) => {
      emit(group([hit('b'), hit('c')]))
    })
    expect(r2.jobId).toBe(r1.jobId) // 换页不换轮：客户端零累积的前提
    await tick(5)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.books.map((b) => b.name)).toEqual(['a', 'b', 'c']) // 去重后并入
    expect(snap.page).toBe(2)
    expect(snap.hasMore).toBe(true)
  })

  it('本页零新增即这个源到底：hasMore 转 false（到底判据不自立第二个出口，读的就是这一条）', async () => {
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j2' })
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').hasMore).toBe(true)
    jobs.advance('玄幻', async (emit) => {
      emit(group([hit('a')]))
    }) // 站点把上一页又给了一遍
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').hasMore).toBe(false)
  })

  it('这一页抓取失败不算到底、也不许抹掉已累积的书单；下一次成功把它清掉', async () => {
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j3' })
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').error).toBeUndefined()

    jobs.advance('玄幻', async (emit) => {
      emit({ ...blankGroup, error: { code: 'Timeout', message: '第 2 页超时' } })
    })
    await tick(5)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.books.map((b) => b.name)).toEqual(['a']) // 已累积的一条都没被划掉
    expect(snap.hasMore).toBe(true) // 失败的一页不是到底那一页
    expect(snap.page).toBe(1) // 失败的那一页不占号（占号在成功并入那一拍，读数停在真到手的那页）
    expect(snap.phase).toBe('done') // 一轮跑完了：不是「失败的一轮」
    expect(snap.error).toContain('Timeout') // 但那一页没问到，必须看得见
    expect(snap.error).toContain('第 2 页超时')

    jobs.advance('玄幻', async (emit) => {
      emit(group([hit('z')]))
    }) // 下一次照旧打得出去
    await tick(5)
    const after = must(jobs.snapshot(), '轮次快照')
    expect(after.books.map((b) => b.name)).toEqual(['a', 'z'])
    expect(after.page).toBe(2) // 占号发生在这一批成功并入的一刻
    expect(after.error).toBeUndefined() // 成功的一页把那次失败清掉
  })

  // 「下一次续页照旧会打它」这条承诺的唯一机械保证是**页码由持有者交出去**：运行器不该自己数页，
  // 门面也不该按读面页号 +1（那个数说的是「占到第几页」）。交出的页号因此是可断言的实参。
  it('页号交给运行器：失败那一批之后，下一次交出的仍是同一页', async () => {
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j3c' })
    const handed: number[] = []
    jobs.start('s1', '玄幻', async (emit, page) => {
      handed.push(page)
      emit(group([hit('a')]))
    })
    await tick(5)
    jobs.advance('玄幻', async (emit, page) => {
      handed.push(page)
      emit({ ...blankGroup, error: { code: 'Timeout', message: '第 2 页超时' } })
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').page).toBe(1)
    jobs.advance('玄幻', async (emit, page) => {
      handed.push(page)
      emit(group([hit('b')]))
    })
    await tick(5)
    expect(handed).toEqual([1, 2, 2]) // 重打第 2 页，不是跳去第 3 页
    expect(must(jobs.snapshot(), '轮次快照').page).toBe(2)
    expect(must(jobs.snapshot(), '轮次快照').books.map((b) => b.name)).toEqual(['a', 'b'])
  })

  it('触到 MAX_EXPLORE_PAGES 上限即 hasMore false（上限是兜底，不是「没有更多」）', async () => {
    expect(MAX_EXPLORE_PAGES).toBe(10) // 上限值本身是契约（改它要连这条一起改）
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j4' })
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('p1')]))
    })
    await tick(5)
    for (let p = 2; p <= MAX_EXPLORE_PAGES; p++) {
      jobs.advance('玄幻', async (emit) => {
        emit(group([hit(`p${p}`)]))
      })
      await tick(5)
    }
    // 每一页都带回一本新书（这个源一页都没重复）——唯独页码到了上限：hasMore 为假说的是上限
    expect(must(jobs.snapshot(), '轮次快照').books).toHaveLength(MAX_EXPLORE_PAGES)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.page).toBe(MAX_EXPLORE_PAGES)
    expect(snap.hasMore).toBe(false)
  })

  it('换源提交即替换整轮：旧轮在途批次的结果一律弃', async () => {
    const jobs = new ExploreJobs({ now: () => 1000, uuid: () => 'j5' })
    // 捕获槽用对象而不是 `let … | null`：回调里的赋值不在本流程的收窄里，`let` 会被收窄成 null。
    const captured: { emit?: (g: SearchGroup) => void } = {}
    jobs.start('s1', '玄幻', (emit) => {
      captured.emit = emit
      return new Promise<void>(() => {})
    })
    jobs.start('s2', '都市', async (emit) => {
      emit(group([hit('新源的书')], 's2'))
    })
    must(captured.emit, 'captured.emit')(group([hit('旧源迟到的书')])) // 旧批还在跑，它已不再拥有这一轮
    await tick(5)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.sourceId).toBe('s2')
    expect(snap.sourceName).toBe('s2')
    expect(snap.kind).toBe('都市')
    expect(snap.page).toBe(1)
    expect(snap.books.map((b) => b.name)).toEqual(['新源的书'])
  })

  it('绝不原地改交进来的那个组：命中缓存时它就是缓存持有的那一份，改它等于把累积写回快照', async () => {
    const jobs = new ExploreJobs()
    const page1 = group([hit('a')])
    jobs.start('s1', '玄幻', async (emit) => {
      emit(page1)
    })
    await tick(5)
    jobs.advance('玄幻', async (emit) => {
      emit(page1)
    }) // 同一个对象再交一次：缓存命中的形状
    await tick(5)
    expect(page1.hits.map((h) => h.title)).toEqual(['a']) // 一个字段都没被改
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.books.map((b) => b.name)).toEqual(['a']) // 并进来的还是那一条，没翻倍
    expect(snap.page).toBe(2)
    expect(snap.hasMore).toBe(false) // 同一条 ⇒ 零新增 ⇒ 到底
  })

  it('同一 POST 地址按请求体区分不同书，重排选项或切换 WebView 不重复收录', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('甲', { url: 'https://s1/book,{"method":"POST","body":"id=1"}' })]))
    })
    await tick(5)
    jobs.advance('玄幻', async (emit) => {
      emit(
        group([
          hit('甲', { url: 'https://S1/book,{"body":"id=1","method":"post","webView":true}' }),
          hit('乙', { url: 'https://s1/book,{"method":"POST","body":"id=2"}' }),
        ]),
      )
    })
    await tick(5)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.books.map((b) => b.name)).toEqual(['甲', '乙'])
    expect(snap.hasMore).toBe(true)
  })

  it('去重按规范地址：主机的书写差异不构成第二本书', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    jobs.advance('玄幻', async (emit) => {
      emit(group([hit('a', { url: 'https://S1/a' })]))
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').books.map((b) => b.name)).toEqual(['a'])
    expect(must(jobs.snapshot(), '轮次快照').hasMore).toBe(false)
  })

  it('没地址的命中退回「书名 + NUL + 作者」去重，并把 null 地址如实带进快照', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a', { url: null })]))
    })
    await tick(5)
    expect(pick(must(jobs.snapshot(), '轮次快照').books, 0).bookUrl).toBeNull() // 这个源没给入口：读与架都不给按钮
    jobs.advance('玄幻', async (emit) => {
      emit(group([hit('a', { url: null })]))
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').books.map((b) => b.name)).toEqual(['a'])
    expect(must(jobs.snapshot(), '轮次快照').hasMore).toBe(false)
  })

  it('这一类真的没货：空 hits 是 done 且没有 error，不与「这一页没问到」折叠成同一帧', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(blankGroup)
    })
    await tick(5)
    const snap = must(jobs.snapshot(), '轮次快照')
    expect(snap.phase).toBe('done')
    expect(snap.books).toEqual([])
    expect(snap.error).toBeUndefined()
    expect(snap.hasMore).toBe(false)
  })

  it('第 1 页就失败：错误看得见，这一轮对它无页可续；重新提交一轮照旧打得出去', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit({ ...blankGroup, error: { code: 'FetchError', message: '首页超时' } })
    })
    await tick(5)
    const s = must(jobs.snapshot(), '轮次快照')
    expect(s.phase).toBe('done') // 整轮跑完了，只是那一页没问到
    expect(s.error).toContain('首页超时')
    expect(s.books).toEqual([]) // 一条都没累积
    expect(s.hasMore).toBe(false) // 续页对它无页可续

    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    expect(jobs.snapshot()).toMatchObject({ page: 1, hasMore: true })
    expect(must(jobs.snapshot(), '轮次快照').error).toBeUndefined() // 上一轮那次失败不跨轮传染
  })

  it('书目就是站点给的那一条：不做任何合并，顺序与字段照原样', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(
        group([
          {
            ...hit('剑起长安'),
            coverUrl: 'https://s1/c.jpg',
            kind: '玄幻',
            intro: '简介',
            wordCount: '3.2万字',
            lastChapterName: '第九章',
          },
          { ...hit('万古天河'), coverUrl: '' },
        ]),
      )
    })
    await tick(5)
    const books = must(jobs.snapshot(), '轮次快照').books
    expect(books.map((b) => b.name)).toEqual(['剑起长安', '万古天河'])
    expect(pick(books, 0)).toEqual({
      name: '剑起长安',
      author: '甲',
      bookUrl: 'https://s1/剑起长安',
      coverUrl: 'https://s1/c.jpg',
      kind: '玄幻',
      lastChapter: '第九章',
      intro: '简介',
      wordCount: '3.2万字',
    })
    expect(pick(books, 1).coverUrl).toBe(null) // 空串收口成 null：键在场，值说「没给封面」
  })
})

describe('ExploreJobs 读面与生命周期', () => {
  it('从未提交过 → null；终态后过保留期 → null（「结果已过期」绝不伪装成「这一类没有书」）', async () => {
    let t = 1000
    const jobs = new ExploreJobs({ now: () => t })
    expect(jobs.snapshot()).toBeNull()
    jobs.start('s1', '玄幻', async () => null)
    await tick(5)
    expect(jobs.snapshot()?.phase).toBe('done')
    t += 5 * 60_000 + 1
    expect(jobs.snapshot()).toBeNull()
  })

  it('运行器同步抛错：整轮立即落 failed 并带上是哪句错的，不留 running 空轮', () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', () => {
      throw new Error('计划为空')
    })
    const s = jobs.snapshot()
    expect(s?.phase).toBe('failed')
    expect(s?.error).toBe('计划为空')
    expect(s?.cancelled).toBe(false) // 抛错不是用户停止
  })

  it('运行器 reject：落 failed，error 取 rejection 的 message', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async () => {
      throw new Error('抓取失败')
    })
    await tick(5)
    expect(jobs.snapshot()).toMatchObject({ phase: 'failed', error: '抓取失败' })
  })

  it('取消：phase=failed 且 cancelled=true（停止不是失败）', () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', () => new Promise<void>(() => {})) // 运行器不查停止位：取消归持有者
    expect(jobs.cancel('用户停止')).toBe(true)
    const s = jobs.snapshot()
    expect(s?.phase).toBe('failed')
    expect(s?.cancelled).toBe(true)
  })

  it('已结束后 cancel 返回 false（no-op，不是第二次终态）', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async () => null)
    await tick(5)
    expect(jobs.cancel('晚了')).toBe(false)
    expect(jobs.snapshot()).toMatchObject({ phase: 'done', cancelled: false })
  })
})

describe('ExploreJobs 同轮续页的守卫', () => {
  it('没有可续的轮次 / 在途那批还没收手 / 分类不符：三种「续不动」都如实抛错，不做无效起跑', () => {
    const jobs = new ExploreJobs()
    expect(() => jobs.advance('玄幻', async () => null)).toThrow('没有可续页的分类轮次')
    jobs.start('s1', '玄幻', () => new Promise<void>(() => {})) // 只能被取消收手：一直 running
    expect(() => jobs.advance('玄幻', async () => null)).toThrow('还在抓')
    expect(() => jobs.advance('都市', async () => null)).toThrow('轮次分类不符')
  })

  it('在途那一批让 hasMore 为 false：契约只说「现在能不能点」（客户端自己用 running 显加载态）', async () => {
    const jobs = new ExploreJobs()
    let finish: () => void = () => {}
    jobs.start('s1', '玄幻', (emit) => {
      emit(group([hit('a')]))
      return new Promise<void>((res) => {
        finish = res
      })
    })
    expect(jobs.snapshot()).toMatchObject({ phase: 'running', hasMore: false })
    finish()
    await tick(5)
    expect(jobs.snapshot()).toMatchObject({ phase: 'done', hasMore: true })
  })

  it('取消在途那一批后再续页：陈旧批次既不能接着吐组、也不能结算它已不再拥有的新一轮', async () => {
    const jobs = new ExploreJobs()
    let staleEmit: (g: SearchGroup) => void = () => {}
    let staleFinish: () => void = () => {}
    let activeSignal: AbortSignal | undefined
    jobs.start('s1', '玄幻', (emit, _page, signal) => {
      staleEmit = emit
      activeSignal = signal
      return new Promise<void>((res) => {
        staleFinish = res
      }) // 挂在途：只有测试放行才收手
    })
    expect(jobs.cancel('用户停止')).toBe(true) // 取消立即落终态并中止在途批；运行器等测试放行才收手
    expect(activeSignal?.aborted, '取消同步中止在途抓取').toBe(true)

    let pageFinish: () => void = () => {}
    jobs.advance('玄幻', (emit) => {
      emit(group([hit('新书一')]))
      return new Promise<void>((res) => {
        pageFinish = res
      })
    })
    expect(jobs.snapshot()).toMatchObject({ phase: 'running', page: 2 })

    staleEmit(group([hit('幽灵书')])) // 迟到的组不许落进新一轮
    staleFinish() // 它的收尾也不许替新批次结算
    await tick(5)
    expect(jobs.snapshot()).toMatchObject({ phase: 'running', page: 2 })
    expect(jobs.snapshot()?.books.map((b) => b.name)).toEqual(['新书一'])

    pageFinish()
    await tick(5)
    expect(jobs.snapshot()).toMatchObject({ phase: 'done', page: 2 })
    expect(jobs.snapshot()?.books.map((b) => b.name)).toEqual(['新书一'])
  })

  it('同轮同页重试：旧批次号送到的停止被忽略，重试仍打同一页；按新批次号才能停', async () => {
    const jobs = new ExploreJobs()
    const handed: number[] = []
    jobs.start('s1', '玄幻', async (emit, page) => {
      handed.push(page)
      emit(group([hit('a')]))
    })
    await tick(5)
    expect(must(jobs.snapshot(), '第 1 页终态快照')).toMatchObject({ page: 1, hasMore: true })

    let finishSecond: () => void = () => {}
    jobs.advance('玄幻', (_emit, page) => {
      handed.push(page)
      return new Promise<void>((res) => {
        finishSecond = res
      })
    })
    const second = must(jobs.snapshot(), '第 2 页在途快照')
    expect(second).toMatchObject({ phase: 'running', page: 1, batch: 3 })
    // 上一批（第 1 页，终态收一代后是 2）送来的停止对不上在跑批
    expect(jobs.cancelRound(second.id, second.batch - 1, '旧批次的停止')).toBe(false)
    expect(jobs.snapshot()).toMatchObject({ phase: 'running' })
    expect(jobs.cancelRound(second.id, second.batch, '停止第 2 页')).toBe(true)
    expect(jobs.snapshot()).toMatchObject({ phase: 'failed', cancelled: true, page: 1 })
    finishSecond() // 被收回的在途批收手：代际对不上，不再结算
    await tick(5)

    // 重试同一页：同一轮 id、新批次号（终态收一代 4 → 新批领 5），交出的仍是第 2 页
    jobs.advance('玄幻', (_emit, page) => {
      handed.push(page)
      return new Promise<void>(() => {})
    })
    const retry = must(jobs.snapshot(), '重试快照')
    expect(retry.id).toBe(second.id)
    expect(retry.batch).toBe(5)
    expect(retry).toMatchObject({ phase: 'running', cancelled: false })
    expect(handed).toEqual([1, 2, 2])

    // 旧批次的停止（迟到 / 连点第二发）落在重试上：批次号对不上 → 忽略
    expect(jobs.cancelRound(retry.id, second.batch, '迟到的旧停止')).toBe(false)
    expect(jobs.snapshot()).toMatchObject({ phase: 'running' })

    // 当前批次的停止照常受理
    expect(jobs.cancelRound(retry.id, retry.batch, '停止重试')).toBe(true)
    expect(jobs.snapshot()).toMatchObject({ phase: 'failed', cancelled: true, error: '任务已取消：停止重试' })
  })
})

describe('ExploreJobs 终态之后迟到的批次', () => {
  it('取消后同批迟到的组：页级失败不盖掉取消说明，条目不再并入', () => {
    const jobs = new ExploreJobs()
    let late: (g: SearchGroup) => void = () => {}
    jobs.start('s1', '玄幻', (emit) => {
      late = emit
      return new Promise<void>(() => {})
    })
    expect(jobs.cancel('用户停止')).toBe(true)
    late({ ...blankGroup, error: { code: 'Timeout', message: '第 1 页超时' } }) // 迟到的失败组
    late(group([hit('幽灵书')])) // 同批迟到的成功组
    const s = must(jobs.snapshot(), '轮次快照')
    expect(s.error).toBe('任务已取消：用户停止') // 终态那句说的是这一轮为什么结束
    expect(s.cancelled).toBe(true)
    expect(s.phase).toBe('failed')
    expect(s.books.map((b) => b.name)).toEqual([])
  })

  it('终态后迟到的组不改写轮次的源名：条目与源名都冻结', () => {
    const jobs = new ExploreJobs()
    let late: (g: SearchGroup) => void = () => {}
    jobs.start('s1', '玄幻', (emit) => {
      late = emit
      return new Promise<void>(() => {})
    })
    expect(jobs.cancel('用户停止')).toBe(true) // 一轮在没有任何组时就落定了
    late({ ...group([hit('幽灵书')]), sourceName: '迟到批次的自我报名' })
    const s = must(jobs.snapshot(), '轮次快照')
    expect(s.sourceName).toBe('')
    expect(s.books.map((b) => b.name)).toEqual([])
  })

  it('有过页级失败 → 取消 → 同批迟到的成功组：取消说明不被清成「没有错误」', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    jobs.advance('玄幻', async (emit) => {
      emit({ ...blankGroup, error: { code: 'Timeout', message: '第 2 页超时' } })
    })
    await tick(5)
    expect(must(jobs.snapshot(), '轮次快照').error).toContain('这一页没回来') // 页泳道此刻就是这一轮的错误读数
    let late: (g: SearchGroup) => void = () => {}
    jobs.advance('玄幻', (emit) => {
      late = emit
      return new Promise<void>(() => {})
    })
    expect(jobs.cancel('用户停止')).toBe(true)
    expect(must(jobs.snapshot(), '轮次快照').error).toBe('任务已取消：用户停止') // 新一批起跑时那句页级读数让位了
    late(group([hit('z')])) // 那一批手里还攥着上一次失败的记录
    await tick(5)
    const s = must(jobs.snapshot(), '轮次快照')
    expect(s.error).toBe('任务已取消：用户停止')
    expect(s.books.map((b) => b.name)).toEqual(['a'])
  })
})

describe('ExploreJobs 取消与替换（插件内持有者）', () => {
  it('新一轮替换在跑的那轮：旧轮回执不能停新轮，读面只有新一轮', async () => {
    const jobs = new ExploreJobs()
    const first = jobs.start('s1', '玄幻', () => new Promise<void>(() => {}))
    const second = jobs.start('s2', '都市', async () => null)
    expect(jobs.cancelRound(first.jobId)).toBe(false)
    expect(jobs.snapshot()).toMatchObject({ sourceId: 's2', kind: '都市' })
    expect(jobs.cancelRound(second.jobId, undefined, '用户停止')).toBe(true)
    expect(jobs.snapshot()).toMatchObject({ cancelled: true })
  })
})

describe('ExploreJobs.subscribe', () => {
  it('一批只响两次：首帧（在跑）与终态帧（含并入书单）；退订后新的一轮不再打扰', async () => {
    const jobs = new ExploreJobs()
    let emit: (g: SearchGroup) => void = () => {}
    let finish: () => void = () => {}
    const seen: Array<{ books: number; phase: string }> = []
    const off = jobs.signal.subscribe(() => {
      const s = jobs.snapshot()
      seen.push({ books: s?.books.length ?? -1, phase: s?.phase ?? 'none' })
    })
    jobs.start('s1', '玄幻', (e) => {
      emit = e
      return new Promise<void>((res) => {
        finish = res
      })
    })
    emit(group([hit('a')])) // 只并入、不通知：并入与结算合成一次可见变化
    expect(seen).toEqual([{ books: 0, phase: 'running' }]) // 中间不响
    finish()
    await tick(5)
    expect(seen).toEqual([
      { books: 0, phase: 'running' }, // 首帧
      { books: 1, phase: 'done' }, // 终态帧带着这一页并入的书单（SSE 据此收尾关流）
    ])
    off()
    jobs.start('s1', '都市', async () => null)
    expect(seen).toHaveLength(2)
  })

  it('续页同样只响两次：起跑首帧与终态帧（不再有一份重复书单的中间帧）', async () => {
    const jobs = new ExploreJobs()
    jobs.start('s1', '玄幻', async (emit) => {
      emit(group([hit('a')]))
    })
    await tick(5)
    const seen: Array<{ books: number; page: number; phase: string }> = []
    const off = jobs.signal.subscribe(() => {
      const s = jobs.snapshot()
      seen.push({ books: s?.books.length ?? -1, page: s?.page ?? -1, phase: s?.phase ?? 'none' })
    })
    jobs.advance('玄幻', async (emit) => {
      emit(group([hit('b')]))
    })
    await tick(5)
    expect(seen).toEqual([
      { books: 1, page: 1, phase: 'running' }, // 起跑首帧：基线仍是第 1 页
      { books: 2, page: 2, phase: 'done' }, // 终态帧：并入与页码一步到位
    ])
    off()
  })

  it('在途换轮先切槽再结算旧轮：订阅者只看到新轮运行帧，不收到旧轮失败帧', async () => {
    const jobs = new ExploreJobs()
    let prevSignal: AbortSignal | undefined
    jobs.start('s1', '玄幻', (_emit, _page, signal) => {
      prevSignal = signal
      return new Promise<void>(() => {})
    })
    const seen: Array<{ sourceId: string; batch: number; phase: string }> = []
    const off = jobs.signal.subscribe(() => {
      const s = jobs.snapshot()
      seen.push({ sourceId: s?.sourceId ?? '', batch: s?.batch ?? -1, phase: s?.phase ?? 'none' })
    })
    jobs.start('s2', '都市', async (emit) => {
      emit(group([hit('新书')], 's2'))
    })
    expect(prevSignal?.aborted, '旧批抓取同步中止').toBe(true)
    expect(seen, '切换瞬间只发新轮首帧，不推旧轮 failed 把 SSE 关掉').toEqual([
      { sourceId: 's2', batch: 1, phase: 'running' },
    ])
    await tick(5)
    expect(seen).toEqual([
      { sourceId: 's2', batch: 1, phase: 'running' },
      { sourceId: 's2', batch: 2, phase: 'done' },
    ])
    off()
  })
})
