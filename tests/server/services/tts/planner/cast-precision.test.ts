import { describe, expect, it } from 'vitest'
import { planChapter } from '@dsh-novel/server/services/tts/planner/chapter-planner.js'
import { isAdmittedEntity } from '@dsh-novel/server/services/tts/graph/entity-admission.js'
import { isChapterScopedEntityId } from '@dsh-novel/server/services/tts/graph/cooccurrence.js'
import {
  NARRATOR_ENTITY_ID,
  PROTAGONIST_I_ENTITY_ID,
  type ChapterCarryState,
} from '@dsh-novel/server/services/tts/planner/types.js'
import { CAST_GOLD_BASELINE } from '../../../../fixtures/tts/cast-gold/baseline.js'
import { GOLD_CHAPTERS, GOLD_PERSONS, GOLD_PROFILE } from '../../../../fixtures/tts/cast-gold/index.js'

/**
 * 演员表抽取与归因金标（`ADR-0132` 规则链的度量面 + `ADR-0134` 名册准入的验收面）。
 *
 * 只测量、不改行为：跑真门面 `planChapter`，拿它产出的实体名册与对白归因对金标。
 * 读数分三层：
 * - **原始名册**：抽取 + 解析后的名册——幽灵是「名字不是人」，碎片是「同一人裂成多行」；
 * - **投影后主表**：再套 `isAdmittedEntity` 准入——这才是用户在主表看到的；
 * - **归因面**：对白说话人准确率与「幽灵抢台词」次数。
 */

interface CastGoldReport {
  chapters: number
  rawGlobalRows: number
  rawRoleRows: number
  rawPhantomGlobals: readonly string[]
  rawPhantomRoles: readonly string[]
  rawMissedPersons: readonly string[]
  rawFragmentation: ReadonlyArray<{ person: string; rows: number }>
  rawPhantomRate: number
  rawRecall: number
  rawExcessRows: number
  admittedRows: number
  admittedPhantomGlobals: readonly string[]
  admittedMissedPersons: readonly string[]
  admittedFragmentation: ReadonlyArray<{ person: string; rows: number }>
  admittedPhantomRate: number
  admittedRecall: number
  admittedExcessRows: number
  dialogueTotal: number
  dialogueMatched: number
  attributionAccuracy: number
  attributionMismatches: readonly string[]
  phantomDialogueCount: number
  phantomDialogueSpeakers: readonly string[]
}

const GLOBAL_PREFIX = 'global:'
const ROLE_PREFIX_RE = /^ch(\d+):(.*)$/u

function surfaceOfGlobal(entityId: string, displayName: string): string {
  return entityId.startsWith(GLOBAL_PREFIX) ? entityId.slice(GLOBAL_PREFIX.length) : displayName
}

interface AccumulatedEntity {
  displayName: string
  mentionCount: number
  dialogueCount: number
}

function buildReport(): CastGoldReport {
  const globals = new Map<string, AccumulatedEntity>()
  const roles = new Set<string>()
  let carry: ChapterCarryState | undefined

  const surfaceToPerson = new Map<string, string>()
  for (const person of GOLD_PERSONS) {
    for (const surface of person.surfaces) surfaceToPerson.set(surface, person.id)
  }
  const rolesByChapter = new Map<number, ReadonlySet<string>>()
  for (const chapter of GOLD_CHAPTERS) rolesByChapter.set(chapter.chapterIndex, new Set(chapter.roles))

  let dialogueTotal = 0
  let dialogueMatched = 0
  const attributionMismatches: string[] = []
  let phantomDialogueCount = 0
  const phantomDialogueSpeakers: string[] = []

  for (const chapter of GOLD_CHAPTERS) {
    const draft = planChapter({
      bookIdentityKey: 'cast-gold',
      chapterIndex: chapter.chapterIndex,
      paragraphs: chapter.paragraphs,
      profile: GOLD_PROFILE,
      ...(carry === undefined ? {} : { carry }),
    })
    carry = draft.nextCarry
    for (const entity of draft.entities) {
      if (entity.entityId === NARRATOR_ENTITY_ID || entity.entityId === PROTAGONIST_I_ENTITY_ID) continue
      if (isChapterScopedEntityId(entity.entityId)) {
        roles.add(entity.entityId)
        continue
      }
      const previous = globals.get(entity.entityId)
      globals.set(entity.entityId, {
        displayName: entity.displayName,
        mentionCount: (previous?.mentionCount ?? 0) + entity.mentionCount,
        dialogueCount: (previous?.dialogueCount ?? 0) + entity.dialogueCount,
      })
    }

    const chapterDialogues = draft.fragments.filter((fragment) => fragment.kind !== 'narration')
    const chapterRoles = rolesByChapter.get(chapter.chapterIndex)
    for (const frag of chapterDialogues) {
      if (frag.speakerEntityId === NARRATOR_ENTITY_ID || frag.speakerEntityId === PROTAGONIST_I_ENTITY_ID) continue
      const isKnownRole =
        isChapterScopedEntityId(frag.speakerEntityId) &&
        chapterRoles !== undefined &&
        chapterRoles.has(frag.speakerDisplayName)
      const isKnownPerson =
        surfaceToPerson.has(surfaceOfGlobal(frag.speakerEntityId, frag.speakerDisplayName)) ||
        surfaceToPerson.has(frag.speakerDisplayName)
      if (!isKnownRole && !isKnownPerson) {
        phantomDialogueCount += 1
        phantomDialogueSpeakers.push(`${chapter.id}:${frag.speakerDisplayName}`)
      }
    }

    for (const expected of chapter.expectedDialogues) {
      dialogueTotal += 1
      const found = chapterDialogues.find((frag) => frag.text.includes(expected.quoteIncludes))
      if (found === undefined) {
        attributionMismatches.push(`${chapter.id}「${expected.quoteIncludes}」→ 未切出片段`)
        continue
      }
      const actualSpeaker =
        found.speakerEntityId === NARRATOR_ENTITY_ID
          ? NARRATOR_ENTITY_ID
          : (surfaceToPerson.get(surfaceOfGlobal(found.speakerEntityId, found.speakerDisplayName)) ??
            surfaceToPerson.get(found.speakerDisplayName) ??
            found.speakerDisplayName)
      if (actualSpeaker === expected.speaker) {
        dialogueMatched += 1
      } else {
        attributionMismatches.push(
          `${chapter.id}「${expected.quoteIncludes}」期望 ${expected.speaker}，实际 ${actualSpeaker}`,
        )
      }
    }
  }

  const splitRows = (
    rows: ReadonlyMap<string, AccumulatedEntity>,
  ): {
    phantom: string[]
    byPerson: Map<string, number>
  } => {
    const phantom: string[] = []
    const byPerson = new Map<string, number>()
    for (const [entityId, row] of rows) {
      const surface = surfaceOfGlobal(entityId, row.displayName)
      const person = surfaceToPerson.get(surface) ?? surfaceToPerson.get(row.displayName)
      if (person === undefined) phantom.push(surface)
      else byPerson.set(person, (byPerson.get(person) ?? 0) + 1)
    }
    return { phantom, byPerson }
  }
  const fragmentationOf = (byPerson: ReadonlyMap<string, number>): ReadonlyArray<{ person: string; rows: number }> =>
    [...byPerson.entries()]
      .map(([person, rows]) => ({ person, rows }))
      .sort((a, b) => b.rows - a.rows || a.person.localeCompare(b.person))
  const excessOf = (fragmentation: ReadonlyArray<{ rows: number }>): number =>
    fragmentation.reduce((sum, row) => sum + Math.max(0, row.rows - 1), 0)

  const raw = splitRows(globals)
  const rawFragmentation = fragmentationOf(raw.byPerson)
  const rawMissedPersons = GOLD_PERSONS.filter((person) => !raw.byPerson.has(person.id)).map((person) => person.id)

  const admittedGlobals = new Map(
    [...globals].filter(([entityId, row]) =>
      isAdmittedEntity(
        {
          entityId,
          mentionCount: row.mentionCount,
          dialogueCount: row.dialogueCount,
          hasVoiceLock: false,
        },
        [],
      ),
    ),
  )
  const admitted = splitRows(admittedGlobals)
  const admittedFragmentation = fragmentationOf(admitted.byPerson)
  const admittedMissedPersons = GOLD_PERSONS.filter((person) => !admitted.byPerson.has(person.id)).map(
    (person) => person.id,
  )

  const rawPhantomRoles: string[] = []
  for (const roleId of roles) {
    const match = ROLE_PREFIX_RE.exec(roleId)
    const index = match === null ? null : Number(match[1])
    const surface = match === null ? roleId : (match[2] ?? roleId)
    const allowed = index === null ? undefined : rolesByChapter.get(index)
    if (allowed === undefined || !allowed.has(surface)) rawPhantomRoles.push(roleId)
  }

  return {
    chapters: GOLD_CHAPTERS.length,
    rawGlobalRows: globals.size,
    rawRoleRows: roles.size,
    rawPhantomGlobals: [...raw.phantom].sort((a, b) => a.localeCompare(b)),
    rawPhantomRoles: [...rawPhantomRoles].sort((a, b) => a.localeCompare(b)),
    rawMissedPersons,
    rawFragmentation,
    rawPhantomRate: globals.size === 0 ? 0 : raw.phantom.length / globals.size,
    rawRecall: GOLD_PERSONS.length === 0 ? 1 : (GOLD_PERSONS.length - rawMissedPersons.length) / GOLD_PERSONS.length,
    rawExcessRows: excessOf(rawFragmentation),
    admittedRows: admittedGlobals.size,
    admittedPhantomGlobals: [...admitted.phantom].sort((a, b) => a.localeCompare(b)),
    admittedMissedPersons,
    admittedFragmentation,
    admittedPhantomRate: admittedGlobals.size === 0 ? 0 : admitted.phantom.length / admittedGlobals.size,
    admittedRecall:
      GOLD_PERSONS.length === 0 ? 1 : (GOLD_PERSONS.length - admittedMissedPersons.length) / GOLD_PERSONS.length,
    admittedExcessRows: excessOf(admittedFragmentation),
    dialogueTotal,
    dialogueMatched,
    attributionAccuracy: dialogueTotal === 0 ? 1 : dialogueMatched / dialogueTotal,
    attributionMismatches,
    phantomDialogueCount,
    phantomDialogueSpeakers,
  }
}

describe('演员表抽取金标：幽灵 / 漏抽 / 碎片 / 准入 / 归因', () => {
  const report = buildReport()

  it('夹具真的跑过全部章（防止样例被误清空导致全绿）', () => {
    expect(report.chapters).toBe(GOLD_CHAPTERS.length)
    expect(report.rawGlobalRows).toBeGreaterThan(0)
    expect(report.rawRoleRows).toBeGreaterThan(0)
    expect(report.dialogueTotal).toBeGreaterThan(0)
  })

  it('读数报告', () => {
    console.log(
      `[cast-gold] 原始 全局 ${report.rawGlobalRows} 行 · 章内 ${report.rawRoleRows} 行` +
        ` · 幽灵率 ${(report.rawPhantomRate * 100).toFixed(1)}%` +
        ` · 召回 ${(report.rawRecall * 100).toFixed(1)}%` +
        ` · 漏抽 ${report.rawMissedPersons.length}` +
        ` · 碎片多余 ${report.rawExcessRows} 行` +
        ` · 角色幽灵 ${report.rawPhantomRoles.length}`,
    )
    console.log(
      `[cast-gold] 投影后 全局 ${report.admittedRows} 行` +
        ` · 幽灵率 ${(report.admittedPhantomRate * 100).toFixed(1)}%` +
        ` · 召回 ${(report.admittedRecall * 100).toFixed(1)}%` +
        ` · 漏抽 ${report.admittedMissedPersons.length}` +
        ` · 碎片多余 ${report.admittedExcessRows} 行`,
    )
    console.log(
      `[cast-gold] 归因 对白 ${report.dialogueMatched}/${report.dialogueTotal}` +
        ` · 准确率 ${(report.attributionAccuracy * 100).toFixed(1)}%` +
        ` · 幽灵抢台词 ${report.phantomDialogueCount}`,
    )
    console.log(`[cast-gold] 原始幽灵: ${report.rawPhantomGlobals.join(' / ') || '无'}`)
    console.log(`[cast-gold] 准入后仍残留: ${report.admittedPhantomGlobals.join(' / ') || '无'}`)
    console.log(`[cast-gold] 原始漏抽: ${report.rawMissedPersons.join(' / ') || '无'}`)
    console.log(`[cast-gold] 准入后漏抽: ${report.admittedMissedPersons.join(' / ') || '无'}`)
    console.log(`[cast-gold] 归因错位: ${report.attributionMismatches.join(' | ') || '无'}`)
    console.log(
      `[cast-gold] 碎片: ${report.rawFragmentation.map((row) => `${row.person}×${row.rows}`).join(' / ') || '无'}`,
    )
    expect(report.rawGlobalRows).toBeGreaterThan(0)
  })

  it('不劣于基线（原始 / 投影后 / 归因三层）', () => {
    expect(report.rawPhantomRate).toBeLessThanOrEqual(CAST_GOLD_BASELINE.phantomRate)
    expect(report.rawRecall).toBeGreaterThanOrEqual(CAST_GOLD_BASELINE.recall)
    expect(report.rawExcessRows).toBeLessThanOrEqual(CAST_GOLD_BASELINE.excessRows)
    expect(report.rawMissedPersons.length).toBeLessThanOrEqual(CAST_GOLD_BASELINE.missed)
    expect(report.rawPhantomRoles.length).toBeLessThanOrEqual(CAST_GOLD_BASELINE.phantomRoles)

    expect(report.admittedPhantomRate).toBeLessThanOrEqual(CAST_GOLD_BASELINE.admittedPhantomRate)
    expect(report.admittedRecall).toBeGreaterThanOrEqual(CAST_GOLD_BASELINE.admittedRecall)
    expect(report.admittedExcessRows).toBeLessThanOrEqual(CAST_GOLD_BASELINE.admittedExcessRows)
    expect(report.admittedMissedPersons.length).toBeLessThanOrEqual(CAST_GOLD_BASELINE.admittedMissed)

    expect(report.attributionAccuracy).toBeGreaterThanOrEqual(CAST_GOLD_BASELINE.attributionAccuracy)
    expect(report.phantomDialogueCount).toBeLessThanOrEqual(CAST_GOLD_BASELINE.phantomDialogueCount)
  })
})
