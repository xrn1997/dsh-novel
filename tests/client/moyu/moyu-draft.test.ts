// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { waitFor } from '@testing-library/react'
import type { Context } from '@deepseek-ai/cordis'
import type { DraftAttachmentId } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  addMoyuDraftFiles,
  bindMoyuDraft,
  exitMoyuPlanMode,
  moyuDraftStore,
  openMoyuDraftSession,
  releaseMoyuDraft,
  removeMoyuDraftAttachment,
  resetMoyuDraftForTests,
  retryMoyuDraftAttachment,
  setMoyuDraftText,
  submitMoyuDraft,
  watchMoyuDraftLifecycle,
} from '../../../src/client/moyu/draft.js'
import { zhTranslate } from '../../../src/client/copy/index.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'
import type { FakeMoyuHost } from './fake-moyu-host.js'

const t = zhTranslate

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
    retryMoyuDraftAttachment(id)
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

  it('dispose 抑制迟到的提交导航', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('send me')
    host.conversation.holdSubmit = true
    const pending = submitMoyuDraft(host.port, undefined, t)
    releaseMoyuDraft()
    host.conversation.settleSubmit()
    expect((await pending).kind).toBe('retained')
    expect(host.openSessionCalls).toEqual([])
  })

  it('clear 清空文字与附件但保留空白租约', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('clear me')
    await addMoyuDraftFiles([new File(['a'], 'a.txt', { type: 'text/plain' })])
    releaseMoyuDraft('clear')
    expect(moyuDraftStore.get()).toMatchObject({ status: 'ready', sessionId: 's-1', draft: '', attachmentIds: [] })
    expect(host.sessions.releasedSessionIds).toEqual([])
    expect(host.conversation.releasedAttachmentIds).toHaveLength(1)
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
    const cleanups: Array<() => void> = []
    watchMoyuDraftLifecycle({
      effect: (setup: () => () => void) => { cleanups.push(setup()) },
    } as unknown as Context)
    await bindMoyuDraft(host.port, 'w-1')
    cleanups[0]?.()
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('发送前依次应用预设、权限与模型', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    setMoyuDraftText('run')
    const result = await submitMoyuDraft(host.port, {
      agentPreset: 'ptc',
      permission: 'read-only',
      model: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
    }, t)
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

  it('claimed 态下支持追加文字、附带附件、清除或提交（含保留失败收敛）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ', hint: '描述目标', attachments: true }, '/goal ')
    expect(moyuDraftStore.get()).toMatchObject({ phase: 'claimed', claim: { name: 'goal', token: '/goal ' } })
    expect(setMoyuDraftText('/goal 补齐测试')).toBe(true)
    expect(host.conversation.draftOf('s-1')).toBe('/goal 补齐测试')
    expect(await addMoyuDraftFiles([new File(['g'], 'goal.txt', { type: 'text/plain' })])).toBe(true)

    host.conversation.retainDraftOnSubmit = true
    const retained = await submitMoyuDraft(host.port, undefined, t)
    expect(retained.kind).toBe('retained')
    expect(host.openSessionCalls).toEqual([])

    host.conversation.retainDraftOnSubmit = false
    const submitted = await submitMoyuDraft(host.port, undefined, t)
    expect(submitted).toEqual({ kind: 'submitted', sessionId: 's-1' })
    expect(host.openSessionCalls).toEqual(['s-1'])
  })

  it('退格删到激活命令＝按宿主口径整枚删掉 chip 并释放 claim（不再有 ✕）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    expect(setMoyuDraftText('/goa 描述')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 0, end: 1 } })
    expect(moyuDraftStore.get()).toMatchObject({ draft: ' 描述', claim: undefined, phase: 'plain' })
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
    host.conversation.seedOccurrences('s-1', [{
      occurrenceId: 1, source: 'file', ref: 'a.md', offset: 6, length: 2, label: '描述', clipboardText: '描述',
    }])
    // 全空白结果不含 chip 字面：chip 的文本跨度随这次删除被整枚删掉，整份落定不丢东西
    expect(setMoyuDraftText('')).toBe(true)
    expect(host.sessions.bailCalls).toHaveLength(0)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '', claim: undefined, phase: 'plain' })
  })

  it('热词表随宿主输入触发器同步进快照（草稿 token 的着色依据）', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setLexicon(new Map([['/', ['goal', 'plan']], ['@', ['a.ts']]]))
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

  it('从 0 起改写（选区替换 / 整段粘贴）按字面量落定并释放 claim', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    expect(setMoyuDraftText('换成一段话')).toBe(true)
    expect(host.sessions.bailCalls).toHaveLength(0)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '换成一段话', claim: undefined, phase: 'plain' })
  })

  it('草稿里已有引用 chip 时，触及命令的整份改写被拒且草稿不动', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ' }, '/goal 描述')
    host.conversation.seedOccurrences('s-1', [{
      occurrenceId: 1, source: 'file', ref: 'a.md', offset: 6, length: 2, label: '描述', clipboardText: '描述',
    }])
    expect(setMoyuDraftText('换成一段话')).toBe(false)
    expect(moyuDraftStore.get()).toMatchObject({ draft: '/goal 描述', claim: { name: 'goal' } })
    expect(host.sessions.bailCalls).toHaveLength(0)
  })

  it('没有活 claim 时 [0,1) 的删除走普通编辑，不会被当成删命令 chip', async () => {
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('abc')).toBe(true)
    expect(setMoyuDraftText('bc')).toBe(true)
    expect(host.sessions.bailCalls.at(-1)?.payload).toMatchObject({ text: '', span: { start: 0, end: 1 } })
    expect(moyuDraftStore.get().draft).toBe('abc')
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
})
