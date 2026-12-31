import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import type { TtsBookCastView } from '@dsh-novel/shared/wire.js'
import {
  BODY,
  BROWSER_TTS_ENGINE_ID,
  HOST_TTS_SERVICE_ID,
  NOVEL_API_PREFIX,
  PARAMS,
  bodies,
  queries,
  ROUTES,
} from '@dsh-novel/shared/wire.js'
import { must } from '../../support/fixture.js'
import { errorOf, startServer, valueOf } from './helpers.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'

let svc: ReadingService, base: string, close: () => Promise<void>
let dataDir: string
let voiceModel = 'model-a'
beforeEach(async () => {
  voiceModel = 'model-a'
  const dir = await makeTempDir('novel-routes-')
  dataDir = dir
  svc = trackService(
    await ReadingService.create({
      dir,
      tts: {
        // 宿主 textToSpeech 的最小读数：切 provider 即切音色作用域（选角视图只读目录，不合成）。
        readService: (name: string) =>
          name === 'textToSpeech'
            ? {
                snapshot: () => ({
                  selected: voiceModel,
                  providers: [
                    {
                      id: voiceModel,
                      voices: ['shared', '旁白', '苏杭'],
                      audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
                      maxCharacters: 200,
                      availability: { phase: 'ready' },
                    },
                  ],
                }),
              }
            : undefined,
      },
      fetchImpl: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    }),
  )
  ;({ base, close } = await startServer(svc))
})
afterEach(async () => {
  await close()
  await svc.shutdown()
})

describe('tts cast 路由：图谱视图 / 偏好与音色锁 / 用户纠错账', () => {
  const bookKey = 'https://cast.example/book/1'
  const engineId = 'http:cast'
  const entityId = 'global:苏晴'
  /** 只被提过一次、没说过话的幽灵：视图给它 `admitted: false`，但保留在图谱里。 */
  const ghostId = 'global:计划先'
  const storageKey = storageKeyOf(identityOf('选角之书', '某作者'), bookKey)

  beforeEach(async () => {
    svc.shelf.add(bookKey, { sourceId: 'cast-source', title: '选角之书', author: '某作者' })
    const store = new BookGraphStore(dataDir)
    await store.loadOrCreate(identityOf('选角之书', '某作者'), bookKey)
    await store.recordChapterEntities(
      storageKey,
      [
        {
          entityId,
          displayName: '苏晴',
          aliases: ['苏晴', '晴儿'],
          namespace: 'global',
          mentionCount: 7,
          dialogueCount: 4,
          genderScore: 1,
          ageHint: 'adult',
        },
        {
          entityId: ghostId,
          displayName: '计划先',
          aliases: ['计划先'],
          namespace: 'global',
          mentionCount: 1,
          dialogueCount: 0,
          genderScore: 0,
          ageHint: 'unknown',
        },
      ],
      [],
      [],
      { index: 0, textHash: 'cast-seed' },
    )
    // 同名改写候选：只提示、不合并
    const sequelKey = storageKeyOf(identityOf('选角之书 番外', '某作者'), 'https://cast.example/book/2')
    await store.loadOrCreate(identityOf('选角之书 番外', '某作者'), 'https://cast.example/book/2')
    await store.recordChapterEntities(sequelKey, [])
  })

  it('GET → 图谱写真：entity / lock 投影 / 改名候选；不在架的书 400', async () => {
    const view = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(view.storageKey).toBe(storageKey)
    expect(view.identity.title).toBe('选角之书')
    expect(view.mode).toBe('expressive')
    expect(view.narratorVoiceId).toBeNull()
    expect(view.chaptersRecorded).toBe(1)
    expect(view.titleRewriteSuggestions.map((suggestion) => suggestion.title)).toEqual(['选角之书 番外'])
    const entity = must(
      view.entities.find((row) => row.entityId === entityId),
      'entity',
    )
    expect(entity).toMatchObject({
      displayName: '苏晴',
      mentionCount: 7,
      roleTier: 'main',
      genderScore: 1,
      ageHint: 'adult',
      voiceId: null,
      locked: false,
      lockMissingOnEngine: false,
      admitted: true,
    })
    const ghost = must(
      view.entities.find((row) => row.entityId === ghostId),
      'ghost',
    )
    expect(ghost.admitted).toBe(false)

    const missing = await fetch(
      `${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey: 'https://nope/1', engineId })}`,
    )
    expect(missing.status).toBe(400)
    expect((await errorOf(missing)).message).toContain('书架里没有这本书')
  })

  it('GET ?lite=1 → 返回 mode 与旁白读数，跳过角色列表、约束和全目录改名扫描', async () => {
    const view = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId, lite: true })}`),
    )
    expect(view.storageKey).toBe(storageKey)
    expect(view.identity.title).toBe('选角之书')
    expect(view.mode).toBe('expressive')
    expect(view.chaptersRecorded).toBe(1)
    expect(view.entities).toEqual([])
    expect(view.constraints).toEqual([])
    expect(view.titleRewriteSuggestions).toEqual([])
  })

  it('新书在朗读源缺席（scope === null）时保存 mode，落盘图谱保留真实书名与作者', async () => {
    const freshBookKey = 'https://cast.example/book/fresh-mode-only'
    svc.shelf.add(freshBookKey, { sourceId: 'cast-source', title: '未建图之书', author: '某作者' })
    const res = await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey: freshBookKey, engine: 'http:missing-engine', mode: 'single' })),
    })
    expect(res.status).toBe(200)
    const freshStorageKey = storageKeyOf(identityOf('未建图之书', '某作者'), freshBookKey)
    const store = new BookGraphStore(dataDir)
    const disk = JSON.parse(await readFile(store.fileOf(freshStorageKey), 'utf8')) as {
      storageKey: string
      identity: { title: string; author: string }
      preferredMode: string
    }
    expect(disk.storageKey).toBe(freshStorageKey)
    expect(disk.identity.title).toBe('未建图之书')
    expect(disk.identity.author).toBe('某作者')
    expect(disk.preferredMode).toBe('single')
  })

  it('同一宿主服务切换供应商，旁白和角色锁各自独立；切回恢复', async () => {
    const engine = HOST_TTS_SERVICE_ID
    const get = async () =>
      valueOf<TtsBookCastView>(
        await fetch(base + NOVEL_API_PREFIX + '/' + queries.ttsCast({ bookKey, engineId: engine })),
      )
    const put = async (voice: string | null) =>
      valueOf<TtsBookCastView>(
        await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            bodies.ttsCastPut({
              bookKey,
              engine,
              narratorVoiceId: voice ?? '',
              voiceLock: { entityId, voiceId: voice },
            }),
          ),
        }),
      )
    expect((await put('shared')).narratorVoiceId).toBe('shared')
    try {
      voiceModel = 'model-b'
      const other = await get()
      expect(other.narratorVoiceId).toBeNull()
      expect(other.entities.find((row) => row.entityId === entityId)?.locked).toBe(false)
      voiceModel = 'model-a'
      const back = await get()
      expect(back.narratorVoiceId).toBe('shared')
      expect(back.entities.find((row) => row.entityId === entityId)?.voiceId).toBe('shared')
    } finally {
      voiceModel = 'model-a'
      await put(null)
    }
  })

  it('未注册的引擎拒绝保存角色锁', async () => {
    const result = await fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, voiceLock: { entityId, voiceId: '苏杭' } })),
    })
    expect((await errorOf(result)).code).toBe('TTS_ENGINE_UNAVAILABLE')
  })

  it('朗读源不可用时仍能存模式：mode 是全局偏好，不跟着音色作用域一起拒', async () => {
    const put = async (mode: 'expressive' | 'single') =>
      fetch(base + NOVEL_API_PREFIX + '/' + ROUTES.ttsCastPut.path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, mode })),
      })
    const saved = await put('single')
    expect(saved.status).toBe(200)
    expect((await valueOf<TtsBookCastView>(saved)).mode).toBe('single')
    // 还原，后面的用例还读同一本图谱
    expect((await put('expressive')).status).toBe(200)
  })

  it('PUT → 递增 graphRevision、保存旁白/模式与分引擎锁；切引擎标缺锁但不抹旧锁', async () => {
    const engineId = HOST_TTS_SERVICE_ID
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    const put = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bodies.ttsCastPut({
          bookKey,
          engine: engineId,
          narratorVoiceId: '旁白',
          mode: 'multi',
          voiceLock: { entityId, voiceId: '苏杭' },
        }),
      ),
    })
    const view = await valueOf<TtsBookCastView>(put)
    expect(put.status).toBe(200)
    expect(view.graphRevision).toBeGreaterThan(before.graphRevision)
    expect(view.narratorVoiceId).toBe('旁白')
    expect(view.mode).toBe('multi')
    const entity = must(
      view.entities.find((row) => row.entityId === entityId),
      'entity',
    )
    expect(entity).toMatchObject({ voiceId: '苏杭', locked: true, lockMissingOnEngine: false })

    // 换引擎读：没有这把锁 → lockMissingOnEngine；旧引擎的锁仍在
    const other = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId: BROWSER_TTS_ENGINE_ID })}`),
    )
    expect(other.narratorVoiceId).toBeNull()
    expect(
      must(
        other.entities.find((row) => row.entityId === entityId),
        'other entity',
      ).lockMissingOnEngine,
    ).toBe(true)
    const back = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(
      must(
        back.entities.find((row) => row.entityId === entityId),
        'back entity',
      ).voiceId,
    ).toBe('苏杭')

    // 解锁：显式 null 删掉当前引擎的锁
    const unlocked = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bodies.ttsCastPut({ bookKey, engine: engineId, voiceLock: { entityId, voiceId: null } })),
      }),
    )
    expect(
      must(
        unlocked.entities.find((row) => row.entityId === entityId),
        'unlocked',
      ).locked,
    ).toBe(false)
  })

  it('POST /tts/cast/constraint：add 落 user 约束，remove 精确撤销；revision 只增不减', async () => {
    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: {
              kind: 'speaker-override',
              a: entityId,
              value: entityId,
              chapterIndex: 0,
              fragmentId: 'ch0:p1:f0',
            },
          }),
        ),
      }),
    )
    const constraint = must(
      added.constraints.find((row) => row.kind === 'speaker-override'),
      'constraint',
    )
    expect(constraint).toMatchObject({ source: 'user', a: entityId, chapterIndex: 0, fragmentId: 'ch0:p1:f0' })

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: constraint.id,
          }),
        ),
      }),
    )
    expect(removed.constraints.some((row) => row.id === constraint.id)).toBe(false)
    expect(removed.graphRevision).toBeGreaterThan(added.graphRevision)
  })

  it('未确认实体的准入：用户约束引用后进主表，撤销后回到未确认', async () => {
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    expect(
      must(
        before.entities.find((row) => row.entityId === ghostId),
        'ghost',
      ).admitted,
    ).toBe(false)

    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'alias', a: ghostId, b: entityId },
          }),
        ),
      }),
    )
    expect(
      must(
        added.entities.find((row) => row.entityId === ghostId),
        'ghost admitted',
      ).admitted,
    ).toBe(true)
    const alias = must(
      added.constraints.find((row) => row.kind === 'alias' && row.a === ghostId),
      'alias',
    )

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: alias.id,
          }),
        ),
      }),
    )
    expect(
      must(
        removed.entities.find((row) => row.entityId === ghostId),
        'ghost back',
      ).admitted,
    ).toBe(false)
  })

  it('POST exclude-entity：视图剔除该实体，撤销后原样回来', async () => {
    const added = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'exclude-entity', a: ghostId },
          }),
        ),
      }),
    )
    expect(added.entities.some((row) => row.entityId === ghostId)).toBe(false)
    const exclude = must(
      added.constraints.find((row) => row.kind === 'exclude-entity'),
      'exclude constraint',
    )

    const restored = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: exclude.id,
          }),
        ),
      }),
    )
    expect(restored.entities.some((row) => row.entityId === ghostId)).toBe(true)
  })

  it('称谓派生等价类：视图对「王林师兄」标非角色时同时剔除「王林」，撤销后两行一起回来', async () => {
    const variantBook = 'https://cast.example/book/title-variant'
    const variantStorageKey = storageKeyOf(identityOf('修仙之书', '某作者'), variantBook)
    svc.shelf.add(variantBook, { sourceId: 'cast-source', title: '修仙之书', author: '某作者' })
    const store = new BookGraphStore(dataDir)
    await store.loadOrCreate(identityOf('修仙之书', '某作者'), variantBook)
    await store.recordChapterEntities(
      variantStorageKey,
      [
        {
          entityId: 'global:王林',
          displayName: '王林',
          aliases: ['王林'],
          namespace: 'global',
          mentionCount: 4,
          dialogueCount: 2,
          genderScore: -1,
          ageHint: 'adult',
        },
        {
          entityId: 'global:王林师兄',
          displayName: '王林师兄',
          aliases: ['王林师兄'],
          namespace: 'global',
          mentionCount: 3,
          dialogueCount: 1,
          genderScore: -1,
          ageHint: 'adult',
        },
      ],
      [],
      [],
      { index: 0, textHash: 'title-variant-seed' },
    )

    const excluded = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey: variantBook,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'exclude-entity', a: 'global:王林师兄' },
          }),
        ),
      }),
    )
    expect(excluded.entities.some((row) => row.entityId === 'global:王林师兄')).toBe(false)
    expect(
      excluded.entities.some((row) => row.entityId === 'global:王林'),
      '视图必须与规划器同口径剔除整条分量',
    ).toBe(false)

    const exclude = must(
      excluded.constraints.find((row) => row.kind === 'exclude-entity'),
      'exclude constraint',
    )
    const restored = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey: variantBook,
            engine: engineId,
            action: 'remove',
            constraintId: exclude.id,
          }),
        ),
      }),
    )
    expect(restored.entities.some((row) => row.entityId === 'global:王林')).toBe(true)
    expect(restored.entities.some((row) => row.entityId === 'global:王林师兄')).toBe(true)
  })

  it('POST gender 约束立即投影到 castViewOf 性别分数，撤销后恢复原判读', async () => {
    const before = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey, engineId })}`),
    )
    const originalScore = must(
      before.entities.find((row) => row.entityId === entityId),
      'target',
    ).genderScore

    const flipped = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'gender', a: entityId, value: originalScore > 0 ? 'male' : 'female' },
          }),
        ),
      }),
    )
    const gender = must(
      flipped.constraints.find((row) => row.kind === 'gender'),
      'gender constraint',
    )
    expect(gender.id, '服务端按实体键铸稳定 id，反复切换覆盖同一行').toBe(`user:gender:${entityId}`)
    const flippedScore = must(
      flipped.entities.find((row) => row.entityId === entityId),
      'flipped',
    ).genderScore
    expect(flippedScore).toBe(originalScore > 0 ? -1 : 1)

    // 再切一次：同一实体只留一行，最后一次表态胜。
    const toggled = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'add',
            constraint: { kind: 'gender', a: entityId, value: originalScore > 0 ? 'female' : 'male' },
          }),
        ),
      }),
    )
    const genderRows = toggled.constraints.filter((row) => row.kind === 'gender')
    expect(genderRows, '反复切换只留一行').toHaveLength(1)
    expect(genderRows[0]?.value).toBe(originalScore > 0 ? 'female' : 'male')

    const removed = await valueOf<TtsBookCastView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsCastConstraint({
            bookKey,
            engine: engineId,
            action: 'remove',
            constraintId: gender.id,
          }),
        ),
      }),
    )
    expect(
      must(
        removed.entities.find((row) => row.entityId === entityId),
        'restored',
      ).genderScore,
    ).toBe(originalScore)
  })

  it('坏 body / 缺 query → 400，且错误点名具体字段', async () => {
    const noBook = await fetch(
      `${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastGet.path}?engine=${encodeURIComponent(engineId)}`,
    )
    expect(noBook.status).toBe(400)
    expect((await errorOf(noBook)).message).toContain(PARAMS.bookKey)

    const badMode = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, engine: engineId, mode: 'calm' }),
    })
    expect(badMode.status).toBe(400)
    expect((await errorOf(badMode)).message).toContain('single / multi / expressive')

    const badAction = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, engine: engineId, action: 'rewrite' }),
    })
    expect(badAction.status).toBe(400)
    expect((await errorOf(badAction)).message).toContain(BODY.action)

    const badGender = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastConstraint.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bookKey,
        engine: engineId,
        action: 'add',
        constraint: { kind: 'gender', a: entityId, value: 'Female' },
      }),
    })
    expect(badGender.status).toBe(400)
    expect((await errorOf(badGender)).message).toContain('male / female / unknown')

    const badOrganize = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastOrganize.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ engine: engineId }),
    })
    expect(badOrganize.status).toBe(400)
    expect((await errorOf(badOrganize)).message).toContain(PARAMS.bookKey)

    const noModel = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastOrganize.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastOrganize({ bookKey, engine: engineId })),
    })
    expect(noModel.status).toBe(400)
    expect((await errorOf(noModel)).message).toContain('服务商与模型')
  })
})
