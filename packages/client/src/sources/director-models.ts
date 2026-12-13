import { useEffect, useState } from 'react'
import { ROUTES, type DirectorModelCatalog } from '@dsh-novel/shared/wire.js'
import { apiGet, describeError } from '../app/api.js'
import type { Translate } from '../copy/index.js'

/**
 * 章节导演模型目录的取数面（配置页那两格下拉的唯一来源）。
 *
 * 三条口径：
 * ① **只在子页真的可见时取**（`active`）：与引擎清单同一条「网络读面切页才挂载」，不进这一屏
 *    就一笔请求都不发。切回来会重新读一遍——目录是宿主的活配置，缓存太久只会显示过期模型。
 * ② **四种状态分开**：`idle` / `loading` / `ready` / `failed`。读失败不折叠成空目录：空目录
 *    是「服务在但没配模型」，读失败是「这一面没读出来」，两者的操作（重试 / 去配模型）不同。
 * ③ **失败原话在渲染时才翻译**：取数效应不依赖 `t`，locale 切换不会重发请求；错误对象原样留着，
 *    由 `describeError` 在页面上出话。
 */
export type DirectorModelCatalogStatus = 'idle' | 'loading' | 'ready' | 'failed'

export type DirectorModelCatalogState = { reload: () => void } & (
  | { status: 'idle' | 'loading'; catalog: null; failure: null }
  | { status: 'ready'; catalog: DirectorModelCatalog; failure: null }
  | { status: 'failed'; catalog: null; failure: string }
)

type FetchState =
  | { status: 'loading'; catalog: null; error: null }
  | { status: 'ready'; catalog: DirectorModelCatalog; error: null }
  | { status: 'failed'; catalog: null; error: unknown }

const INITIAL: FetchState = { status: 'loading', catalog: null, error: null }

export function useDirectorModelCatalog(active: boolean, t: Translate): DirectorModelCatalogState {
  const [ticket, setTicket] = useState(0)
  const [state, setState] = useState<FetchState>(INITIAL)

  useEffect(() => {
    if (!active) return
    let alive = true
    setState({ status: 'loading', catalog: null, error: null })
    void apiGet<DirectorModelCatalog>(ROUTES.ttsDirectorModels.path).then(
      (catalog) => {
        if (alive) setState({ status: 'ready', catalog, error: null })
      },
      (error: unknown) => {
        if (alive) setState({ status: 'failed', catalog: null, error })
      },
    )
    return () => {
      alive = false
    }
  }, [active, ticket])

  const reload = (): void => setTicket((value) => value + 1)
  if (!active) return { status: 'idle', catalog: null, failure: null, reload }
  if (state.status === 'failed')
    return { status: 'failed', catalog: null, failure: describeError(state.error, t), reload }
  if (state.status === 'ready') return { status: 'ready', catalog: state.catalog, failure: null, reload }
  return { status: 'loading', catalog: null, failure: null, reload }
}

/** 下拉一项：`value` 是落盘值（服务商 id 或模型 id），`label` 只上屏。 */
export interface DirectorModelChoice {
  value: string
  label: string
}

/** 服务商下拉：宿主注册顺序；当前值不在目录里时保留它，否则编辑中的值会被浏览器显示成空白。 */
export function providerChoices(catalog: DirectorModelCatalog | null, current: string): DirectorModelChoice[] {
  const choices: DirectorModelChoice[] = (catalog?.providers ?? []).map((provider) => ({
    value: provider.id,
    label: provider.name ?? provider.id,
  }))
  if (current !== '' && !choices.some((choice) => choice.value === current)) {
    choices.unshift({ value: current, label: current })
  }
  return choices
}

/** 该服务商声明的模型；服务商缺席 / 不在目录里 → 空表（不是「全都行」）。 */
export function modelsOf(catalog: DirectorModelCatalog | null, provider: string): DirectorModelChoice[] {
  const found = catalog?.providers.find((candidate) => candidate.id === provider)
  return (found?.models ?? []).map((model) => ({ value: model.id, label: model.name ?? model.id }))
}

/** 模型下拉：只列当前服务商的模型；当前值不在目录里时同样保留。 */
export function modelChoices(
  catalog: DirectorModelCatalog | null,
  provider: string,
  current: string,
): DirectorModelChoice[] {
  const choices = modelsOf(catalog, provider)
  if (current !== '' && !choices.some((choice) => choice.value === current)) {
    choices.unshift({ value: current, label: current })
  }
  return choices
}

/** 当前服务商是否在宿主目录里（用于「已保存的选择不在目录里」提示；读失败时不判）。 */
export function providerKnown(catalog: DirectorModelCatalog | null, provider: string): boolean {
  return catalog?.providers.some((candidate) => candidate.id === provider) === true
}

/** 当前模型是否在该服务商的目录里（读失败时不判）。 */
export function modelKnown(catalog: DirectorModelCatalog | null, provider: string, model: string): boolean {
  return modelsOf(catalog, provider).some((choice) => choice.value === model)
}
