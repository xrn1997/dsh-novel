// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import type {
  ConfigDraftReady,
  ConfigDraftStore,
  FieldState,
} from '../../../packages/client/src/sources/config-draft.js'
import { FIELD_NAMES, type FieldName } from '../../../packages/client/src/sources/config-fields.js'
import { NovelConfigPageView } from '../../../packages/client/src/sources/config-page-view.js'
import {
  modelChoices,
  modelKnown,
  modelsOf,
  providerChoices,
  providerKnown,
} from '../../../packages/client/src/sources/director-models.js'
import type { DirectorModelCatalog } from '@dsh-novel/shared/wire.js'
import { ROUTES } from '@dsh-novel/shared/wire.js'

/**
 * 章节导演模型目录（`director-models.ts`）四种界面态守卫：
 * - `idle`：不在章节导演子页时不发任何模型目录请求；
 * - `loading`：读取中显示加载文案且禁用服务商 / 模型下拉；
 * - `failed`：读取失败不折叠成空目录，保留错误原因与「重试」按钮；
 * - `ready`：按宿主在场 / 空目录 / 部分失败 / 过期已存值 / 切换服务商级联清空分别落态。
 */

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeFields(overrides: Partial<Record<FieldName, Partial<FieldState>>> = {}): Record<FieldName, FieldState> {
  const entries = FIELD_NAMES.map((name) => {
    const base: FieldState = { text: '', overridden: false, invalid: false, dirty: false }
    return [name, { ...base, ...(overrides[name] ?? {}) }]
  })
  return Object.fromEntries(entries) as Record<FieldName, FieldState>
}

function makeDraft(fields: Record<FieldName, FieldState>, edit: ConfigDraftStore['edit'] = vi.fn()): ConfigDraftStore {
  const state: ConfigDraftReady = {
    status: 'ready',
    revision: 0,
    writable: true,
    fields,
    dirty: false,
    invalid: false,
    saving: false,
    failure: null,
    blocked: null,
    needsOverwrite: false,
  }
  return {
    getSnapshot: () => state,
    subscribe: () => () => {},
    edit,
    reset: () => {},
    discard: () => {},
    save: () => {},
    overwrite: () => {},
  }
}

function renderDirectorPage(
  opts: {
    initialSection?: 'config.group.search' | 'config.group.ttsDirector'
    provider?: string
    model?: string
    onEdit?: ConfigDraftStore['edit']
  } = {},
) {
  const onEdit = opts.onEdit ?? vi.fn()
  const utils = render(
    <NovelConfigPageView
      t={zhTranslate}
      draft={makeDraft(
        makeFields({
          ttsDirectorProvider: { text: opts.provider ?? '' },
          ttsDirectorModel: { text: opts.model ?? '' },
        }),
        onEdit,
      )}
      initialSection={opts.initialSection ?? 'config.group.ttsDirector'}
      withStyles={false}
    />,
  )
  return { ...utils, onEdit }
}

const SAMPLE_CATALOG: DirectorModelCatalog = {
  available: true,
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'empty-p',
      name: '空服务商',
      models: [],
    },
  ],
  failedProviders: 0,
}

function jsonOk(value: DirectorModelCatalog): Response {
  return new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('director-models 纯助手', () => {
  it('providerChoices / modelsOf / modelChoices / known 保留不在目录里的已存值', () => {
    expect(providerChoices(SAMPLE_CATALOG, 'removed-p')).toEqual([
      { value: 'removed-p', label: 'removed-p' },
      { value: 'deepseek', label: 'DeepSeek' },
      { value: 'empty-p', label: '空服务商' },
    ])
    expect(modelsOf(SAMPLE_CATALOG, 'deepseek')).toEqual([
      { value: 'deepseek-chat', label: 'DeepSeek Chat' },
      { value: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    ])
    expect(modelChoices(SAMPLE_CATALOG, 'deepseek', 'old-model')).toEqual([
      { value: 'old-model', label: 'old-model' },
      { value: 'deepseek-chat', label: 'DeepSeek Chat' },
      { value: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    ])
    expect(providerKnown(SAMPLE_CATALOG, 'deepseek')).toBe(true)
    expect(providerKnown(SAMPLE_CATALOG, 'removed-p')).toBe(false)
    expect(modelKnown(SAMPLE_CATALOG, 'deepseek', 'deepseek-chat')).toBe(true)
    expect(modelKnown(SAMPLE_CATALOG, 'deepseek', 'old-model')).toBe(false)
  })
})

describe('章节导演模型目录四种界面态', () => {
  it('① idle：未进入章节导演子页时不发目录请求', async () => {
    const fetchMock = vi.fn(async () => jsonOk(SAMPLE_CATALOG))
    vi.stubGlobal('fetch', fetchMock)

    renderDirectorPage({ initialSection: 'config.group.search' })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('② loading：读取期间显示加载提示且禁用服务商与模型下拉', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    )

    renderDirectorPage()
    expect(screen.getByText('正在读取宿主模型清单…')).toBeTruthy()
    expect(screen.getByLabelText<HTMLSelectElement>('模型服务商').disabled).toBe(true)
    expect(screen.getByLabelText<HTMLSelectElement>('模型').disabled).toBe(true)
  })

  it('③ failed：读取失败不折叠成空目录，支持点「重试」切回 ready', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('llm service timeout'))
      .mockResolvedValueOnce(jsonOk(SAMPLE_CATALOG))
    vi.stubGlobal('fetch', fetchMock)

    renderDirectorPage()
    expect(await screen.findByText(/llm service timeout/)).toBeTruthy()
    expect(screen.queryByText('宿主的 llm 服务没有登记任何模型。')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(ROUTES.ttsDirectorModels.path)

    const provider = screen.getByLabelText<HTMLSelectElement>('模型服务商')
    await waitFor(() => expect(within(provider).getByRole('option', { name: 'DeepSeek' })).toBeTruthy())
    expect(provider.disabled).toBe(false)
  })

  it('④ ready（available=false）：宿主没有可用 llm 服务时禁用服务商下拉并提示不可用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonOk({ available: false, providers: [], failedProviders: 0 })),
    )

    renderDirectorPage()
    expect(await screen.findByText('宿主没有可用的 llm 服务，无法启用章节导演。')).toBeTruthy()
    expect(screen.getByLabelText<HTMLSelectElement>('模型服务商').disabled).toBe(true)
  })

  it('④ ready（empty）：服务在但未登记任何模型时给出空目录提示', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonOk({ available: true, providers: [], failedProviders: 0 })),
    )

    renderDirectorPage()
    expect(await screen.findByText('宿主的 llm 服务没有登记任何模型。')).toBeTruthy()
  })

  it('④ ready（partial / stale / providerEmpty / 换服务商清空旧模型）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonOk({ ...SAMPLE_CATALOG, failedProviders: 2 })),
    )

    const { rerender, onEdit } = renderDirectorPage({ provider: 'removed-p', model: 'removed-m' })
    expect(await screen.findByText('另有 2 个服务商的模型清单读取失败，未列入下拉。')).toBeTruthy()

    const provider = screen.getByLabelText<HTMLSelectElement>('模型服务商')
    expect(provider.value).toBe('removed-p')
    expect(screen.getByText('该服务商没有登记模型。')).toBeTruthy()

    rerender(
      <NovelConfigPageView
        t={zhTranslate}
        draft={makeDraft(
          makeFields({
            ttsDirectorProvider: { text: 'deepseek' },
            ttsDirectorModel: { text: 'removed-m' },
          }),
          onEdit,
        )}
        initialSection="config.group.ttsDirector"
        withStyles={false}
      />,
    )
    expect(screen.getByText('当前模型不在该服务商的清单里了（仍保留已保存的选择）。')).toBeTruthy()

    fireEvent.change(provider, { target: { value: 'empty-p' } })
    expect(onEdit).toHaveBeenCalledWith('ttsDirectorProvider', 'empty-p', 0)
    expect(onEdit).toHaveBeenCalledWith('ttsDirectorModel', '', 0)
  })
})
