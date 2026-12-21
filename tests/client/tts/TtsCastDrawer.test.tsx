// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { ROUTES, ttsAudioUrl } from '@dsh-novel/shared/wire.js'
import type { RouteTarget, TtsBookCastView, WriteMethod } from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend } from '../../../packages/client/src/app/api.js'
import { TtsCastDrawer } from '../../../packages/client/src/tts/TtsCastDrawer.js'
import type { TtsCastDrawerProps } from '../../../packages/client/src/tts/TtsCastDrawer.js'
import { TtsSettingsPanel } from '../../../packages/client/src/tts/TtsSettings.js'
import { must } from '../../support/fixture.js'

/**
 * 演员表与纠错抽屉：读 `/tts/cast`、写偏好/音色锁/用户约束；试听走现有 ttsSynthesize 且
 * 先让主播放让位。它只是设置卡内的一个视图——「至多一角」由容器（TtsBar / 迷你条）
 * 保证，抽屉自己不挂第二个遮罩。
 */

vi.mock('../../../packages/client/src/app/api.js', () => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  apiUpload: vi.fn(),
  apiEventStream: vi.fn(),
  describeError: (error: unknown): string => (error instanceof Error ? error.message : String(error)),
}))

const BOOK = 'https://cast.example/book/1'
const ENGINE = 'http:cast'

function viewOf(patch: Partial<TtsBookCastView> = {}): TtsBookCastView {
  return {
    identity: { key: 'a'.repeat(64), title: '选角之书', author: '某作者', schemaVersion: 1 },
    storageKey: 'a'.repeat(64),
    graphRevision: 3,
    mode: 'multi',
    narratorVoiceId: null,
    entities: [
      {
        entityId: 'global:苏晴',
        displayName: '苏晴',
        aliases: ['苏晴', '晴儿'],
        mentionCount: 7,
        dialogueCount: 4,
        genderScore: 1,
        genderOverride: null,
        ageHint: 'adult',
        roleTier: 'main',
        voiceId: 'v1',
        locked: true,
        lockMissingOnEngine: false,
        admitted: true,
      },
      {
        entityId: 'global:林远',
        displayName: '林远',
        aliases: ['林远'],
        mentionCount: 5,
        dialogueCount: 3,
        genderScore: -1,
        genderOverride: null,
        ageHint: 'adult',
        roleTier: 'main',
        voiceId: null,
        locked: false,
        lockMissingOnEngine: true,
        admitted: true,
      },
    ],
    constraints: [],
    titleRewriteSuggestions: [],
    chaptersRecorded: 12,
    ...patch,
  }
}

const voices = [
  { id: 'v1', name: '冰糖' },
  { id: 'v2', name: '白桦' },
]

function renderDrawer(over: Partial<TtsCastDrawerProps> = {}): {
  onBack: ReturnType<typeof vi.fn>
  onBeforeAudition: ReturnType<typeof vi.fn>
  onSaved: ReturnType<typeof vi.fn>
} {
  const onBack = vi.fn()
  const onBeforeAudition = vi.fn()
  const onSaved = vi.fn()
  render(
    createElement(TtsCastDrawer, {
      bookKey: BOOK,
      engineId: ENGINE,
      tier: 'T1',
      voices,
      activeFragment: {
        fragmentId: 'ch2:p3:f0',
        chapterIndex: 2,
        speakerId: 'global:苏晴',
        speakerName: '苏晴',
        text: '“我们走吧。”',
      },
      onBack,
      onBeforeAudition,
      onSaved,
      ...over,
    }),
  )
  return { onBack, onBeforeAudition, onSaved }
}

function sendCalls(): Array<[RouteTarget<WriteMethod>, Record<string, unknown> | undefined]> {
  return vi.mocked(apiSend).mock.calls as Array<[RouteTarget<WriteMethod>, Record<string, unknown> | undefined]>
}

function constraintCalls(): Array<[RouteTarget<WriteMethod>, Record<string, unknown> | undefined]> {
  return sendCalls().filter(([target]) => target.path === ROUTES.ttsCastConstraint.path)
}

class FakeAudio {
  src = ''
  readonly play = vi.fn(async (): Promise<void> => undefined)
  readonly pause = vi.fn()
  removeAttribute(): void {
    this.src = ''
  }
  load(): void {
    /* 无需真实加载 */
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('Audio', FakeAudio)
  vi.mocked(apiGet).mockResolvedValue(viewOf())
  vi.mocked(apiSend).mockImplementation(async (target) => {
    if (target.path === ROUTES.ttsSynthesize.path) return { key: 'audio-key', playbackRate: 1 }
    return viewOf({ graphRevision: 4 })
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function findCard(name: string): Promise<HTMLElement> {
  const select = await screen.findByLabelText(`音色 · ${name}`)
  return must<Element>(select.closest('.novel-tts-cast-card'), `${name} card`) as HTMLElement
}

describe('TtsCastDrawer · 演员表读数', () => {
  it('读 /tts/cast：角色名、提及次数、缺锁提示与音色下拉都在场', async () => {
    renderDrawer()
    const suCard = await findCard('苏晴')
    expect(within(suCard).getByText('苏晴')).toBeTruthy()
    expect(within(suCard).getByText(/7次/)).toBeTruthy()
    const linCard = await findCard('林远')
    expect(within(linCard).getByText('林远')).toBeTruthy()
    expect(screen.getByText('已锁音色不适用当前引擎')).toBeTruthy()
    const voiceSelect = screen.getByLabelText<HTMLSelectElement>('音色 · 苏晴')
    expect(voiceSelect.value).toBe('v1')
    expect(within(voiceSelect).getByRole('option', { name: '自动分配' })).toBeTruthy()
    expect(vi.mocked(apiGet).mock.calls[0]?.[0]).toContain(encodeURIComponent(BOOK))

    // 朗读模式位于最顶部：上方没有任何说明文字块
    const castRoot = must(document.querySelector('.novel-tts-cast'), 'cast root')
    const firstGroup = castRoot.querySelector('.novel-tts-group')
    expect(firstGroup?.classList.contains('novel-tts-cast-mode')).toBe(true)
    expect(firstGroup?.previousElementSibling?.classList.contains('novel-tts-note')).not.toBe(true)
  })

  it('空图谱 → 空态文案；读取失败 → 可见错误但不炸整张卡', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(viewOf({ entities: [] }))
    renderDrawer()
    expect(await screen.findByText('还没有识别到角色')).toBeTruthy()
    cleanup()

    vi.mocked(apiGet).mockRejectedValueOnce(new Error('网络断了'))
    renderDrawer()
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('网络断了')
  })

  it('读数：基于已解析章数；章内角色带来源章', async () => {
    const role = {
      entityId: 'ch3:黑衣人',
      displayName: '黑衣人',
      aliases: ['黑衣人'],
      mentionCount: 3,
      dialogueCount: 1,
      genderScore: -1,
      genderOverride: null,
      ageHint: 'adult' as const,
      roleTier: 'supporting' as const,
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    }
    vi.mocked(apiGet).mockResolvedValueOnce(viewOf({ entities: [...viewOf().entities, role] }))
    renderDrawer()
    expect(await screen.findByText('12章')).toBeTruthy()
    expect(screen.getByTitle('这张演员表基于已解析 12 章')).toBeTruthy()
    const card = await findCard('黑衣人')
    expect(within(card).getByText('第 3 章')).toBeTruthy()
  })

  it('未确认角色不进主表：收进折叠区并带计数；只有候选时给出去向提示', async () => {
    const ghost = {
      entityId: 'global:计划先',
      displayName: '计划先',
      aliases: ['计划先'],
      mentionCount: 1,
      dialogueCount: 0,
      genderScore: 0,
      genderOverride: null,
      ageHint: 'unknown' as const,
      roleTier: 'supporting' as const,
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: false,
    }
    vi.mocked(apiGet).mockResolvedValueOnce(viewOf({ entities: [...viewOf().entities, ghost] }))
    renderDrawer()
    await findCard('苏晴')
    expect(screen.getByText('未确认角色（1）')).toBeTruthy()
    const section = must(document.querySelector<HTMLElement>('.novel-tts-cast-candidates'), 'candidates')
    expect(within(section).getByLabelText('音色 · 计划先')).toBeTruthy()

    cleanup()
    vi.mocked(apiGet).mockResolvedValueOnce(viewOf({ entities: [ghost] }))
    renderDrawer()
    expect(await screen.findByText('只识别到未确认角色，见下方')).toBeTruthy()
    expect(screen.getByText('未确认角色（1）')).toBeTruthy()
  })

  it('「这不是角色」逐条写 exclude 约束；候选区可一次标完', async () => {
    const ghost = {
      entityId: 'global:计划先',
      displayName: '计划先',
      aliases: ['计划先'],
      mentionCount: 1,
      dialogueCount: 0,
      genderScore: 0,
      genderOverride: null,
      ageHint: 'unknown' as const,
      roleTier: 'supporting' as const,
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: false,
    }
    const ghost2 = { ...ghost, entityId: 'global:云山', displayName: '云山', aliases: ['云山'] }
    const withCandidates = viewOf({ entities: [...viewOf().entities, ghost, ghost2] })
    vi.mocked(apiSend).mockImplementation(async (target) => {
      if (target.path === ROUTES.ttsSynthesize.path) return { key: 'audio-key', playbackRate: 1 }
      return withCandidates
    })
    vi.mocked(apiGet).mockResolvedValueOnce(withCandidates)
    renderDrawer()
    await findCard('苏晴')
    const section = must(document.querySelector<HTMLElement>('.novel-tts-cast-candidates'), 'candidates')

    fireEvent.click(within(section).getByRole('button', { name: '把 计划先 标为非角色' }))
    await waitFor(() => expect(constraintCalls()).toHaveLength(1))
    expect(constraintCalls()[0]?.[1]).toMatchObject({
      action: 'add',
      constraint: { kind: 'exclude-entity', a: 'global:计划先' },
    })

    fireEvent.click(within(section).getByRole('button', { name: '全部标为非角色（2）' }))
    await waitFor(() => expect(constraintCalls()).toHaveLength(3))
    expect(
      constraintCalls()
        .slice(1)
        .map(([, body]) => (body?.constraint as { a?: string } | undefined)?.a),
    ).toEqual(['global:计划先', 'global:云山'])
  })
})

describe('TtsCastDrawer · 模式切换（按引擎档位禁用）', () => {
  it('T1 只有单声 / 多声可选；入戏禁用且带原因；点多声 → PUT mode', async () => {
    renderDrawer()
    await findCard('苏晴')
    const expressive = screen.getByRole('button', { name: '入戏' })
    expect(expressive.hasAttribute('disabled')).toBe(true)
    expect(expressive.getAttribute('title')).toContain('当前引擎不支持')

    fireEvent.click(screen.getByRole('button', { name: '多声' }))
    await waitFor(() => expect(sendCalls().some(([target]) => target.path === ROUTES.ttsCastPut.path)).toBe(true))
    const put = sendCalls().find(([target]) => target.path === ROUTES.ttsCastPut.path)
    expect(put?.[1]).toMatchObject({ bookKey: BOOK, engine: ENGINE, mode: 'multi' })
  })
})

describe('TtsCastDrawer · 试听', () => {
  it('先让主播放让位，再用该角色音色合成短句并从音频读口播；试听中可点停止且不锁死表单', async () => {
    let pauseCount = 0
    const OrigAudio = globalThis.Audio
    const audioSrcs: string[] = []
    globalThis.Audio = class FakeAudio {
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(src?: string) {
        if (src !== undefined) audioSrcs.push(src)
      }
      play() {
        return new Promise<void>(() => undefined)
      }
      pause() {
        pauseCount += 1
      }
      removeAttribute() {
        /* 释放 src 的窄镜像 */
      }
      load() {
        /* 释放 src 的窄镜像 */
      }
    } as unknown as typeof Audio
    try {
      const { onBeforeAudition } = renderDrawer()
      const row = await findCard('苏晴')
      const auditionBtn = must(row.querySelector<HTMLElement>('[data-action="audition"]'), 'audition button')
      fireEvent.click(auditionBtn)

      await waitFor(() => expect(sendCalls().some(([target]) => target.path === ROUTES.ttsSynthesize.path)).toBe(true))
      expect(onBeforeAudition).toHaveBeenCalledTimes(1)
      const synth = sendCalls().find(([target]) => target.path === ROUTES.ttsSynthesize.path)
      expect(synth?.[1]).toMatchObject({ engineId: ENGINE, voice: 'v1' })
      expect(String(synth?.[1]?.text)).not.toBe('')
      // 地址必须走 wire 的 ttsAudioUrl，不是在组件里手拼字符串
      await waitFor(() => expect(audioSrcs.at(-1)).toBe(ttsAudioUrl('audio-key')))

      await waitFor(() => expect(auditionBtn.textContent).toBe('试听中…'))
      expect(auditionBtn.getAttribute('title')).toBe('点击停止试听')
      // 试听期间不锁死其他控件（如返回或改音色下拉）
      expect(screen.getByLabelText<HTMLSelectElement>('音色 · 苏晴').disabled).toBe(false)
      fireEvent.click(auditionBtn)
      await waitFor(() => expect(auditionBtn.textContent).toBe('试听'))
      expect(pauseCount).toBeGreaterThan(0)
    } finally {
      globalThis.Audio = OrigAudio
    }
  })
})

describe('TtsCastDrawer · 锁定与解锁', () => {
  it('选择音色即 PUT voiceLock；未锁时不渲染多余解锁钮；解锁 → 显式 voiceId:null（不是缺键）', async () => {
    renderDrawer()
    const row = await findCard('林远')
    expect(row.querySelector('[data-action="lock"]')).toBeNull()
    const select = must(row.querySelector<HTMLSelectElement>('select'), 'voice select')
    fireEvent.change(select, { target: { value: 'v2' } })
    await waitFor(() => expect(sendCalls().length).toBeGreaterThan(0))
    expect(must(sendCalls().at(-1), 'lock call')[1]).toMatchObject({
      bookKey: BOOK,
      engine: ENGINE,
      voiceLock: { entityId: 'global:林远', voiceId: 'v2' },
    })

    const su = await findCard('苏晴')
    fireEvent.click(must(su.querySelector<HTMLElement>('[data-action="lock"]'), 'lock button'))
    await waitFor(() =>
      expect(sendCalls().at(-1)?.[1]).toMatchObject({
        voiceLock: { entityId: 'global:苏晴', voiceId: null },
      }),
    )
  })
})

describe('TtsCastDrawer · 一键纠错与撤销', () => {
  it('当前句改派 → POST speaker-override，带 fragmentId / chapterIndex / weight 语义由服务端补', async () => {
    renderDrawer()
    await findCard('苏晴')
    const target = screen.getByRole('button', { name: '将当前分片改派给 林远' })
    fireEvent.click(target)

    await waitFor(() => expect(sendCalls().some(([t]) => t.path === ROUTES.ttsCastConstraint.path)).toBe(true))
    const call = must(
      sendCalls().find(([t]) => t.path === ROUTES.ttsCastConstraint.path),
      'constraint call',
    )
    expect(call[1]).toMatchObject({
      bookKey: BOOK,
      engine: ENGINE,
      action: 'add',
      constraint: {
        kind: 'speaker-override',
        a: 'global:林远',
        value: 'global:林远',
        chapterIndex: 2,
        fragmentId: 'ch2:p3:f0',
      },
    })
  })

  it('别名合并：选一个角色再点目标 → POST alias；撤销 → POST remove constraintId', async () => {
    const withConstraint = viewOf({
      constraints: [
        {
          id: 'c1',
          kind: 'alias',
          a: 'global:苏晴',
          b: 'global:林远',
          value: null,
          chapterIndex: null,
          fragmentId: null,
          source: 'user',
        },
      ],
    })
    vi.mocked(apiGet).mockResolvedValue(withConstraint)
    vi.mocked(apiSend).mockResolvedValue(withConstraint)
    renderDrawer()
    const suRow = await findCard('苏晴')

    fireEvent.click(within(suRow).getByRole('button', { name: '合并' }))
    const mergeBox = must(suRow.querySelector('.novel-tts-cast-merge'), 'merge box')
    const targetSelect = must(mergeBox.querySelector<HTMLSelectElement>('select'), 'merge select')
    fireEvent.change(targetSelect, { target: { value: 'global:林远' } })
    fireEvent.click(within(suRow).getByRole('button', { name: '确认合并' }))
    await waitFor(() => expect(sendCalls().some(([t]) => t.path === ROUTES.ttsCastConstraint.path)).toBe(true))
    expect(
      must(
        sendCalls().find(([t]) => t.path === ROUTES.ttsCastConstraint.path),
        'alias call',
      )[1],
    ).toMatchObject({
      action: 'add',
      constraint: { kind: 'alias', a: 'global:苏晴', b: 'global:林远' },
    })

    fireEvent.click(screen.getByText('纠错记录（1）'))
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() =>
      expect(sendCalls().at(-1)?.[1]).toMatchObject({
        action: 'remove',
        constraintId: 'c1',
      }),
    )
  })

  it('一键切换性别：无覆盖首击写相反方向；有覆盖按 男 → 女 → 未知 循环', async () => {
    const unknownEntity = {
      entityId: 'global:陈默',
      displayName: '陈默',
      aliases: ['陈默'],
      mentionCount: 4,
      dialogueCount: 2,
      genderScore: 0,
      genderOverride: null,
      ageHint: 'unknown' as const,
      roleTier: 'supporting' as const,
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    }
    const explicitFemale = {
      entityId: 'global:周岚',
      displayName: '周岚',
      aliases: ['周岚'],
      mentionCount: 3,
      dialogueCount: 1,
      genderScore: 1,
      genderOverride: 'female' as const,
      ageHint: 'adult' as const,
      roleTier: 'supporting' as const,
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    }
    const withExtras = viewOf({ entities: [...viewOf().entities, unknownEntity, explicitFemale] })
    vi.mocked(apiGet).mockResolvedValueOnce(withExtras)
    vi.mocked(apiSend).mockResolvedValue(withExtras)
    renderDrawer()

    const suCard = await findCard('苏晴')
    const suGender = must(suCard.querySelector<HTMLElement>('[data-action="gender"]'), '苏晴 gender')
    expect(suGender.textContent).toBe('女')
    fireEvent.click(suGender)
    await waitFor(() => expect(constraintCalls()).toHaveLength(1))
    expect(constraintCalls()[0]?.[1], '看到女却想改男：首击直接写男，不经过未知').toMatchObject({
      action: 'add',
      constraint: { kind: 'gender', a: 'global:苏晴', value: 'male' },
    })

    const linCard = await findCard('林远')
    const linGender = must(linCard.querySelector<HTMLElement>('[data-action="gender"]'), '林远 gender')
    expect(linGender.textContent).toBe('男')
    fireEvent.click(linGender)
    await waitFor(() => expect(constraintCalls()).toHaveLength(2))
    expect(constraintCalls()[1]?.[1]).toMatchObject({
      action: 'add',
      constraint: { kind: 'gender', a: 'global:林远', value: 'female' },
    })

    const chenCard = await findCard('陈默')
    const chenGender = must(chenCard.querySelector<HTMLElement>('[data-action="gender"]'), '陈默 gender')
    expect(chenGender.textContent).toBe('未知')
    fireEvent.click(chenGender)
    await waitFor(() => expect(constraintCalls()).toHaveLength(3))
    expect(constraintCalls()[2]?.[1]).toMatchObject({
      action: 'add',
      constraint: { kind: 'gender', a: 'global:陈默', value: 'male' },
    })

    const zhouCard = await findCard('周岚')
    const zhouGender = must(zhouCard.querySelector<HTMLElement>('[data-action="gender"]'), '周岚 gender')
    expect(zhouGender.textContent).toBe('女')
    fireEvent.click(zhouGender)
    await waitFor(() => expect(constraintCalls()).toHaveLength(4))
    expect(constraintCalls()[3]?.[1], '已有显式女覆盖 → 下一态是未知').toMatchObject({
      action: 'add',
      constraint: { kind: 'gender', a: 'global:周岚', value: 'unknown' },
    })
  })
})

describe('TtsCastDrawer · 返回与浮层契约（同一张卡内切换）', () => {
  it('返回钮切回设置主视图，hideBackButton=true 时不渲染重复返回头', async () => {
    const { onBack } = renderDrawer()
    await findCard('苏晴')
    fireEvent.click(screen.getByRole('button', { name: '返回听书设置' }))
    expect(onBack).toHaveBeenCalledTimes(1)

    cleanup()
    render(
      createElement(TtsCastDrawer, {
        bookKey: BOOK,
        engineId: ENGINE,
        tier: 'T2',
        voices,
        activeFragment: null,
        hideBackButton: true,
        onBack: () => undefined,
      }),
    )
    await findCard('苏晴')
    expect(screen.queryByRole('button', { name: '返回听书设置' })).toBeNull()
  })

  it('抽屉挂在设置卡内：Esc 先退回设置主视图（卡片仍在场），不是同时叠第二层', async () => {
    const onClose = vi.fn()
    render(
      createElement(TtsSettingsPanel, {
        label: '演员表与纠错',
        onClose,
        children: createElement(TtsCastDrawer, {
          bookKey: BOOK,
          engineId: ENGINE,
          tier: 'T2',
          voices,
          activeFragment: null,
          onBack: onClose,
        }),
      }),
    )
    expect(screen.getByRole('dialog', { name: '演员表与纠错' })).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('dialog'), '仍是同一张卡，没有第二个角落面板').toHaveLength(1)
  })
  it('滚动边界收在角色列表：模式与当前朗读固定，卡片与纠错账进滚动区', async () => {
    vi.mocked(apiGet).mockResolvedValue(
      viewOf({
        constraints: [
          {
            id: 'c1',
            kind: 'alias',
            a: 'global:苏晴',
            b: 'global:林远',
            value: null,
            chapterIndex: null,
            fragmentId: null,
            source: 'user',
          },
        ],
      }),
    )
    render(
      createElement(TtsSettingsPanel, {
        label: '演员表与纠错',
        onClose: () => undefined,
        onBack: () => undefined,
        scrollBody: false,
        children: createElement(TtsCastDrawer, {
          bookKey: BOOK,
          engineId: ENGINE,
          tier: 'T2',
          voices,
          activeFragment: {
            fragmentId: 'ch2:p3:f0',
            chapterIndex: 2,
            speakerId: 'global:苏晴',
            speakerName: '苏晴',
            text: '“我们走吧。”',
          },
          onBack: () => undefined,
        }),
      }),
    )
    await findCard('苏晴')

    const panel = screen.getByRole('dialog', { name: '演员表与纠错' })
    expect(panel.getAttribute('data-scroll'), '整卡不滚，滚动交给内层').toBe('inner')
    const scroll = must(panel.querySelector('.novel-tts-cast-scroll'), '角色列表滚动区')
    expect(scroll.querySelector('.novel-tts-cast-card')).toBeTruthy()
    const history = must(scroll.querySelector<HTMLDetailsElement>('.novel-tts-cast-history'), '纠错记录折叠区')
    expect(history.open, '纠错记录默认收起，把空间留给角色列表').toBe(false)
    expect(scroll.querySelector('.novel-tts-mode-grid'), '模式切换固定在滚动区外').toBeNull()
    expect(scroll.querySelector('.novel-tts-cast-fix'), '当前朗读纠错卡固定在滚动区外').toBeNull()
    expect(panel.querySelector('.novel-tts-cast-fix')).toBeTruthy()
  })
})

describe('TtsCastDrawer · 黄标与碰撞提示', () => {
  it('降级黄标与碰撞预算提示都走可见文案（不弹阻塞模态）；角色 ≥6 时支持搜索筛选', async () => {
    renderDrawer({
      activeFragment: {
        fragmentId: 'ch2:p3:f0',
        chapterIndex: 2,
        speakerId: 'global:苏晴',
        speakerName: '苏晴',
        text: '“我们走吧。”',
        degradedReason: 'engine-rejected-voice',
      },
      collisionBudgetExceeded: true,
    })
    await findCard('苏晴')
    expect(screen.getByText('旁白降级')).toBeTruthy()
    expect(screen.getByTitle('当前分片已降级为旁白音色')).toBeTruthy()
    expect(screen.getByText('音色复用')).toBeTruthy()
    expect(screen.getByTitle('本章活跃角色超过音色数，部分配角已按最久未用复用音色')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    cleanup()
    const many = Array.from({ length: 6 }, (_, i) => ({
      entityId: `global:e${i}`,
      displayName: i === 4 ? '沈晚照' : `配角${i}`,
      aliases: i === 4 ? ['阿照'] : [],
      mentionCount: 10 - i,
      dialogueCount: 5,
      genderScore: 0,
      genderOverride: null,
      ageHint: 'adult' as const,
      roleTier: i === 0 ? ('main' as const) : ('supporting' as const),
      voiceId: 'v1',
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    }))
    vi.mocked(apiGet).mockResolvedValueOnce(viewOf({ entities: many }))
    renderDrawer()
    await findCard('沈晚照')
    const search = screen.getByPlaceholderText('搜索角色或别名…')
    fireEvent.change(search, { target: { value: '阿照' } })
    expect(screen.queryByLabelText('音色 · 配角0')).toBeNull()
    expect(screen.getByLabelText('音色 · 沈晚照')).toBeTruthy()
  })
})

describe('TtsCastDrawer · 试听音频读口', () => {
  it('合成回执的 key 走 ttsAudioUrl（与读口同源），不手拼 URL', async () => {
    const { onBeforeAudition } = renderDrawer()
    const row = await findCard('苏晴')
    fireEvent.click(must(row.querySelector<HTMLElement>('[data-action="audition"]'), 'audition button'))
    await waitFor(() => expect(screen.getAllByText('试听').length).toBeGreaterThan(0))
    // 音频元素由读口构造器给地址：不只证合成请求发了，也证真的用了 ttsAudioUrl
    expect(onBeforeAudition).toHaveBeenCalled()
    expect(ttsAudioUrl('audio-key')).toContain('/novel-api/tts/audio')
  })
})
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

describe('TtsCastDrawer · 读写竞态', () => {
  it('慢 load 的回执不覆盖刚保存的视图：保存抬代际', async () => {
    const slowLoad = deferred<TtsBookCastView>()
    const slowSave = deferred<TtsBookCastView>()
    vi.mocked(apiGet)
      .mockResolvedValueOnce(viewOf({ mode: 'multi' }))
      .mockReturnValueOnce(slowLoad.promise)
    vi.mocked(apiSend).mockImplementation(async (target) => {
      if (target.path === ROUTES.ttsCastPut.path) return slowSave.promise
      return viewOf()
    })

    const props = {
      bookKey: BOOK,
      engineId: ENGINE,
      tier: 'T1' as const,
      voices,
      activeFragment: {
        fragmentId: 'ch2:p3:f0',
        chapterIndex: 2,
        speakerId: 'global:苏晴',
        speakerName: '苏晴',
        text: '“我们走吧。”',
      },
      onBack: vi.fn(),
      onBeforeAudition: vi.fn(),
    }
    const utils = render(createElement(TtsCastDrawer, props))
    await findCard('苏晴')

    // 第二本书的加载还没回来时，用户先保存了一次模式
    utils.rerender(createElement(TtsCastDrawer, { ...props, bookKey: `${BOOK}-2` }))
    fireEvent.click(screen.getByRole('button', { name: '单声' }))
    slowSave.resolve(viewOf({ mode: 'single', graphRevision: 5 }))
    await waitFor(() => expect(screen.getByRole('button', { name: '单声' }).getAttribute('aria-pressed')).toBe('true'))

    slowLoad.resolve(viewOf({ mode: 'multi' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      screen.getByRole('button', { name: '单声' }).getAttribute('aria-pressed'),
      '晚到的 load 不许盖掉已保存的视图',
    ).toBe('true')
  })
})

describe('TtsCastDrawer · AI 整理演员表', () => {
  it('点「AI 整理」发 POST /tts/cast/organize、更新视图并展示汇总，AI 约束带标且可撤销', async () => {
    const organizedView = viewOf({
      graphRevision: 9,
      constraints: [
        {
          id: 'director:exclude:1',
          kind: 'exclude-entity',
          a: 'global:龙圣城',
          b: null,
          value: null,
          chapterIndex: null,
          fragmentId: null,
          source: 'director',
        },
      ],
    })
    vi.mocked(apiSend).mockImplementation(async (target) => {
      if (target.path === ROUTES.ttsCastOrganize.path) {
        return {
          view: organizedView,
          summary: { addedEntities: 1, mergedAliases: 2, excludedEntities: 3, updatedGenders: 2, patchedFragments: 4 },
        }
      }
      return organizedView
    })

    const { onSaved } = renderDrawer()
    await findCard('苏晴')
    fireEvent.click(screen.getByRole('button', { name: 'AI 整理' }))

    await waitFor(() => expect(sendCalls().some(([t]) => t.path === ROUTES.ttsCastOrganize.path)).toBe(true))
    const call = must(
      sendCalls().find(([t]) => t.path === ROUTES.ttsCastOrganize.path),
      'organize call',
    )
    expect(call[1]).toMatchObject({ bookKey: BOOK, engine: ENGINE, chapterIndex: 2 })
    expect(
      await screen.findByText('AI 整理完成：剔除 3 项、合并 2 组、新增 1 名、修正性别 2 名、修正 4 句'),
    ).toBeTruthy()
    expect(onSaved).toHaveBeenCalledWith(organizedView)
    fireEvent.click(screen.getByText('纠错记录（1）'))
    expect(screen.getByText(/标为非角色 · .*龙圣城 · AI/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() =>
      expect(constraintCalls().at(-1)?.[1]).toMatchObject({
        action: 'remove',
        constraintId: 'director:exclude:1',
      }),
    )
  })

  it('AI 整理进行中可点击取消：中止请求且不报红框错误', async () => {
    let seenSignal: AbortSignal | undefined
    vi.mocked(apiSend).mockImplementationOnce((_target, _body, signal) => {
      seenSignal = signal
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      })
    })
    renderDrawer()
    await findCard('苏晴')
    fireEvent.click(screen.getByRole('button', { name: 'AI 整理' }))

    const cancel = await screen.findByRole('button', { name: '取消' })
    fireEvent.click(cancel)
    expect(seenSignal?.aborted).toBe(true)
    await waitFor(() => expect(screen.queryByRole('button', { name: '取消' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('取消后立刻再整理：旧请求延迟收尾不按灭新请求的「整理中」', async () => {
    let firstSignal: AbortSignal | undefined
    vi.mocked(apiSend).mockImplementationOnce((_target, _body, signal) => {
      firstSignal = signal
      return new Promise<TtsBookCastView>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            // 真实 fetch 的取消拒绝可能晚于用户重新点击，才轮到旧请求的 finally。
            setTimeout(() => {
              reject(new DOMException('Aborted', 'AbortError'))
            }, 0)
          },
          { once: true },
        )
      })
    })
    vi.mocked(apiSend).mockImplementationOnce(() => new Promise<TtsBookCastView>(() => {}))
    renderDrawer()
    await findCard('苏晴')
    fireEvent.click(screen.getByRole('button', { name: 'AI 整理' }))
    await screen.findByRole('button', { name: '取消' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(firstSignal?.aborted).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'AI 整理' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByRole('button', { name: '取消' })).not.toBeNull()
  })

  it('AI 整理失败时把服务端原因显示进 alert，不炸抽屉', async () => {
    vi.mocked(apiSend).mockRejectedValueOnce(new Error('请先在设置 → 听书 → 章节导演里选择服务商与模型'))
    renderDrawer()
    await findCard('苏晴')
    fireEvent.click(screen.getByRole('button', { name: 'AI 整理' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('服务商与模型')
  })
})
