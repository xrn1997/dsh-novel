import { describe, expect, it } from 'vitest'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PopupSearchMode, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import {
  clipboardEditBetween,
  clipboardSpanToDetect,
  filterMoyuPopupOptions,
} from '../../../src/client/moyu/input.js'

type Occurrence = InputState['occurrences'][number]

function fileRef(offset: number, clipboardText = '@file'): Occurrence {
  return {
    occurrenceId: 1,
    source: 'file',
    ref: '/workspace/file.ts',
    offset,
    length: clipboardText.length,
    label: 'file.ts',
    appearance: 'file',
    clipboardText,
  }
}

describe('clipboardEditBetween', () => {
  it('finds a middle insertion without replacing the suffix', () => {
    expect(clipboardEditBetween('hello world', 'hello brave world')).toEqual({ start: 6, end: 6, text: 'brave ' })
  })

  it('finds a deletion', () => {
    expect(clipboardEditBetween('hello brave world', 'hello world')).toEqual({ start: 6, end: 12, text: '' })
  })

  it('finds a replacement', () => {
    expect(clipboardEditBetween('hello world', 'hello there')).toEqual({ start: 6, end: 11, text: 'there' })
  })
})

describe('clipboardSpanToDetect', () => {
  it('inserting before a reference keeps detect coordinates aligned', () => {
    expect(clipboardSpanToDetect({ start: 0, end: 0 }, 'x@file', [fileRef(1)])).toEqual({ start: 0, end: 0 })
    expect(clipboardSpanToDetect({ start: 1, end: 1 }, 'x@file', [fileRef(1)])).toEqual({ start: 1, end: 1 })
  })

  it('maps a whole reference to one detect unit so it can be deleted atomically', () => {
    expect(clipboardSpanToDetect({ start: 1, end: 6 }, 'x@file', [fileRef(1)])).toEqual({ start: 1, end: 2 })
  })

  it('rejects an edit that cuts into only part of a reference', () => {
    expect(clipboardSpanToDetect({ start: 2, end: 4 }, 'x@file', [fileRef(1)])).toBeNull()
  })

  it('maps a leading command chip and a later reference independently', () => {
    const draft = '/goal @file'
    const reference = fileRef(6)
    expect(clipboardSpanToDetect({ start: 0, end: 5 }, draft, [reference], '/goal ')).toEqual({ start: 0, end: 1 })
    expect(clipboardSpanToDetect({ start: 6, end: 11 }, draft, [reference], '/goal ')).toEqual({ start: 2, end: 3 })
    expect(clipboardSpanToDetect({ start: 11, end: 11 }, draft, [reference], '/goal ')).toEqual({ start: 3, end: 3 })
  })
})

describe('filterMoyuPopupOptions', () => {
  const options: readonly SelectOption[] = [
    { id: 'b1', label: 'Beta', group: { name: 'b', label: 'B group' } },
    { id: 'a1', label: 'Alpha', group: { name: 'a', label: 'A group' } },
    { id: 'b2', label: 'Bravo', group: { name: 'b', label: 'B group' } },
    { id: 'a2', label: 'Alpine', group: { name: 'a', label: 'A group' } },
  ]

  it('keeps every option and group first-occurrence order for an empty search', () => {
    expect(filterMoyuPopupOptions(options, '').map((option) => option.id)).toEqual(['b1', 'b2', 'a1', 'a2'])
  })

  it('filters by case-insensitive label or detail substring', () => {
    expect(filterMoyuPopupOptions(options, 'PH').map((option) => option.id)).toEqual(['a1'])
    expect(filterMoyuPopupOptions([{ id: 'x', label: 'File', detail: 'TypeScript source' }], 'script').map((option) => option.id)).toEqual(['x'])
  })

  it('supports fuzzy-label matching without changing group order', () => {
    expect(filterMoyuPopupOptions(options, 'aa', 'fuzzy-label' satisfies PopupSearchMode).map((option) => option.id)).toEqual(['a1'])
    expect(filterMoyuPopupOptions(options, 'ba', 'fuzzy-label').map((option) => option.id)).toEqual(['b1', 'b2'])
  })
})
