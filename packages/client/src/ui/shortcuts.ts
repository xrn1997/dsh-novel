import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useRef, type RefObject } from 'react'
import { createStore, useStore } from '../app/store.js'
import { skipKey } from '../app/util.js'
import type { Translate } from '../copy/index.js'
import { keyLayerActive } from './dialog.js'

export const MOYU_MODAL = 'dsh-novel.moyu'
type Action = 'focusSearch' | 'focusFilter' | 'saveSettings' | 'toggleMoyu'
type Hint = { text: string; aria: string | undefined }
type Binding = { code: string; modifiers: string[] }
type Input = { region: string; modal: string | null; target?: Element | null }
type Resolution = { status: 'pass' } | { status: 'handled'; run(): void }
interface Shortcuts {
  register(command: {
    id: string
    label(): string
    aliases: string[]
    defaults: Record<string, Binding>
    regions: string[]
    modals: string[]
    resolve(input: Input): Resolution
  }): () => void
  catalog: {
    getSnapshot(): readonly {
      id: string
      keys: readonly string[]
      aria: string | undefined
      conflicts: readonly string[]
      issue: unknown
    }[]
    subscribe(listener: () => void): () => void
  }
}

// Web 只接受宿主白名单内的组合。Linux Web 没有可用的字母键组合。
function defaults(code: string, modifier: string): Record<string, Binding> {
  const desktop = { code, modifiers: [modifier] }
  const web = { code, modifiers: ['primary', 'shift'] }
  return {
    'desktop:windows': desktop,
    'desktop:macos': desktop,
    'desktop:linux': desktop,
    'web:windows': web,
    'web:macos': web,
  }
}

const commands = {
  focusSearch: { aliases: ['novel search'], defaults: {} },
  focusFilter: { aliases: ['novel settings filter'], defaults: {} },
  saveSettings: { aliases: ['save novel settings'], defaults: defaults('KeyS', 'primary') },
  toggleMoyu: { aliases: ['novel reading mode'], defaults: defaults('KeyM', 'alt') },
}
const actions = Object.keys(commands) as Action[]
const id = (action: Action): string => 'dsh-novel.' + action
const targets = new Map<Action, { root: RefObject<HTMLElement | null>; run: () => void }>()
// null 专指宿主未接管。空表是已接管但没有有效绑定，不能复活旧键。
const bindings = createStore<{ hints: Partial<Record<Action, Hint>> | null }>({ hints: null })
const modifierLabels = new Set(['Ctrl', 'Control', 'Alt', 'Shift', 'Meta', '⌃', '⌥', '⇧', '⌘'])

/** 宿主给的键帽在 Windows 上已把 `+` 拆成独立项；双键组合的第二个键前补一个空格。 */
function hintText(keys: readonly string[]): string {
  const tail = keys.at(-1)
  const before = keys.at(-2)
  if (keys.length > 1 && tail !== undefined && before !== undefined && before !== '+' && !modifierLabels.has(before))
    return keys.slice(0, -1).join('') + ' ' + tail
  return keys.join('')
}

function resolve(action: Action, input: Input): Resolution {
  const target = targets.get(action)
  const root = target?.root.current
  if (
    !target ||
    !root?.isConnected ||
    (input.modal !== null && !(action === 'toggleMoyu' && input.modal === MOYU_MODAL)) ||
    input.region === 'terminal' ||
    keyLayerActive(action === 'toggleMoyu')
  )
    return { status: 'pass' }
  const doc = root.ownerDocument
  const panel = root.closest('[data-novel-root]') ?? root
  const focus = input.target ?? doc.activeElement
  if (focus && focus !== doc.body && focus !== doc.documentElement && !panel.contains(focus)) return { status: 'pass' }
  return { status: 'handled', run: target.run }
}

function connect(service: Shortcuts, t: Translate): () => void {
  const off: (() => void)[] = []
  const dispose = (): void => {
    for (const remove of off.splice(0).reverse()) remove()
    bindings.set({ hints: null })
  }
  const sync = (): void => {
    const rows = service.catalog.getSnapshot()
    const hints: Partial<Record<Action, Hint>> = {}
    for (const action of actions) {
      const row = rows.find((item) => item.id === id(action))
      if (row?.keys.length && row.issue === null && !row.conflicts.length)
        hints[action] = { text: hintText(row.keys), aria: row.aria }
    }
    bindings.set({ hints })
  }
  try {
    for (const action of actions) {
      const command = {
        id: id(action),
        label: () => t(`shortcut.${action}`),
        ...commands[action],
        regions: ['page', 'editable'],
        modals: action === 'toggleMoyu' ? [MOYU_MODAL] : [],
        resolve: (input: Input) => resolve(action, input),
      }
      try {
        off.push(service.register(command))
      } catch (error) {
        // 宿主会跨平台检查默认键冲突。保留命令，让用户自行改键。
        if (!Object.keys(command.defaults).length) throw error
        off.push(service.register({ ...command, defaults: {} }))
      }
    }
    off.push(service.catalog.subscribe(sync))
    sync()
    return dispose
  } catch (error) {
    dispose()
    console.warn('[dsh-novel] shortcut registration failed', error)
    return () => {}
  }
}

export function installShortcuts(ctx: Context, t: Translate): void {
  const attach = (child: Context, wait: boolean): void => {
    try {
      const service = child.get('shortcuts') as Partial<Shortcuts> | undefined
      if (typeof service?.register === 'function' && service.catalog) {
        child.effect(() => connect(service as Shortcuts, t), 'dsh-novel: shortcuts')
      } else if (wait) {
        child.inject(['shortcuts'], (next) => attach(next, false))
      }
    } catch (error) {
      console.warn('[dsh-novel] shortcut service unavailable', error)
    }
  }
  attach(ctx, true)
}

export function useShortcutHint(action: Action): Hint | undefined {
  const { hints } = useStore(bindings)
  if (hints !== null) return hints[action]
  if (action === 'focusSearch') return undefined
  if (action === 'toggleMoyu') return { text: 'Alt+M', aria: 'Alt+M' }
  const key = action === 'focusFilter' ? 'K' : 'S'
  return { text: 'Ctrl / ⌘ + ' + key, aria: 'Control+' + key + ' Meta+' + key }
}

function matches(event: KeyboardEvent, action: Action): boolean {
  if (
    action === 'focusSearch' ||
    event.shiftKey ||
    event.repeat ||
    skipKey(event) ||
    event.getModifierState('AltGraph')
  )
    return false
  const mode = action === 'toggleMoyu'
  if (mode ? !event.altKey || event.ctrlKey || event.metaKey : event.altKey || event.metaKey === event.ctrlKey)
    return false
  const key = mode ? 'M' : action === 'focusFilter' ? 'K' : 'S'
  return event.code && event.code !== 'Unidentified' ? event.code === 'Key' + key : event.key.toUpperCase() === key
}

export function useShortcut(action: Action, root: RefObject<HTMLElement | null>, run: () => void): void {
  const legacy = useStore(bindings).hints === null
  const handler = useRef(run)
  useEffect(() => {
    handler.current = run
  }, [run])
  useEffect(() => {
    const target = { root, run: () => handler.current() }
    targets.set(action, target)
    const onKey = (event: KeyboardEvent): void => {
      if (bindings.get().hints !== null || !matches(event, action)) return
      const focus = event.target instanceof Element ? event.target : document.activeElement
      if (action === 'focusFilter' && !root.current?.contains(focus)) return
      const result = resolve(action, { target: focus, region: 'page', modal: null })
      if (result.status === 'handled') {
        event.preventDefault()
        event.stopPropagation()
        result.run()
      }
    }
    if (legacy && action !== 'focusSearch') document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (targets.get(action) === target) targets.delete(action)
    }
  }, [action, root, legacy])
}

export function useSearchShortcut() {
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const hint = useShortcutHint('focusSearch')
  useShortcut('focusSearch', root, () => {
    input.current?.focus()
    input.current?.select()
  })
  return { root, input, hint }
}
