import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PopupSearchMode, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'

type Occurrence = InputState['occurrences'][number]

export interface ClipboardEdit {
  start: number
  end: number
  text: string
}

export function clipboardEditBetween(previous: string, next: string): ClipboardEdit {
  let start = 0
  while (start < previous.length && start < next.length && previous[start] === next[start]) start += 1
  let previousEnd = previous.length
  let nextEnd = next.length
  while (previousEnd > start && nextEnd > start && previous[previousEnd - 1] === next[nextEnd - 1]) {
    previousEnd -= 1
    nextEnd -= 1
  }
  return { start, end: previousEnd, text: next.slice(start, nextEnd) }
}

interface ChipSpan {
  start: number
  end: number
}

function insideChip(position: number, chips: readonly ChipSpan[]): boolean {
  return chips.some((chip) => position > chip.start && position < chip.end)
}

export function clipboardSpanToDetect(
  span: { start: number; end: number },
  draft: string,
  occurrences: readonly Occurrence[],
  commandToken?: string,
): { start: number; end: number } | null {
  if (span.start < 0 || span.end < span.start || span.end > draft.length) return null
  const chips: ChipSpan[] = []
  const command = commandToken?.trimEnd()
  if (command !== undefined && command !== '' && draft.startsWith(command)) chips.push({ start: 0, end: command.length })
  for (const occurrence of occurrences) {
    const start = occurrence.offset
    const end = start + occurrence.length
    if (occurrence.length <= 0 || start < 0 || end > draft.length) continue
    if (draft.slice(start, end) !== occurrence.clipboardText) continue
    chips.push({ start, end })
  }
  chips.sort((left, right) => left.start - right.start)
  if (insideChip(span.start, chips) || insideChip(span.end, chips)) return null
  const toDetect = (position: number): number => position - chips.reduce(
    (delta, chip) => delta + (chip.end <= position ? chip.end - chip.start - 1 : 0),
    0,
  )
  return { start: toDetect(span.start), end: toDetect(span.end) }
}

function fuzzyLabel(label: string, query: string): boolean {
  if (query === '') return true
  let index = 0
  for (const char of label.toLowerCase()) {
    if (char !== query[index]) continue
    index += 1
    if (index === query.length) return true
  }
  return false
}

export function filterMoyuPopupOptions(
  options: readonly SelectOption[],
  search: string,
  mode: PopupSearchMode = 'substring',
): readonly SelectOption[] {
  const query = search.trim().toLowerCase()
  const matches = (option: SelectOption): boolean => {
    if (query === '') return true
    if (mode === 'fuzzy-label') return fuzzyLabel(option.label, query)
    return option.label.toLowerCase().includes(query) || (option.detail?.toLowerCase().includes(query) ?? false)
  }
  if (!options.some((option) => option.group !== undefined)) return options.filter(matches)
  const groups = new Map<string, SelectOption[]>()
  for (const option of options) {
    const key = option.group?.name ?? ''
    const rows = groups.get(key) ?? []
    rows.push(option)
    groups.set(key, rows)
  }
  return [...groups.values()].flatMap((rows) => rows.filter(matches))
}
