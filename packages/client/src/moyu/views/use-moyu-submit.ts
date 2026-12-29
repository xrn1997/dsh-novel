import type { RefObject } from 'react'
import type { Translate } from '../../copy/index.js'
import type { MoyuLaunchState } from './use-moyu-launch.js'
import type { MoyuHostPort } from '../host.js'
import { submitMoyuDraft } from '../draft.js'
import type { MoyuMenuKey } from '../stage-chrome.js'

/** 提交点：宿主会话草稿递交成功后只把同一枚会话带到前台；失败按「保留/冲突/异常」落同一 Toast。 */
export function useMoyuSubmit(input: {
  hostPort: MoyuHostPort | null
  composerReady: boolean
  launchingRef: RefObject<boolean>
  hasDraftContent: boolean
  boundWorkspace: { workspaceId: string } | null
  launchChoicesOf: MoyuLaunchState['launchChoicesOf']
  setMenu: (menu: MoyuMenuKey) => void
  setToast: (message: string) => void
  setPresetChoice: (value: null) => void
  setPermissionChoice: (value: null) => void
  setModelChoice: (value: null) => void
  setLaunching: (value: boolean) => void
  t: Translate
}): { submitComposer: () => void } {
  const submitComposer = (): void => {
    const {
      hostPort,
      composerReady,
      launchingRef,
      hasDraftContent,
      boundWorkspace,
      launchChoicesOf,
      setMenu,
      setToast,
      setPresetChoice,
      setPermissionChoice,
      setModelChoice,
      setLaunching,
      t,
    } = input
    if (hostPort === null || !composerReady || launchingRef.current) return
    if (!hasDraftContent) return
    if (boundWorkspace === null) {
      setMenu('workspace')
      setToast(t('reader.moyu.workspace.needChoose'))
      return
    }
    const choices = launchChoicesOf()
    if (choices !== undefined && 'error' in choices) {
      setToast(choices.error)
      return
    }
    launchingRef.current = true
    setLaunching(true)
    void submitMoyuDraft(hostPort, choices, t)
      .then((outcome) => {
        if (outcome.kind === 'submitted' || outcome.kind === 'accepted') {
          setPresetChoice(null)
          setPermissionChoice(null)
          setModelChoice(null)
          if (outcome.kind === 'accepted' && outcome.message !== null) setToast(outcome.message)
        } else if (outcome.kind === 'retained' && outcome.message !== null) {
          setToast(outcome.message)
        }
      })
      .catch((cause: unknown) => {
        setToast(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        launchingRef.current = false
        setLaunching(false)
      })
  }
  return { submitComposer }
}
