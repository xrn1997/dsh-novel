import { describe, expect, it } from 'vitest'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { clipboardEditBetween, clipboardSpanToDetect } from '../../../packages/client/src/moyu/input.js'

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
