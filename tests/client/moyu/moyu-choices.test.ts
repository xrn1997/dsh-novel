// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  MOYU_DANGEROUS_PERMISSIONS,
  defaultModelRoute,
  defaultPresetOf,
  effortChoicesOf,
  effortLabelOf,
  filterModelGroups,
  isPermissionSelectable,
  isPresetOffered,
  isPresetSelectable,
  loadMoyuLaunchCatalog,
  matchModelRoute,
  modelRouteGroups,
  parseModelCatalog,
  parsePermissionCatalog,
  parsePresetRoster,
  permissionByValue,
  permissionDescription,
  permissionText,
  presetById,
  presetNeedsCodingTools,
  presetText,
  titleCasePresetName,
} from '../../../packages/client/src/moyu/choices.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import type { MoyuPresetOption } from '../../../packages/client/src/moyu/choices.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'

const t = zhTranslate

/** 发射台三目录的解析 / 缺省裁决 / 显示名解析（宿主公开面的防御式投影）。 */
describe('摸鱼发射参数目录', () => {
  it('预设名册：认 id、可选名称与描述、isDefault；形状不认＝null，坏行跳过', () => {
    expect(
      parsePresetRoster({
        presets: [
          { id: 'standard', isDefault: true },
          { id: 'ptc', name: 'PTC', description: '批量工具' },
        ],
      }),
    ).toEqual([
      { id: 'standard', isDefault: true },
      { id: 'ptc', name: 'PTC', description: '批量工具', isDefault: false },
    ])
    expect(parsePresetRoster({ presets: [{ name: '缺 id' }, { id: '' }, 'junk', { id: 'ok' }] })).toEqual([
      { id: 'ok', isDefault: false },
    ])
    expect(parsePresetRoster({})).toBeNull()
    expect(parsePresetRoster(null)).toBeNull()
  })

  it('访问模式目录：options + defaultPreset；缺字段＝null', () => {
    expect(
      parsePermissionCatalog({
        options: [
          { value: 'read-only', name: 'read-only' },
          { value: 'x', name: 'X', description: '自定义' },
          { name: '缺 value' },
        ],
        defaultPreset: 'read-only',
      }),
    ).toEqual({
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'x', name: 'X', description: '自定义' },
      ],
      defaultPreset: 'read-only',
    })
    expect(parsePermissionCatalog({ options: [] })).toBeNull()
    expect(parsePermissionCatalog({ options: [], defaultPreset: 'x' })?.options).toEqual([])
  })

  it('宿主要求确认的访问模式只提供已有对应风险提示的选项', () => {
    const catalog = parsePermissionCatalog({
      options: [
        { value: 'auto', name: 'auto', requiresConfirmation: true },
        { value: 'external', name: 'external', requiresConfirmation: true },
        { value: 'custom', name: 'custom' },
      ],
      defaultPreset: 'custom',
    })
    expect(catalog?.options.filter(isPermissionSelectable).map((option) => option.value)).toEqual(['auto', 'custom'])
  })

  it('模型目录：按提供商分组展平路由，推理档取 defaultEffort；缺省路由可缺席', () => {
    const parsed = parseModelCatalog({
      default: { provider: 'p1', model: 'm1' },
      groups: [
        {
          id: 'p1',
          name: 'P1',
          models: [
            {
              id: 'm1',
              name: 'M1',
              reasoning: {
                defaultEffort: 'high',
                efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }, { name: '坏行' }],
              },
            },
            { id: 'm2', name: 'M2' },
          ],
        },
        { id: 'p2', name: 'P2', models: [{ id: 'x', name: 'X' }] },
      ],
    })
    expect(parsed).toEqual({
      default: { provider: 'p1', model: 'm1' },
      routes: [
        {
          provider: 'p1',
          providerName: 'P1',
          model: 'm1',
          name: 'M1',
          defaultEffort: 'high',
          efforts: [
            { id: 'low', name: '低' },
            { id: 'high', name: '高' },
          ],
        },
        { provider: 'p1', providerName: 'P1', model: 'm2', name: 'M2', efforts: [] },
        { provider: 'p2', providerName: 'P2', model: 'x', name: 'X', efforts: [] },
      ],
    })
    expect(parseModelCatalog({ groups: [] })).toEqual({ default: null, routes: [] })
    expect(parseModelCatalog({})).toBeNull()
    expect(parseModelCatalog({ groups: 'junk' })).toBeNull()
  })

  it('预设显示名：内置（不发名称）走词典，自发布名称原样', () => {
    expect(presetText({ id: 'standard', isDefault: true }, t).name).toBe('标准模式')
    expect(presetText({ id: 'chat', isDefault: false }, t)).toEqual({
      name: '聊天模式',
      description: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
    })
    expect(presetText({ id: 'ptc', isDefault: false }, t).name).toBe('PTC 模式')
    expect(presetText({ id: 'custom', name: '我的模式', description: '自述', isDefault: false }, t)).toEqual({
      name: '我的模式',
      description: '自述',
    })
  })

  it('新版仅按聊天设置隐藏内置的非默认聊天模式，不会隐藏默认项或同名自定义项', () => {
    const modes = (entry: object) => parsePresetRoster({ presets: [entry], unavailable: {} }) ?? []
    const visible = (entry: object) => modes(entry).filter((row) => isPresetOffered(row, false))
    expect(visible({ id: 'chat' })).toHaveLength(0)
    expect(visible({ id: 'chat', isDefault: true })).toHaveLength(1)
    expect(visible({ id: 'chat', name: '访谈' })).toHaveLength(1)
    expect(visible({ id: 'minimal' })).toHaveLength(1)
    expect(visible({ id: 'ptc', broken: 'missing plugin' })).toHaveLength(0)
    expect(visible({ id: 'cordis', name: '我的插件' }).map((row) => presetText(row, t).name)).toEqual(['我的插件'])
  })

  it('名册 broken 与开发者工具档：坏行不可选，PTC / 极简跟随宿主开关，自定义同名不受影响', () => {
    const parsed = parsePresetRoster({
      presets: [
        { id: 'standard', isDefault: true },
        { id: 'ptc', broken: 'plugin dsh-tool-x is missing' },
        { id: 'ptc-custom', name: '我的 PTC' },
      ],
    })
    expect(parsed?.[0]).toEqual({ id: 'standard', isDefault: true })
    expect(parsed?.[1]?.broken).toBe('plugin dsh-tool-x is missing')
    const healthy: MoyuPresetOption = { id: 'standard', isDefault: true }
    const broken: MoyuPresetOption = { id: 'ptc', isDefault: false, broken: 'plugin dsh-tool-x is missing' }
    const custom: MoyuPresetOption = { id: 'ptc-custom', name: '我的 PTC', isDefault: false }
    expect(isPresetSelectable(healthy)).toBe(true)
    expect(isPresetSelectable(broken)).toBe(false)
    expect(presetNeedsCodingTools(healthy)).toBe(false)
    expect(presetNeedsCodingTools(broken)).toBe(true)
    expect(presetNeedsCodingTools(custom), '自定义同名预设不跟开发工具开关').toBe(false)
    expect(isPresetSelectable({ id: 'ptc', isDefault: false })).toBe(true)
    // 提供判据 = 可选 + 开发者工具档位：菜单、chip 回退与发射共用
    const ptc: MoyuPresetOption = { id: 'ptc', isDefault: false }
    expect(isPresetOffered(ptc, true)).toBe(true)
    expect(isPresetOffered(ptc, false)).toBe(false)
    expect(isPresetOffered(custom, false)).toBe(true)
    expect(isPresetOffered(broken, true)).toBe(false)
  })

  it('访问模式显示名：内置走词典，自定义按宿主规则标题化', () => {
    expect(permissionText({ value: 'read-only', name: 'read-only' }, t)).toBe('仅可查看')
    expect(permissionText({ value: 'workspace-write', name: 'workspace-write' }, t)).toBe('工作区内修改')
    expect(permissionText({ value: 'danger-full-access', name: 'danger-full-access' }, t)).toBe('完全权限')
    expect(permissionText({ value: 'auto', name: 'auto' }, t)).toBe('自动审查')
    expect(permissionText({ value: 'custom', name: 'team-review' }, t)).toBe('Team Review')
    expect(permissionText({ value: 'custom', name: '团队审查' }, t)).toBe('团队审查')
    expect(titleCasePresetName('a-b')).toBe('A B')
    expect(titleCasePresetName('A B')).toBe('A B')
  })

  it('访问模式说明：auto 走词典，其余透传宿主描述；危险值清单只含内置两项', () => {
    expect(permissionDescription({ value: 'auto', name: 'auto' }, t)).toBe(
      '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。',
    )
    expect(permissionDescription({ value: 'custom', name: 'X', description: '宿主描述' }, t)).toBe('宿主描述')
    expect(permissionDescription({ value: 'custom', name: 'X' }, t)).toBeUndefined()
    expect([...MOYU_DANGEROUS_PERMISSIONS].sort()).toEqual(['auto', 'danger-full-access'])
  })

  it('缺省与查找：isDefault 优先、空表＝null；按 id/value 找行', () => {
    const presets = parsePresetRoster({ presets: [{ id: 'a' }, { id: 'b', isDefault: true }] }) ?? []
    const catalog = { presets, permissions: null, models: null }
    expect(defaultPresetOf(catalog)?.id).toBe('b')
    expect(presetById(catalog, 'a')?.id).toBe('a')
    expect(presetById(catalog, 'gone')).toBeNull()
    expect(defaultPresetOf({ presets: [], permissions: null, models: null })).toBeNull()
    // 缺省行 broken 时回退到第一个可选行；全 broken ＝ null（chip 退场）
    const brokenDefault = parsePresetRoster({ presets: [{ id: 'a', isDefault: true, broken: 'x' }, { id: 'b' }] }) ?? []
    expect(defaultPresetOf({ presets: brokenDefault, permissions: null, models: null })?.id).toBe('b')
    const allBroken = parsePresetRoster({ presets: [{ id: 'a', isDefault: true, broken: 'x' }] }) ?? []
    expect(defaultPresetOf({ presets: allBroken, permissions: null, models: null })).toBeNull()

    const permissions = parsePermissionCatalog({
      options: [{ value: 'read-only', name: 'read-only' }],
      defaultPreset: 'read-only',
    })
    expect(permissionByValue({ presets: null, permissions, models: null }, 'read-only')?.value).toBe('read-only')
    expect(permissionByValue({ presets: null, permissions, models: null }, 'gone')).toBeNull()
  })

  it('模型缺省与分组：缺省不可路由＝null；分组按提供商首次出现排序', () => {
    const models = parseModelCatalog({
      default: { provider: 'gone', model: 'x' },
      groups: [
        { id: 'p2', name: 'P2', models: [{ id: 'b', name: 'B' }] },
        { id: 'p1', name: 'P1', models: [{ id: 'a', name: 'A' }] },
        { id: 'p2', name: 'P2', models: [{ id: 'c', name: 'C' }] },
      ],
    })
    const catalog = { presets: null, permissions: null, models }
    expect(defaultModelRoute(catalog)).toBeNull()
    expect(modelRouteGroups(catalog).map((group) => [group.id, group.routes.map((route) => route.model)])).toEqual([
      ['p2', ['b', 'c']],
      ['p1', ['a']],
    ])

    const routable = parseModelCatalog({
      default: { provider: 'p1', model: 'a', reasoningEffort: 'low' },
      groups: [
        {
          id: 'p1',
          name: 'P1',
          models: [
            {
              id: 'a',
              name: 'A',
              reasoning: {
                defaultEffort: 'high',
                efforts: [
                  { id: 'low', name: '低' },
                  { id: 'high', name: '高' },
                ],
              },
            },
          ],
        },
      ],
    })
    expect(defaultModelRoute({ presets: null, permissions: null, models: routable })?.defaultEffort).toBe('low')
  })

  it('推理等级：缺省档与档位表按宿主口径投影，无推理元数据的模型没有这一段', () => {
    const route = {
      provider: 'p',
      providerName: 'P',
      model: 'm',
      name: 'M',
      defaultEffort: 'high',
      efforts: [
        { id: 'low', name: '低' },
        { id: 'high', name: '高' },
      ],
    }
    expect(effortChoicesOf(route, t)).toEqual([
      { effort: 'low', label: '低' },
      { effort: 'high', label: '高' },
    ])
    expect(effortLabelOf(route, 'low', t)).toBe('低')
    expect(effortLabelOf(route, undefined, t)).toBe('高')

    const noDefault = { provider: 'p', providerName: 'P', model: 'y', name: 'Y', efforts: [{ id: 'a', name: 'A' }] }
    expect(effortChoicesOf(noDefault, t)).toEqual([
      { effort: undefined, label: 'Default' },
      { effort: 'a', label: 'A' },
    ])
    expect(effortLabelOf(noDefault, undefined, t)).toBe('Default')

    const plain = { provider: 'p', providerName: 'P', model: 'x', name: 'X', efforts: [] }
    expect(effortChoicesOf(plain, t)).toEqual([])
    expect(effortLabelOf(plain, undefined, t)).toBeUndefined()
  })

  it('目录装载：面缺席/读失败/抛异常都只降级这一格，其余两面照常', async () => {
    const bare = makeFakeMoyuHost()
    expect(await loadMoyuLaunchCatalog(bare.port)).toEqual({ presets: null, permissions: null, models: null })

    const wired = makeFakeMoyuHost({ launchFaces: true })
    const catalog = await loadMoyuLaunchCatalog(wired.port)
    expect(catalog.presets?.map((preset) => preset.id)).toEqual(['standard', 'chat', 'ptc', 'minimal', 'custom'])
    expect(catalog.permissions?.defaultPreset).toBe('workspace-write')
    expect(catalog.models?.routes).toHaveLength(2)

    wired.launch.failPermissionCatalog = true
    wired.launch.modelCatalogValue = { junk: true }
    const partial = await loadMoyuLaunchCatalog(wired.port)
    expect(partial.presets).toHaveLength(5)
    expect(partial.permissions).toBeNull()
    expect(partial.models).toBeNull()

    const throwing = makeFakeMoyuHost({ launchFaces: true })
    throwing.port.agentPresets = {
      list: () => Promise.reject(new Error('boom')),
      select: async () => ({ ok: true, value: undefined }),
    }
    expect((await loadMoyuLaunchCatalog(throwing.port)).presets).toBeNull()
  })

  it('模型目录随宿主代际：新宿主读 remote.models，旧宿主回退会话域的 modelCatalog', async () => {
    const legacy = makeFakeMoyuHost({ launchFaces: true })
    legacy.port.modelsRemote = undefined
    legacy.port.sessionRemote = {
      modelCatalog: async () => ({ ok: true as const, value: legacy.launch.modelCatalogValue }),
      selectModel: async () => ({ ok: true as const, value: undefined }),
    }
    expect((await loadMoyuLaunchCatalog(legacy.port)).models?.routes.length, '旧宿主回退没接上').toBe(2)

    // 两代都没有时才留 null（模型 chip 隐藏），其余目录照常。
    legacy.port.sessionRemote = { selectModel: async () => ({ ok: true as const, value: undefined }) }
    expect((await loadMoyuLaunchCatalog(legacy.port)).models).toBeNull()
  })

  it('模型分组按宿主展示序置顶账号与官方提供商，deepseek-account 本地化且支持搜索过滤', () => {
    const models = parseModelCatalog({
      groups: [
        { id: 'openrouter', name: 'OpenRouter', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
        { id: 'deepseek-official', name: 'DeepSeek API', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
        { id: 'deepseek-account', name: 'Raw Account', models: [{ id: 'ds-r1', name: 'DeepSeek R1' }] },
      ],
    })
    const groups = modelRouteGroups({ presets: null, permissions: null, models }, t)
    expect(groups.map((group) => [group.id, group.name])).toEqual([
      ['deepseek-account', 'DeepSeek 账号'],
      ['deepseek-official', 'DeepSeek API'],
      ['openrouter', 'OpenRouter'],
    ])
    const r1 = groups[0]?.routes[0]
    expect(r1 && matchModelRoute(r1, 'r1')).toBe(true)
    expect(r1 && matchModelRoute(r1, 'dr1')).toBe(true)
    expect(r1 && matchModelRoute(r1, 'claude')).toBe(false)
    expect(filterModelGroups(groups, 'chat').map((group) => group.id)).toEqual(['deepseek-official'])
  })
})
