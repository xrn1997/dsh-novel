// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigDraftController } from '../../../packages/client/src/sources/config-draft.js'
import {
  ENTRY_ID,
  type ConfigFormSnapshot,
  type SettingsSurface,
} from '../../../packages/client/src/sources/config-settings.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { fakeConfigForms, type FakeConfigFormsOptions } from '../fake-host.js'

/**
 * 设置草稿控制器（零 React / 零 DOM）：ADR-0192 的版本核验、权限冲突阻断、跨字段闸、
 * 不安全基线回退与保存 / 离页生命周期都在进程内验证，不经过整页 DOM 渲染。
 */

const controllers: ConfigDraftController[] = []

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
})

function setup(options: FakeConfigFormsOptions = {}) {
  const forms = fakeConfigForms(options)
  const surface: SettingsSurface = { form: forms.get(ENTRY_ID), mirror: forms.describe() }
  const dropped: number[] = []
  const controller = new ConfigDraftController({
    surface,
    translate: () => zhTranslate,
    reportDropped: (count) => dropped.push(count),
  })
  controller.start()
  controllers.push(controller)
  return { forms, surface, controller, dropped }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('ConfigDraftController 状态投影', () => {
  it('加载中 / 读失败 / 条目不可用分别落态，就绪时投影字段与覆盖标记', () => {
    const loading = fakeConfigForms({ describeFailure: '设置服务未挂载' })
    const loadingSurface: SettingsSurface = { form: loading.get(ENTRY_ID), mirror: loading.describe() }
    const loadingController = new ConfigDraftController({
      surface: loadingSurface,
      translate: () => zhTranslate,
    })
    loadingController.start()
    controllers.push(loadingController)
    expect(loadingController.getSnapshot()).toEqual({
      status: 'unavailable',
      reason: '设置服务未挂载',
    })

    const missing = setup({ missing: true })
    expect(missing.controller.getSnapshot()).toMatchObject({ status: 'unavailable' })
    expect((missing.controller.getSnapshot() as { reason?: string }).reason).toBeUndefined()

    const ready = setup({ value: { searchParallel: 5 }, user: { searchParallel: 5 } })
    const state = ready.controller.getSnapshot()
    expect(state.status).toBe('ready')
    if (state.status !== 'ready') throw new Error('预期的就绪态')
    expect(state.fields.searchParallel).toEqual({ text: '5', overridden: true, invalid: false, dirty: false })
    expect(state.fields.searchTimeoutMs.overridden).toBe(false)
    expect(state).toMatchObject({ writable: true, dirty: false, invalid: false, blocked: null, needsOverwrite: false })
  })

  it('初读仍在加载时催一次镜像说明，重复 start 不重复订阅', async () => {
    const ensure = vi.fn(async () => {})
    const snapshot: ConfigFormSnapshot = {
      status: 'loading',
      value: null,
      base: null,
      user: null,
      writable: true,
      revision: undefined,
    }
    let subscribed = 0
    let unsubscribed = 0
    const surface: SettingsSurface = {
      form: {
        getSnapshot: () => snapshot,
        subscribe: () => {
          subscribed += 1
          return () => {
            unsubscribed += 1
          }
        },
        mutate: async () => false,
      },
      mirror: { getSnapshot: () => ({ error: null }), subscribe: () => () => {}, ensure },
    }
    const controller = new ConfigDraftController({ surface, translate: () => zhTranslate })
    controllers.push(controller)
    expect(controller.getSnapshot()).toEqual({ status: 'loading' })
    controller.start()
    controller.start()
    expect(controller.getSnapshot()).toEqual({ status: 'loading' })
    expect(ensure).toHaveBeenCalledTimes(1)
    expect(subscribed).toBe(1)
    controller.dispose()
    expect(unsubscribed).toBe(1)
  })
})

describe('ConfigDraftController 跨字段闸与版本冲突', () => {
  it('启用章节导演必须有服务商与模型：阻塞时保存不发 mutate，补齐后放行', () => {
    const { controller, forms } = setup({
      value: { ttsDirectorEnabled: true, ttsDirectorProvider: '', ttsDirectorModel: '' },
    })
    const blocked = controller.getSnapshot()
    expect(blocked).toMatchObject({ status: 'ready', blocked: 'config.saveBlocked.directorModel', invalid: true })
    controller.edit('ttsDirectorModel', 'deepseek-chat', 0)
    controller.save()
    expect(forms.mutateCalls).toHaveLength(0)
    controller.edit('ttsDirectorProvider', 'deepseek', 0)
    expect(controller.getSnapshot()).toMatchObject({ blocked: null, invalid: false })
    controller.save()
    expect(forms.mutateCalls).toHaveLength(1)
    expect(forms.mutateCalls[0]?.ops).toEqual([
      { op: 'set', path: ['ttsDirectorProvider'], value: 'deepseek' },
      { op: 'set', path: ['ttsDirectorModel'], value: 'deepseek-chat' },
    ])
  })

  it('普通字段版本过期：须显式覆盖，覆盖按最新版本提交；继续编辑仍保留原编辑版本', async () => {
    const { controller, forms } = setup({ value: { searchParallel: 5 } })
    controller.edit('searchParallel', '8', 0)
    forms.update({ searchParallel: 6 })
    expect(controller.getSnapshot()).toMatchObject({
      status: 'ready',
      needsOverwrite: true,
      blocked: null,
      invalid: false,
    })
    controller.save()
    expect(forms.mutateCalls).toHaveLength(0)
    controller.edit('searchParallel', '9', 1)
    controller.overwrite(1)
    await settle()
    expect(forms.mutateCalls).toHaveLength(1)
    expect(forms.mutateCalls[0]).toEqual({
      ns: ENTRY_ID,
      ops: [{ op: 'set', path: ['searchParallel'], value: 9 }],
      revision: 1,
    })
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: false, needsOverwrite: false })
  })

  it('确认覆盖只作用于屏幕上核对过的版本，再次更新后必须重新确认', () => {
    const { controller, forms } = setup({ value: { searchParallel: 5 } })
    controller.edit('searchParallel', '8', 0)
    forms.update({ searchParallel: 6 })
    const shown = controller.getSnapshot()
    if (shown.status !== 'ready') throw new Error('预期的就绪态')
    expect(shown.needsOverwrite).toBe(true)
    forms.update({ searchParallel: 7 })
    controller.overwrite(shown.revision)
    expect(forms.mutateCalls).toHaveLength(0)
    expect(controller.getSnapshot()).toMatchObject({ needsOverwrite: true, dirty: true })
    controller.overwrite(2)
    expect(forms.mutateCalls).toMatchObject([{ revision: 2 }])
  })

  it.each(['重选', '恢复继承'])('旧页面的权限%s不能放开新版本的拒绝项', (action) => {
    const { controller, forms } = setup({
      defaults: { agentRead: 'allow' },
      value: { agentTools: 'always', agentRead: 'ask' },
      user: { agentRead: 'ask' },
    })
    const shown = controller.getSnapshot()
    if (shown.status !== 'ready') throw new Error('预期的就绪态')
    forms.update({ agentRead: 'deny' })
    if (action === '重选') controller.edit('agentRead', 'allow', shown.revision)
    else controller.reset('agentRead', shown.revision)
    controller.save()
    expect(forms.mutateCalls).toHaveLength(0)
    expect(controller.getSnapshot()).toMatchObject({ fields: { agentRead: { text: 'deny' } } })
  })

  it('权限字段版本过期：标陈旧、禁止覆盖，重新选择后按新版本提交', async () => {
    const { controller, forms } = setup({ value: { agentTools: 'always', agentRead: 'ask' } })
    controller.edit('agentRead', 'allow', 0)
    forms.update({ agentRead: 'deny' })
    const stale = controller.getSnapshot()
    expect(stale.status).toBe('ready')
    if (stale.status !== 'ready') throw new Error('预期的就绪态')
    expect(stale.fields.agentRead).toMatchObject({
      text: 'allow',
      stalePermission: true,
      dirty: true,
    })
    expect(stale).toMatchObject({
      blocked: 'config.saveBlocked.agentConflict',
      invalid: true,
      needsOverwrite: false,
    })
    controller.save()
    controller.overwrite(1)
    expect(forms.mutateCalls).toHaveLength(0)

    // 逐项重选：同一文本按当前版本重记草稿，冲突随之解除
    controller.edit('agentRead', 'allow', stale.revision)
    expect(controller.getSnapshot()).toMatchObject({ blocked: null, invalid: false })
    controller.save()
    await settle()
    expect(forms.mutateCalls).toEqual([
      {
        ns: ENTRY_ID,
        ops: [{ op: 'set', path: ['agentRead'], value: 'allow' }],
        revision: 1,
      },
    ])
  })

  it('权限冲突压过普通字段覆盖：两字段同时过期也不提供覆盖保存', () => {
    const { controller, forms } = setup({
      value: { searchParallel: 5, agentTools: 'always', agentRead: 'ask' },
    })
    controller.edit('searchParallel', '8', 0)
    controller.edit('agentRead', 'allow', 0)
    forms.update({ searchParallel: 6, agentRead: 'deny' })
    expect(controller.getSnapshot()).toMatchObject({
      blocked: 'config.saveBlocked.agentConflict',
      needsOverwrite: false,
      invalid: true,
    })
    controller.overwrite(1)
    controller.save()
    expect(forms.mutateCalls).toHaveLength(0)
  })

  it('非法草稿阻止保存，改回已保存值即撤掉该格草稿', () => {
    const { controller, forms } = setup({ value: { searchParallel: 5 } })
    controller.edit('searchParallel', 'abc', 0)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: true, invalid: true })
    controller.save()
    expect(forms.mutateCalls).toHaveLength(0)
    controller.edit('searchParallel', '5', 0)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: false, invalid: false })
  })
})

describe('ConfigDraftController 恢复继承与不安全基线', () => {
  it('未覆盖字段只撤本地草稿；已覆盖字段预览继承值并于保存时发 unset', async () => {
    const { controller, forms } = setup({
      value: { searchParallel: 5 },
      defaults: { searchParallel: 3 },
      user: { searchParallel: 5 },
    })
    controller.edit('searchParallel', '8', 0)
    controller.reset('searchParallel', 0)
    const preview = controller.getSnapshot()
    expect(preview.status).toBe('ready')
    if (preview.status !== 'ready') throw new Error('预期的就绪态')
    expect(preview.fields.searchParallel.text).toBe('3')
    expect(forms.mutateCalls).toHaveLength(0)
    controller.save()
    await settle()
    expect(forms.mutateCalls[0]?.ops).toEqual([{ op: 'unset', path: ['searchParallel'] }])

    const local = setup({ value: { proxyUrl: 'http://a' } })
    local.controller.edit('proxyUrl', 'http://b', 0)
    local.controller.reset('proxyUrl', 0)
    expect(local.controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: false })
    local.controller.save()
    await settle()
    expect(local.forms.mutateCalls).toHaveLength(0)
  })

  it('没有可信字符串基线时权限恢复继承退回显式关闭，不拿 unset 盲目放开', async () => {
    const { controller, forms } = setup({
      defaults: { agentTools: undefined, agentRead: undefined },
      value: { agentTools: 'always', agentRead: 'allow' },
      user: { agentTools: 'always', agentRead: 'allow' },
    })
    controller.reset('agentTools', 0)
    controller.reset('agentRead', 0)
    const state = controller.getSnapshot()
    expect(state.status).toBe('ready')
    if (state.status !== 'ready') throw new Error('预期的就绪态')
    expect(state.fields.agentTools.text).toBe('off')
    expect(state.fields.agentRead.text).toBe('deny')
    controller.save()
    await settle()
    expect(forms.mutateCalls[0]?.ops).toEqual([
      { op: 'set', path: ['agentRead'], value: 'deny' },
      { op: 'set', path: ['agentTools'], value: 'off' },
    ])
  })

  it('权限字段有可信字符串基线时恢复继承仍走 unset', async () => {
    const { controller, forms } = setup({
      defaults: { agentTools: 'always' },
      value: { agentTools: 'off' },
      user: { agentTools: 'off' },
    })
    controller.reset('agentTools', 0)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: true })
    controller.save()
    await settle()
    expect(forms.mutateCalls[0]?.ops).toEqual([{ op: 'unset', path: ['agentTools'] }])
  })
})

describe('ConfigDraftController 保存与离页生命周期', () => {
  it('同版本被拒记翻译后的失败文案，放弃修改清空草稿与失败', async () => {
    const { controller, forms } = setup({ value: { searchParallel: 5 }, mutateFailure: true })
    controller.edit('searchParallel', '8', 0)
    controller.save()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', saving: true })
    await settle()
    expect(controller.getSnapshot()).toMatchObject({
      status: 'ready',
      saving: false,
      failure: zhTranslate('config.rejected'),
      dirty: true,
    })
    controller.discard()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', dirty: false, failure: null })
    expect(forms.mutateCalls).toHaveLength(1)
  })

  it('在途写入期间拒绝再次保存、编辑与放弃；抛出异常原文进失败位', async () => {
    const forms = fakeConfigForms({ value: { searchParallel: 5 } })
    const surface: SettingsSurface = { form: forms.get(ENTRY_ID), mirror: forms.describe() }
    let resolveMutation: (accepted: boolean) => void = () => {}
    const mutate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveMutation = resolve
        }),
    )
    surface.form.mutate = mutate
    const controller = new ConfigDraftController({ surface, translate: () => zhTranslate })
    controllers.push(controller)
    controller.start()
    controller.edit('searchParallel', '8', 0)
    controller.save()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', saving: true })
    controller.save()
    controller.edit('searchParallel', '9', 0)
    controller.discard()
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', saving: true, dirty: true })
    resolveMutation(true)
    await settle()
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot()).toMatchObject({ status: 'ready', saving: false, dirty: false })

    const failing = fakeConfigForms({ value: { searchParallel: 5 } })
    const failingSurface: SettingsSurface = { form: failing.get(ENTRY_ID), mirror: failing.describe() }
    failingSurface.form.mutate = vi.fn(async () => {
      throw new Error('写入队列已断开')
    })
    const failingController = new ConfigDraftController({
      surface: failingSurface,
      translate: () => zhTranslate,
    })
    controllers.push(failingController)
    failingController.start()
    failingController.edit('searchParallel', '8', 0)
    failingController.save()
    await settle()
    expect(failingController.getSnapshot()).toMatchObject({
      status: 'ready',
      saving: false,
      failure: '写入队列已断开',
      dirty: true,
    })
  })

  it('离页上报：有草稿报草稿数，干净离开不报；保存被拒后落地仍补报', async () => {
    const dirty = setup({ value: { searchParallel: 5, searchTimeoutMs: 15000 } })
    dirty.controller.edit('searchParallel', '8', 0)
    dirty.controller.edit('searchTimeoutMs', '20000', 0)
    dirty.controller.dispose()
    expect(dirty.dropped).toEqual([2])

    const clean = setup()
    clean.controller.dispose()
    expect(clean.dropped).toEqual([])

    const rejected = setup({ value: { searchParallel: 5 }, mutateFailure: true })
    rejected.controller.edit('searchParallel', '8', 0)
    rejected.controller.save()
    rejected.controller.dispose()
    expect(rejected.dropped).toEqual([])
    await settle()
    expect(rejected.dropped).toEqual([1])

    const acceptedForms = fakeConfigForms({ value: { searchParallel: 5 } })
    const acceptedSurface: SettingsSurface = {
      form: acceptedForms.get(ENTRY_ID),
      mirror: acceptedForms.describe(),
    }
    let resolveAccepted: (accepted: boolean) => void = () => {}
    acceptedSurface.form.mutate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAccepted = resolve
        }),
    )
    const acceptedDropped: number[] = []
    const accepted = new ConfigDraftController({
      surface: acceptedSurface,
      translate: () => zhTranslate,
      reportDropped: (count) => acceptedDropped.push(count),
    })
    controllers.push(accepted)
    accepted.start()
    accepted.edit('searchParallel', '8', 0)
    accepted.save()
    accepted.dispose()
    resolveAccepted(true)
    await settle()
    expect(acceptedDropped).toEqual([])
  })
})
