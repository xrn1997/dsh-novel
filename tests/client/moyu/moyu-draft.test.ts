// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import { deferred } from '../../support/async.js'
import { must } from '../../support/fixture.js'
import type { Context } from '@deepseek-ai/cordis'
import type { DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  addMoyuDraftFiles,
  bindMoyuDraft,
  exitMoyuPlanMode,
  moyuDraftStore,
  openMoyuDraftSession,
  releaseMoyuDraft,
  releaseMoyuDraftKeepingContent,
  removeMoyuDraftAttachment,
  resetMoyuDraftForTests,
  retryMoyuDraftAttachment,
  setMoyuDraftText,
  submitMoyuDraft,
  watchMoyuDraftLifecycle,
} from '../../../packages/client/src/moyu/draft.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { moyuWorkspaceStore } from '../../../packages/client/src/moyu/host.js'
import type { MoyuHostPort } from '../../../packages/client/src/moyu/host.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'
import type { FakeMoyuHost } from './fake-moyu-host.js'

const t = zhTranslate

function installDraftLifecycle(): () => void {
  const cleanups: Array<() => void> = []
  watchMoyuDraftLifecycle({
    effect: (setup: () => () => void) => {
      cleanups.push(setup())
    },
  } as unknown as Context)
  return must(cleanups[0], '插件收口')
}

describe('摸鱼工作区会话草稿', () => {
  let host: FakeMoyuHost

  beforeEach(() => {
    resetMoyuDraftForTests()
    host = makeFakeMoyuHost({ launchFaces: true })
  })

  it('隐藏连接并 retain 空白会话，不导航', async () => {
    const result = await bindMoyuDraft(host.port, 'w-1')
    expect(result).toEqual({ ok: true, sessionId: 's-1' })
    expect(host.connectCalls).toEqual([{ workspaceId: 'w-1', sessionId: 's-1' }])
    expect(host.sessions.retainedSessionIds).toEqual(['s-1'])
    expect(host.openSessionCalls).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', sessionId: 's-1', draft: '' })
  })

  it('重叠绑定只允许最后一代安装租约，并释放被取代的引用', async () => {
    host.sessions.knownSessionIds.add('s-1')
    host.sessions.knownSessionIds.add('s-2')
    host.sessions.holdReady = true
    const first = bindMoyuDraft(host.port, 'w-1')
    await waitFor(() => expect(host.sessions.retainedSessionIds).toEqual(['s-1']))
    const second = bindMoyuDraft(host.port, 'w-2')
    await waitFor(() => expect(host.sessions.retainedSessionIds).toEqual(['s-1', 's-2']))
    host.sessions.settleReady()
    await Promise.all([first, second])
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', sessionId: 's-2' })
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('绑定等待期间释放会取消安装并收掉已取得的引用', async () => {
    host.sessions.holdReady = true
    const pending = bindMoyuDraft(host.port, 'w-1')
    await waitFor(() => expect(host.sessions.retainedSessionIds).toEqual(['s-1']))
    releaseMoyuDraft()
    host.sessions.settleReady()
    await pending
    expect(moyuDraftStore.get().status).toBe('unavailable')
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('ready 拒绝也释放立即取得的引用并如实报错', async () => {
    host.sessions.failNextReady = new Error('宿主未就绪')
    const result = await bindMoyuDraft(host.port, 'w-1')
    expect(result).toMatchObject({ ok: false, reason: 'error' })
    // 引用是宿主「立即拥有」的租约：ready 失败同样是拿到了引用，必须 release。
    expect(host.sessions.releasedSessionIds).toContain('s-1')
    expect(moyuDraftStore.get()).toMatchObject({ status: 'error', message: '宿主未就绪' })
  })

  it('retain 携带来源标记与可取消的 signal', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(host.sessions.retainOptions).toEqual([{ sessionId: 's-1', source: 'novelMoyu', hasSignal: true }])
  })

  it('目标空白会话已有草稿时拒绝接管且不改写', async () => {
    host.reuseSessionId = 's-existing'
    host.sessions.knownSessionIds.add('s-existing')
    host.conversation.seedDraft('s-existing', 'host draft')
    const result = await bindMoyuDraft(host.port, 'w-1')
    expect(result).toMatchObject({ ok: false, reason: 'conflict', sessionId: 's-existing' })
    expect(host.conversation.draftOf('s-existing')).toBe('host draft')
    expect(host.sessions.releasedSessionIds).toContain('s-existing')
    expect(moyuDraftStore.get()).toMatchObject({ status: 'conflict', sessionId: 's-existing' })
  })

  it('有内容时拒绝切换到另一工作区', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('keep me')).toBe(true)
    const result = await bindMoyuDraft(host.port, 'w-2')
    expect(result).toMatchObject({ ok: false, reason: 'busy' })
    expect(host.connectCalls).toHaveLength(1)
    expect(moyuDraftStore.get().draft).toBe('keep me')
  })

  it('文字编辑通过 scoped insert-text 写入宿主草稿', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('hello')).toBe(true)
    expect(host.conversation.draftOf('s-1')).toBe('hello')
    expect(moyuDraftStore.get().draft).toBe('hello')
  })

  it('文件按顺序注册为宿主草稿附件', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    const first = new File(['a'], 'a.txt', { type: 'text/plain' })
    const second = new File(['b'], 'b.png', { type: 'image/png' })
    expect(await addMoyuDraftFiles([first, second])).toBe(true)
    expect(host.conversation.createdDrafts).toEqual([{ sessionId: 's-1', files: [first, second], uploadImages: true }])
    expect(moyuDraftStore.get().attachments.map((attachment) => attachment.file.name)).toEqual(['a.txt', 'b.png'])
    expect(moyuDraftStore.get().attachmentIds).toHaveLength(2)
  })

  it('附件挂载抛异常时释放已创建的浏览器附件', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.throwOnAddAttachments = true
    expect(await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])).toBe(false)
    expect(moyuDraftStore.get().attachmentIds).toEqual([])
    expect(host.conversation.releasedAttachmentIds).toHaveLength(1)
  })

  it('移除附件同时摘掉宿主草稿 id 并释放浏览器附件', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])
    const id = moyuDraftStore.get().attachmentIds[0] as DraftAttachmentId
    removeMoyuDraftAttachment(id)
    expect(moyuDraftStore.get().attachmentIds).toEqual([])
    expect(host.conversation.releasedAttachmentIds).toEqual([id])
  })

  it('上传中禁止提交，失败可重试', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])
    const id = moyuDraftStore.get().attachmentIds[0] as DraftAttachmentId
    host.conversation.setUploadStates({ [id]: { status: 'uploading', loaded: 1, total: 2 } })
    expect((await submitMoyuDraft(host.port, undefined, t)).kind).toBe('retained')
    expect(host.conversation.submits).toEqual([])
    host.conversation.setUploadStates({ [id]: { status: 'error', message: 'upload failed' } })
    expect(retryMoyuDraftAttachment(id)).toBe(true)
    expect(host.conversation.retriedAttachmentIds).toEqual([id])
    expect(moyuDraftStore.get().uploads[id]?.status).toBe('ready')
  })

  it('附件-only 提交成功后精确导航到同一会话', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toEqual({ kind: 'submitted', sessionId: 's-1' })
    expect(host.openSessionCalls).toEqual(['s-1'])
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('宿主保留草稿时不导航并报告未完成', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('do not lose me')
    host.conversation.retainDraftOnSubmit = true
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result.kind).toBe('retained')
    expect(host.openSessionCalls).toEqual([])
    expect(moyuDraftStore.get().draft).toBe('do not lose me')
  })

  it('宿主把 `/` 提交 adjudicate 成 action 命令：不导航、不报未完成、租约保留', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', undefined, '/plan off')
    await waitFor(() => expect(moyuDraftStore.get().draft).toBe('/plan off'))
    host.conversation.submitAs = 'action-command'
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toEqual({ kind: 'handled' })
    expect(host.openSessionCalls).toEqual([])
    // 命令不是消息接收：草稿标签页与租约都留在摸鱼台，只有宿主消费掉的那段文字消失。
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', sessionId: 's-1', draft: '' })
  })

  it('宿主把 `/` 提交 adjudicate 成 popup 命令：不导航、草稿保留、不报未完成', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', undefined, '/plan')
    await waitFor(() => expect(moyuDraftStore.get().draft).toBe('/plan'))
    host.conversation.submitAs = 'popup-command'
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toEqual({ kind: 'handled' })
    expect(host.openSessionCalls).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', draft: '/plan' })
  })

  it('提交开始前释放会话，既不发送也不导航', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    host.conversation.holdSubmit = true
    const pending = submitMoyuDraft(host.port, undefined, t)
    releaseMoyuDraft()
    host.conversation.settleSubmit()
    expect((await pending).kind).toBe('retained')
    expect(host.conversation.submits).toHaveLength(0)
    expect(host.openSessionCalls).toEqual([])
  })

  it('预设在途时插件卸载，不继续选择模型或发送', async () => {
    const dispose = installDraftLifecycle()
    const gate = deferred<undefined>()
    const presets = must(host.port.agentPresets, '预设服务')
    const select = vi.spyOn(presets, 'select').mockImplementation(async () => {
      await gate.promise
      return { ok: true, value: undefined }
    })
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('test')
    const pending = submitMoyuDraft(host.port, { agentPreset: 'ptc', model: { provider: 'deepseek', model: 'v4' } }, t)
    expect(select).toHaveBeenCalled()
    dispose()
    gate.resolve(undefined)
    await pending
    expect(host.launch.modelSelectCalls).toHaveLength(0)
    expect(host.conversation.submits).toHaveLength(0)
  })

  it.each(['回执前', '回执后'])('消息已发出，%s立即卸载，不再导航或改写清空后的现场', async (stage) => {
    const dispose = installDraftLifecycle()
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('test')
    host.conversation.holdSubmit = true
    const pending = submitMoyuDraft(host.port, undefined, t)
    await waitFor(() => expect(moyuDraftStore.get().phase).toBe('sending'))
    expect(host.conversation.submits).toHaveLength(1)
    if (stage === '回执前') dispose()
    host.conversation.settleSubmit()
    if (stage === '回执后') dispose()
    await pending
    expect(host.openSessionCalls).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({ status: 'unavailable', sessionId: null, message: null })
  })

  it('清空文字与移除附件保留空白租约（不再有 release 的 clear 模式）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('clear me')
    await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])
    const id = moyuDraftStore.get().attachmentIds[0] as DraftAttachmentId
    expect(setMoyuDraftText('')).toBe(true)
    removeMoyuDraftAttachment(id)
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', sessionId: 's-1', draft: '', attachmentIds: [] })
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(host.conversation.releasedAttachmentIds).toEqual([id])
  })

  it('宿主接收后导航失败保留可恢复状态，重试打开同一会话', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    host.failNextOpenSession = new Error('navigation failed')
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toMatchObject({ kind: 'accepted', sessionId: 's-1' })
    expect(moyuDraftStore.get()).toMatchObject({ status: 'accepted', sessionId: 's-1', draft: '' })
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(openMoyuDraftSession()).toBe(true)
    expect(host.openSessionCalls).toEqual(['s-1', 's-1'])
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('插件 fiber 收口时释放隐藏租约', async () => {
    const dispose = installDraftLifecycle()
    await bindMoyuDraft(host.port, 'w-1')
    dispose()
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('发送前依次应用预设、权限与模型', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('run')
    const result = await submitMoyuDraft(
      host.port,
      {
        agentPreset: 'ptc',
        permission: 'read-only',
        model: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
      },
      t,
    )
    expect(result.kind).toBe('submitted')
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'ptc' }])
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission read-only' }])
    expect(host.launch.modelSelectCalls).toEqual([
      { sessionId: 's-1', provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
    ])
  })

  it('setMoyuDraftText 以 scoped actx 作为 thisArg 调用 bail', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    const actx = host.sessions.scope('s-1')
    expect(setMoyuDraftText('scoped hello')).toBe(true)
    expect(host.sessions.bailCalls).toHaveLength(1)
    expect(host.sessions.bailCalls[0]?.subject).toBe(actx)
    expect(host.sessions.bailCalls[0]?.event).toBe('slash/input-insert-text')
  })

  it('claimed 提交是宿主命令执行（submitting）：不导航、不报未完成、清稿后租约仍在', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ', hint: '描述目标', attachments: true }, '/goal ')
    expect(moyuDraftStore.get()).toMatchObject({ phase: 'claimed', claim: { name: 'goal', token: '/goal ' } })
    expect(setMoyuDraftText('/goal 补齐测试')).toBe(true)
    expect(host.conversation.draftOf('s-1')).toBe('/goal 补齐测试')
    expect(await addMoyuDraftFiles([new File(['g'], 'goal.txt', { type: 'text/plain' })])).toBe(true)

    const result = await submitMoyuDraft(host.port, undefined, t)
    // 即时命令执行完留在摸鱼输入框：不是消息接收，也不报未完成（`ADR-0112` 决定 5）。
    expect(result).toEqual({ kind: 'handled' })
    expect(host.openSessionCalls).toEqual([])
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'ready',
      sessionId: 's-1',
      draft: '',
      claim: undefined,
      phase: 'plain',
    })
  })

  it('claimed 命令 settle 失败（宿主回 claimed 并发 notice）：保留租约与草稿、不报未完成', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    await waitFor(() => expect(moyuDraftStore.get().draft).toBe('/goal 描述'))
    host.conversation.claimedCommandFails = true
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toEqual({ kind: 'handled' })
    expect(host.openSessionCalls).toEqual([])
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'ready',
      sessionId: 's-1',
      draft: '/goal 描述',
      phase: 'claimed',
    })
  })

  it('退格删到激活命令＝按宿主口径整枚删掉 chip 并释放 claim（不再有 ✕）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    expect(setMoyuDraftText('/goa 描述')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 0, end: 1 } })
    expect(moyuDraftStore.get()).toMatchObject({ draft: ' 描述', claim: undefined, phase: 'plain' })
  })

  it('选中跨过命令 chip 连同后随文本再删：只删所选，删掉的字不许原样长回来', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal abcdef')
    // 选中 `/goal abc` 删掉：剪贴板 [0,9) 折进 detect 坐标是 [0,5)——chip 占一个 U+FFFC，
    // 后随那 3 个字也在这笔删除里。只删 chip（[0,1)）会把「 abc」原样长回来。
    expect(setMoyuDraftText('def')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 0, end: 5 } })
    expect(host.conversation.draftOf('s-1')).toBe('def')
    expect(moyuDraftStore.get()).toMatchObject({ draft: 'def', claim: undefined, phase: 'plain' })
  })

  it('删空整份草稿（命令在内）直接清空并释放 claim', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'plan', token: '/plan ' }, '/plan ')
    expect(setMoyuDraftText('')).toBe(true)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '', claim: undefined, phase: 'plain' })
  })

  it('claim 与引用 chip 并存时删到只剩空白：整枚 chip 随删除落定，claim 释放（不经「改写落成字面量」护栏）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    host.conversation.seedOccurrences('s-1', [
      {
        occurrenceId: 1,
        source: 'file',
        ref: 'a.md',
        offset: 6,
        length: 2,
        label: '描述',
        clipboardText: '描述',
      },
    ])
    // 全空白结果不含 chip 字面：chip 的文本跨度随这次删除被整枚删掉，整份落定不丢东西
    expect(setMoyuDraftText('')).toBe(true)
    expect(host.sessions.bailCalls).toHaveLength(0)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '', claim: undefined, phase: 'plain' })
  })

  it('热词表随宿主输入触发器同步进快照（草稿 token 的着色依据）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setLexicon(
      new Map([
        ['/', ['goal', 'plan']],
        ['@', ['a.ts']],
      ]),
    )
    expect(moyuDraftStore.get().lexicon.get('/')).toEqual(['goal', 'plan'])
    expect(moyuDraftStore.get().lexicon.get('@')).toEqual(['a.ts'])
  })

  it('输入触发器晚到：同工作区再次 bind 换上新端口并接上热词表订阅', async () => {
    await bindMoyuDraft({ ...host.port, inputTriggers: undefined }, 'w-1')
    host.conversation.setLexicon(new Map([['/', ['goal']]]))
    expect(moyuDraftStore.get().lexicon.size).toBe(0)
    await bindMoyuDraft(host.port, 'w-1')
    expect(moyuDraftStore.get().lexicon.get('/')).toEqual(['goal'])
    // 换端口后订阅也接上了：之后的名单变化继续进快照
    host.conversation.setLexicon(new Map([['/', ['goal', 'plan']]]))
    expect(moyuDraftStore.get().lexicon.get('/')).toEqual(['goal', 'plan'])
  })

  it('从 0 起整枚替换命令 chip：走宿主原子编辑（detect [0,1) → chip 整枚删 + 落字面量）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    expect(setMoyuDraftText('换成一段话')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '换成一段话', span: { start: 0, end: 4 } })
    expect(host.conversation.draftOf('s-1')).toBe('换成一段话')
    expect(moyuDraftStore.get()).toMatchObject({ draft: '换成一段话', claim: undefined, phase: 'plain' })
  })

  it('未整枚覆盖命令 chip 的替换（切入 chip 内部）被拒、草稿不动', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    expect(setMoyuDraftText('/gxal 描述')).toBe(false)
    expect(host.sessions.bailCalls).toHaveLength(0)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '/goal 描述', claim: { name: 'goal' } })
  })

  it('含引用 chip 时整枚命令替换：chip 与引用整枚删除、claim 释放', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    host.conversation.seedOccurrences('s-1', [
      {
        occurrenceId: 1,
        source: 'file',
        ref: 'a.md',
        offset: 6,
        length: 2,
        label: '描述',
        clipboardText: '描述',
      },
    ])
    await waitFor(() => expect(moyuDraftStore.get().occurrences).toHaveLength(1))
    expect(setMoyuDraftText('换成一段话')).toBe(true)
    // 剪贴板 [0,8) → detect [0,3)：两枚 chip 各占一个 U+FFFC，替换覆盖整枚。
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '换成一段话', span: { start: 0, end: 3 } })
    expect(host.conversation.draftOf('s-1')).toBe('换成一段话')
    expect(moyuDraftStore.get()).toMatchObject({
      draft: '换成一段话',
      claim: undefined,
      phase: 'plain',
      occurrences: [],
    })
  })

  it('含引用 chip 时整枚命令 chip 可替换：引用保留并平移到新偏移', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    host.conversation.seedOccurrences('s-1', [
      {
        occurrenceId: 1,
        source: 'file',
        ref: 'a.md',
        offset: 6,
        length: 2,
        label: '描述',
        clipboardText: '描述',
      },
    ])
    await waitFor(() => expect(moyuDraftStore.get().occurrences).toHaveLength(1))
    expect(setMoyuDraftText('x 描述')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: 'x', span: { start: 0, end: 1 } })
    expect(host.conversation.draftOf('s-1')).toBe('x 描述')
    expect(moyuDraftStore.get()).toMatchObject({
      draft: 'x 描述',
      claim: undefined,
      phase: 'plain',
      occurrences: [{ offset: 2, length: 2 }],
    })
  })

  it('没有活 claim 时 [0,1) 的删除走普通编辑：宿主按 span 真删首字（不是尾部追加）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('abc')).toBe(true)
    expect(setMoyuDraftText('bc')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 0, end: 1 } })
    expect(host.conversation.draftOf('s-1')).toBe('bc')
    expect(moyuDraftStore.get().draft).toBe('bc')
  })

  it('同步会话实况投影（plan / modelSelection / permissions）并支持退出计划模式', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.sessions.setPlanActive('s-1', true)
    host.sessions.setModelProjection('s-1', { provider: 'deepseek', model: 'v4-flash' })
    host.sessions.setPermissionProjection('s-1', 'read-only')
    expect(moyuDraftStore.get()).toMatchObject({
      planActive: true,
      sessionModel: { provider: 'deepseek', model: 'v4-flash' },
      sessionPermission: 'read-only',
    })
    expect(await exitMoyuPlanMode(t)).toBeNull()
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/plan off' }])
    expect(moyuDraftStore.get().planActive).toBe(false)
  })

  it('宿主不认 /plan off（matched=false）：返回失败文案、不刷新芯片', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.sessions.setPlanActive('s-1', true)
    host.sessions.commandMatched = false
    expect(await exitMoyuPlanMode(t)).toBe(t('reader.moyu.err.unknownCommand'))
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/plan off' }])
    expect(moyuDraftStore.get().planActive).toBe(true)
  })

  it('中间删改按 detect 坐标映射回剪贴板：引用 chip 之后的偏移随之平移', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('ab描述cd')).toBe(true)
    host.conversation.seedOccurrences('s-1', [
      {
        occurrenceId: 1,
        source: 'file',
        ref: 'a.md',
        offset: 2,
        length: 2,
        label: '描述',
        clipboardText: '描述',
      },
    ])
    await waitFor(() => expect(moyuDraftStore.get().occurrences).toHaveLength(1))
    // 删掉 chip 前一个字：插件事先把 [1,2) 译成 detect [1,2)，宿主假体再映回剪贴板 [1,2)。
    expect(setMoyuDraftText('a描述cd')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 1, end: 2 } })
    expect(host.conversation.draftOf('s-1')).toBe('a描述cd')
    expect(moyuDraftStore.get()).toMatchObject({
      draft: 'a描述cd',
      occurrences: [{ offset: 1, length: 2 }],
    })
  })

  it('整枚引用 chip 在中间被删除：detect 单字符跨度映回整枚剪贴板跨度', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('ab描述cd')).toBe(true)
    host.conversation.seedOccurrences('s-1', [
      {
        occurrenceId: 1,
        source: 'file',
        ref: 'a.md',
        offset: 2,
        length: 2,
        label: '描述',
        clipboardText: '描述',
      },
    ])
    await waitFor(() => expect(moyuDraftStore.get().occurrences).toHaveLength(1))
    expect(setMoyuDraftText('abcd')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 2, end: 3 } })
    expect(host.conversation.draftOf('s-1')).toBe('abcd')
    expect(moyuDraftStore.get()).toMatchObject({ draft: 'abcd', occurrences: [] })
  })

  it('导航面退场时提交：保留 accepted/session-id 与打开入口，不当成功收摊', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    const withoutNavigation: MoyuHostPort = { ...host.port, uiWorkspace: undefined }
    const result = await submitMoyuDraft(withoutNavigation, undefined, t)
    expect(result).toMatchObject({ kind: 'accepted', sessionId: 's-1', message: t('reader.moyu.err.uiWorkspace') })
    expect(host.openSessionCalls).toEqual([])
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      message: t('reader.moyu.err.uiWorkspace'),
    })
    // 租约仍在（打开入口可用）；宿主会话由后一次点击导航过去。
    expect(openMoyuDraftSession()).toBe(true)
    expect(host.openSessionCalls).toEqual(['s-1'])
  })

  it('打开入口再失败时返回 false 且保留现场（不静默当成功）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    host.failNextOpenSession = new Error('navigation failed')
    const result = await submitMoyuDraft(host.port, undefined, t)
    expect(result).toMatchObject({ kind: 'accepted', sessionId: 's-1' })
    host.failNextOpenSession = new Error('navigation failed again')
    expect(openMoyuDraftSession()).toBe(false)
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      message: 'navigation failed again',
    })
    expect(host.sessions.releasedSessionIds).toEqual([])
  })

  it('accepted 现场（消息已收下、草稿已清）再遇服务退场：会话身份与打开入口都留下', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    const withoutNavigation: MoyuHostPort = { ...host.port, uiWorkspace: undefined }
    expect(await submitMoyuDraft(withoutNavigation, undefined, t)).toMatchObject({ kind: 'accepted', sessionId: 's-1' })
    // 宿主收下消息后清空草稿：内容判据为假，但 accepted 现场仍在等用户点「打开宿主会话」。
    expect(moyuDraftStore.get()).toMatchObject({ status: 'accepted', sessionId: 's-1', draft: '' })
    releaseMoyuDraftKeepingContent('services gone')
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      message: 'services gone',
    })
    // 端口与入口一起留下：同一枚会话仍可导航过去（不是点了没反应的死现场）。
    expect(openMoyuDraftSession()).toBe(true)
    expect(host.openSessionCalls).toEqual(['s-1'])
  })

  it('释放留下的可恢复现场（无租约）不被重绑覆盖：草稿与会话身份都等用户处置', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('keep me')
    releaseMoyuDraftKeepingContent('services gone')
    const result = await bindMoyuDraft(host.port, 'w-1')
    expect(result).toMatchObject({ ok: false, reason: 'busy' })
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      draft: 'keep me',
      message: 'services gone',
    })
    expect(host.connectCalls).toHaveLength(1)
  })

  it('accepted 待导航现场不许被换工作区的新绑定收走', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    const withoutNavigation: MoyuHostPort = { ...host.port, uiWorkspace: undefined }
    expect(await submitMoyuDraft(withoutNavigation, undefined, t)).toMatchObject({ kind: 'accepted', sessionId: 's-1' })
    expect(await bindMoyuDraft(host.port, 'w-2')).toMatchObject({ ok: false, reason: 'busy' })
    expect(moyuDraftStore.get()).toMatchObject({ status: 'accepted', sessionId: 's-1' })
    expect(host.sessions.releasedSessionIds).toEqual([])
  })

  it('附件重试面缺席（无租约）时返回 false，调用方按失败呈报', () => {
    expect(retryMoyuDraftAttachment('draft-missing' as DraftAttachmentId)).toBe(false)
  })

  it('释放判据单点：有内容走可恢复现场（留会话身份），无内容普通释放', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('keep me')
    releaseMoyuDraftKeepingContent('services gone')
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      draft: 'keep me',
      message: 'services gone',
    })
    expect(host.sessions.releasedSessionIds).toContain('s-1')

    resetMoyuDraftForTests()
    const empty = makeFakeMoyuHost()
    await bindMoyuDraft(empty.port, 'w-1')
    releaseMoyuDraftKeepingContent('services gone')
    expect(moyuDraftStore.get()).toMatchObject({ status: 'unavailable', sessionId: null })
    expect(empty.sessions.releasedSessionIds).toContain('s-1')
  })

  it('普通释放留下的草稿文本再遇恢复释放不被静默清空', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('keep me')).toBe(true)
    releaseMoyuDraft()
    // 普通释放只留文本，会话身份已收走。
    expect(moyuDraftStore.get()).toMatchObject({ status: 'unavailable', sessionId: null, draft: 'keep me' })
    releaseMoyuDraftKeepingContent('services gone')
    expect(moyuDraftStore.get()).toMatchObject({ draft: 'keep me', message: 'services gone' })
  })

  it('代际失效留下孤儿空白会话诊断（console.warn 带 sessionId，不静默）', async () => {
    const seen: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      seen.push(args.map(String).join(' '))
    })
    try {
      host.sessions.holdReady = true
      const first = bindMoyuDraft(host.port, 'w-1')
      await waitFor(() => expect(host.sessions.retainedSessionIds).toEqual(['s-1']))
      const second = bindMoyuDraft(host.port, 'w-2')
      await waitFor(() => expect(host.sessions.retainedSessionIds).toEqual(['s-1', 's-2']))
      host.sessions.settleReady()
      await Promise.all([first, second])
      expect(seen.some((line) => line.includes('s-1') && line.includes('orphaned'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('工作区选择由非空收敛为空：模块级释放带内容租约并留可恢复现场', async () => {
    const dispose = installDraftLifecycle()
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('keep me')).toBe(true)
    moyuWorkspaceStore.set({ available: true, options: [{ workspaceId: 'w-1', title: '工作区一' }], boundId: 'w-1' })
    moyuWorkspaceStore.set({ available: true, options: [], boundId: null })
    expect(host.sessions.releasedSessionIds).toContain('s-1')
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      draft: 'keep me',
      message: t('reader.moyu.workspace.invalidated'),
    })
    dispose()
  })

  it('0.4+ 同一工作区主目录变更：干净空白租约重连对齐新目录；已有未发草稿时绝不丢稿', async () => {
    const first = await bindMoyuDraft(host.port, 'w-1', undefined, '/dir/a')
    expect(first).toEqual({ ok: true, sessionId: 's-1' })

    // 同一目录再次 bind 不重连
    const same = await bindMoyuDraft(host.port, 'w-1', undefined, '/dir/a')
    expect(same).toEqual({ ok: true, sessionId: 's-1' })
    expect(host.connectCalls).toHaveLength(1)

    // 干净空白租约遇到主目录变化：释放旧会话并重连到新主目录
    const realigned = await bindMoyuDraft(host.port, 'w-1', undefined, '/dir/b')
    expect(realigned).toEqual({ ok: true, sessionId: 's-2' })
    expect(host.sessions.releasedSessionIds).toContain('s-1')
    expect(host.connectCalls).toHaveLength(2)

    // 已有草稿时主目录再次变化：保留当前租约与草稿，不静默丢稿
    expect(setMoyuDraftText('draft in progress')).toBe(true)
    const kept = await bindMoyuDraft(host.port, 'w-1', undefined, '/dir/c')
    expect(kept).toEqual({ ok: true, sessionId: 's-2' })
    expect(host.connectCalls).toHaveLength(2)
    expect(moyuDraftStore.get().draft).toBe('draft in progress')
  })
})
