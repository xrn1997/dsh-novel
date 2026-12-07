import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  TtsBookCastView, TtsCastConstraintView, TtsCastEntityView, TtsCastOrganizeResult, TtsCastPutBody,
  TtsEngineTier, TtsMode, TtsVoice,
} from '../../shared/wire.js'
import {
  isNarratorSpeaker, isProtagonistSpeaker, ROUTES, TTS_MODES, bodies, queries, ttsAudioUrl, ttsModesForTier,
} from '../../shared/wire.js'
import { apiGet, apiSend } from '../app/api.js'
import { genderOfCastScore, type TtsCastGender } from '../../shared/cast-gender.js'
import { useCopy } from '../copy/index.js'
import type { Translate } from '../copy/index.js'

/**
 * 演员表与纠错抽屉：**设置卡内的一个视图**，不是第二只角落浮层。
 *
 * 边界（`ADR-0037`）：
 * - 容器（`TtsBar` / 迷你条 / 摸鱼台）始终只挂一张卡；本组件不渲染遮罩、不 `claimKeyLayer`，
 *   Esc 与焦点归卡自己的 `useDialogContract`——切到本视图时 Esc / 返回箭头先退回设置主视图，
 *   顶栏关闭钮收整张卡。
 * - `ADR-0075`：这里不出现任何片段级 seek / 时间滑杆；播放进度仍只有既有的唯一章内进度条。
 *
 * 三件事都走既有读口：视图 `GET /tts/cast`，偏好/音色锁 `PUT /tts/cast`，纠错
 * `POST /tts/cast/constraint`；试听复用 `ttsSynthesize` + `ttsAudioUrl`（不另开合成链）。
 * 全中文/英文文案只住 `client/copy/tts.ts`。
 */

/** 当前活分片（一键纠错的目标）：只带改派需要的稳定身份与展示文本。 */
export interface TtsCastActiveFragment {
  fragmentId: string
  chapterIndex: number
  speakerId: string
  speakerName: string
  text: string
  /** 这一片是否降级成旁白音色（黄标；不弹阻塞框）。 */
  degradedReason?: string
}

export interface TtsCastDrawerProps {
  bookKey: string
  engineId: string
  /** 当前章号（可选）：触发 AI 整理时传入，优先结合本章节奏整理角色表。 */
  chapterIndex?: number
  /** 当前引擎档位：T0 只许单声，T1 到多声，T2 全开。 */
  tier: TtsEngineTier
  /** 当前引擎音色表：音色下拉与试听的候选。 */
  voices: readonly TtsVoice[]
  /** 当前章是否撞了音色预算（计划读数）。 */
  collisionBudgetExceeded?: boolean
  activeFragment: TtsCastActiveFragment | null
  /** 切回设置主视图（不关卡片）。 */
  onBack: () => void
  /** 容器顶栏已提供返回钮时隐藏内部重复返回栏。 */
  hideBackButton?: boolean
  /** 试听前让主播放让位（暂停或降音）：绝不与主播放叠音。 */
  onBeforeAudition?: () => void
  /** 写成功后的最新视图（容器可据此刷新读数）。 */
  onSaved?: (view: TtsBookCastView) => void
}

/** 改派按钮铺开上限：≤ 3 人用一行快选 chip，超出收进下拉，避免撑高固定区。 */
const INLINE_REASSIGN_LIMIT = 3
/** 角色数达到此阈值时在列表顶部呈现过滤框。 */
const SEARCH_THRESHOLD = 6

function nextGenderOf(current: TtsCastGender): TtsCastGender {
  if (current === 'male') return 'female'
  if (current === 'female') return 'unknown'
  return 'male'
}

/** 没有显式覆盖时，第一击写「与规则推断相反」的方向：看到女却想改成男，不该先经过一次未知中性。 */
function firstGenderOf(inferred: TtsCastGender): TtsCastGender {
  if (inferred === 'female') return 'male'
  if (inferred === 'male') return 'female'
  return 'male'
}

function SelectChevron(): ReactNode {
  return (
    <svg className="novel-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  )
}

export function TtsCastDrawer({
  bookKey, engineId, chapterIndex, tier, voices, activeFragment, collisionBudgetExceeded,
  onBack, hideBackButton = false, onBeforeAudition, onSaved,
}: TtsCastDrawerProps): ReactNode {
  const t = useCopy()
  const [view, setView] = useState<TtsBookCastView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [organizing, setOrganizing] = useState(false)
  const [organizeNote, setOrganizeNote] = useState<string | null>(null)
  const [auditioningId, setAuditioningId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [mergeFrom, setMergeFrom] = useState<string | null>(null)
  const [mergeTarget, setMergeTarget] = useState('')
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const auditionAbort = useRef<AbortController | null>(null)
  const organizeAbort = useRef<AbortController | null>(null)
  const loadSeq = useRef(0)
  const saveSeq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current
    // 换书 / 换引擎：在途保存与整理的回执一并作废，旧回执不许盖掉新书的视图。
    saveSeq.current += 1
    organizeAbort.current?.abort()
    organizeAbort.current = null
    setSaving(false)
    setOrganizing(false)
    setError(null)
    setOrganizeNote(null)
    try {
      const next = await apiGet<TtsBookCastView>(queries.ttsCast({ bookKey, engineId }))
      if (seq === loadSeq.current) setView(next)
    } catch (e) {
      if (seq !== loadSeq.current) return
      setError(t('tts.cast.loadFailed', { detail: e instanceof Error ? e.message : String(e) }))
    }
  }, [bookKey, engineId, t])

  useEffect(() => {
    void load()
    return () => { loadSeq.current += 1 }
  }, [load])

  // 卸载即收声与中止整理请求：试听不许在用户离开抽屉之后继续响。
  useEffect(() => () => {
    auditionAbort.current?.abort()
    organizeAbort.current?.abort()
    audioRef.current?.pause()
  }, [])

  const stopAudition = (): void => {
    auditionAbort.current?.abort()
    auditionAbort.current = null
    if (audioRef.current !== null) {
      audioRef.current.onended = null
      audioRef.current.onerror = null
      audioRef.current.pause()
      audioRef.current = null
    }
    setAuditioningId(null)
  }

  const applyView = (next: TtsBookCastView): void => {
    setView(next)
    onSaved?.(next)
  }

  const runSave = async (work: () => Promise<TtsBookCastView>): Promise<void> => {
    const seq = ++saveSeq.current
    // 保存抬代际：在途 load 的回执晚到也不许盖掉刚保存的视图（load 自己只看 loadSeq）
    loadSeq.current += 1
    setSaving(true)
    setError(null)
    setOrganizeNote(null)
    try {
      const next = await work()
      if (seq === saveSeq.current) applyView(next)
    } catch (e) {
      if (seq === saveSeq.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === saveSeq.current) setSaving(false)
    }
  }

  const setMode = (mode: TtsMode): void => {
    if (!ttsModesForTier(tier).includes(mode)) return
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastPut, bodies.ttsCastPut({
      bookKey, engine: engineId, mode,
    })))
  }

  const lockEntity = (entity: TtsCastEntityView, voiceId: string | null): void => {
    const payload: TtsCastPutBody = {
      bookKey, engine: engineId, voiceLock: { entityId: entity.entityId, voiceId },
    }
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastPut, bodies.ttsCastPut(payload)))
  }

  const audition = async (entity: TtsCastEntityView): Promise<void> => {
    // 再次点击正在试听的同一行 = 停止试听。
    if (auditioningId === entity.entityId) {
      stopAudition()
      return
    }
    onBeforeAudition?.()
    stopAudition()
    const controller = new AbortController()
    auditionAbort.current = controller
    setAuditioningId(entity.entityId)
    setError(null)
    setOrganizeNote(null)
    try {
      const voice = entity.voiceId ?? voices[0]?.id
      const receipt = await apiSend<{ key: string; playbackRate: number }>(
        ROUTES.ttsSynthesize,
        bodies.ttsSynthesize({
          engineId,
          text: t('tts.cast.auditionSample'),
          rate: 1,
          ...(voice === undefined ? {} : { voice }),
          ...(entity.entityId === '' ? {} : { speakerId: entity.entityId }),
        }),
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (typeof Audio === 'undefined') {
        setAuditioningId((current) => (current === entity.entityId ? null : current))
        return
      }
      const audio = new Audio(ttsAudioUrl(receipt.key))
      audioRef.current = audio
      const clear = (): void => {
        if (audioRef.current === audio) audioRef.current = null
        setAuditioningId((current) => (current === entity.entityId ? null : current))
      }
      audio.onended = clear
      audio.onerror = clear
      void audio.play().catch(clear)
    } catch (e) {
      if (controller.signal.aborted) return
      setError(e instanceof Error ? e.message : String(e))
      setAuditioningId((current) => (current === entity.entityId ? null : current))
    } finally {
      if (auditionAbort.current === controller) auditionAbort.current = null
    }
  }

  const fixSpeaker = (targetId: string): void => {
    if (activeFragment === null || targetId === '') return
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
      bookKey, engine: engineId, action: 'add',
      constraint: {
        kind: 'speaker-override',
        a: targetId,
        value: targetId,
        chapterIndex: activeFragment.chapterIndex,
        fragmentId: activeFragment.fragmentId,
      },
    })))
  }

  const mergeAlias = (fromId: string, targetId: string): void => {
    if (targetId === '') return
    setMergeFrom(null)
    setMergeTarget('')
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
      bookKey, engine: engineId, action: 'add',
      constraint: { kind: 'alias', a: fromId, b: targetId },
    })))
  }

  const undo = (constraintId: string): void => {
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
      bookKey, engine: engineId, action: 'remove', constraintId,
    })))
  }

  /** 「这不是角色」：写一条可撤销的 exclude 约束，重放时整条分量剔除、台词退回旁白。 */
  const excludeEntity = (entity: TtsCastEntityView): void => {
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
      bookKey, engine: engineId, action: 'add',
      constraint: { kind: 'exclude-entity', a: entity.entityId },
    })))
  }

  /** 一键切换角色性别：稳定覆盖由服务端按实体键铸 id，同一实体反复切换只留一行。 */
  const toggleGender = (entity: TtsCastEntityView): void => {
    const nextGender = entity.genderOverride === null
      ? firstGenderOf(genderOfCastScore(entity.genderScore))
      : nextGenderOf(entity.genderOverride)
    void runSave(() => apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
      bookKey,
      engine: engineId,
      action: 'add',
      constraint: { kind: 'gender', a: entity.entityId, value: nextGender },
    })))
  }

  /** 显式触发 AI 整理演员表：用已选章节导演模型清理非角色词、合并别名、修正性别并复核当章对白。 */
  const cancelOrganize = (): void => {
    organizeAbort.current?.abort()
    organizeAbort.current = null
    setOrganizing(false)
  }

  const organizeCast = async (): Promise<void> => {
    organizeAbort.current?.abort()
    const controller = new AbortController()
    organizeAbort.current = controller
    const seq = ++saveSeq.current
    loadSeq.current += 1
    setOrganizing(true)
    setError(null)
    setOrganizeNote(null)
    const refChapter = activeFragment?.chapterIndex ?? chapterIndex
    try {
      const result = await apiSend<TtsCastOrganizeResult>(
        ROUTES.ttsCastOrganize,
        bodies.ttsCastOrganize({
          bookKey,
          engine: engineId,
          ...(refChapter === undefined ? {} : { chapterIndex: refChapter }),
        }),
        controller.signal,
      )
      if (controller.signal.aborted || seq !== saveSeq.current) return
      applyView(result.view)
      const s = result.summary
      const parts: string[] = []
      if (s.excludedEntities > 0) parts.push(t('tts.cast.aiPart.excluded', { n: s.excludedEntities }))
      if (s.mergedAliases > 0) parts.push(t('tts.cast.aiPart.merged', { n: s.mergedAliases }))
      if (s.addedEntities > 0) parts.push(t('tts.cast.aiPart.added', { n: s.addedEntities }))
      if (s.updatedGenders > 0) parts.push(t('tts.cast.aiPart.genders', { n: s.updatedGenders }))
      if (s.patchedFragments > 0) parts.push(t('tts.cast.aiPart.patched', { n: s.patchedFragments }))
      setOrganizeNote(parts.length === 0
        ? t('tts.cast.aiOrganizeNoChange')
        : t('tts.cast.aiOrganizeSummary', { parts: parts.join(t('tts.cast.aiPartSep')) }))
    } catch (e) {
      if (controller.signal.aborted) return
      if (seq === saveSeq.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      // 取消后的旧请求可能晚于用户重新整理才收尾：整理态归当前 controller 所有，
      // 旧请求只清理自己留下的 ref，不许把新请求的「整理中」按灭。
      if (organizeAbort.current === controller) {
        organizeAbort.current = null
        setOrganizing(false)
      }
    }
  }

  const allowedModes = ttsModesForTier(tier)
  const entities = useMemo(() => view?.entities ?? [], [view])
  /** 主表只放已确认角色；只被提过一次的名字收进下方折叠区，不冒充名册（`entity-admission.ts`）。 */
  const admittedEntities = useMemo(() => entities.filter((entity) => entity.admitted), [entities])
  const candidateEntities = useMemo(() => entities.filter((entity) => !entity.admitted), [entities])
  const fixTargets = activeFragment === null
    ? []
    : entities.filter((entity) => entity.entityId !== activeFragment.speakerId)
  const normalizedQuery = query.trim().toLowerCase()
  const filteredEntities = useMemo(() => {
    if (normalizedQuery === '') return admittedEntities
    return admittedEntities.filter((entity) =>
      entity.displayName.toLowerCase().includes(normalizedQuery)
      || entity.aliases.some((alias) => alias.toLowerCase().includes(normalizedQuery)))
  }, [admittedEntities, normalizedQuery])

  /** 候选区一键清理：逐条写约束（同一本书的写口本来就串行），以最后一份回执为准。 */
  const excludeCandidates = (): void => {
    const current = view
    if (current === null || candidateEntities.length === 0) return
    const targets = candidateEntities.map((entity) => entity.entityId)
    void runSave(async () => {
      let latest = current
      try {
        for (const entityId of targets) {
          latest = await apiSend<TtsBookCastView>(ROUTES.ttsCastConstraint, bodies.ttsCastConstraint({
            bookKey, engine: engineId, action: 'add',
            constraint: { kind: 'exclude-entity', a: entityId },
          }))
        }
      } catch (error: unknown) {
        // 批量写到一半失败：已落盘的那几条要立刻出屏，别让用户以为一条都没删
        applyView(latest)
        throw error
      }
      return latest
    })
  }

  /** 纠错账里存的是实体键 / 枚举值：上屏前换成人能读的名字，不把 `global:` 与英文枚举倒给用户。 */
  const displayNameOf = (entityId: string): string => {
    if (isNarratorSpeaker(entityId)) return t('tts.cast.narrator')
    if (isProtagonistSpeaker(entityId)) return t('tts.cast.protagonist')
    return entities.find((entity) => entity.entityId === entityId)?.displayName
      ?? (entityId.startsWith('global:') ? entityId.slice('global:'.length) : entityId)
  }
  /** 实体行的显示名：主角占位在中文图谱里是「我」，英文界面按当前语言换词。 */
  const entityNameOf = (entity: TtsCastEntityView): string =>
    isProtagonistSpeaker(entity.entityId) ? t('tts.cast.protagonist') : entity.displayName
  const constraintValueOf = (constraint: TtsCastConstraintView): string | null => {
    if (constraint.value === null) return null
    if (constraint.kind === 'gender') {
      return constraint.value === 'male' || constraint.value === 'female'
        ? t(`tts.cast.genderValue.${constraint.value}` as Parameters<Translate>[0])
        : t('tts.cast.genderValue.unknown')
    }
    if (constraint.kind === 'age') {
      return t(`tts.cast.age.${constraint.value}` as Parameters<Translate>[0])
    }
    return displayNameOf(constraint.value)
  }

  const currentSpeakerLabel = activeFragment === null
    ? ''
    : (isNarratorSpeaker(activeFragment.speakerId) || isNarratorSpeaker(activeFragment.speakerName)
        ? t('tts.cast.narrator')
        : isProtagonistSpeaker(activeFragment.speakerId) || isProtagonistSpeaker(activeFragment.speakerName)
          ? t('tts.cast.protagonist')
          : activeFragment.speakerName)

  const constraints = view?.constraints ?? []

  /** 主表与「未确认」区共用一张紧凑角色卡：姓名、性别切换、音色、试听、合并、非角色。 */
  const renderEntityCard = (entity: TtsCastEntityView): ReactNode => {
    const voiceValue = entity.voiceId ?? ''
    const extraAliases = entity.aliases.filter((alias) => alias !== entity.displayName)
    const gender = genderOfCastScore(entity.genderScore)
    const genderLabel = t(`tts.cast.genderShort.${gender}` as Parameters<Translate>[0])
    const isAuditioning = auditioningId === entity.entityId
    const isMerging = mergeFrom === entity.entityId
    const mergeTargets = entities.filter((target) => target.entityId !== entity.entityId)
    /** 章内临时角色的来源章：同名不同章的两行靠它区分，而不是靠猜。 */
    const chapterNo = /^ch(\d+):/u.exec(entity.entityId)?.[1]
    return (
      <div className="novel-tts-cast-card" key={entity.entityId}>
        <div className="novel-tts-cast-card-head">
          <div className="novel-tts-cast-id">
            <span className="novel-tts-cast-name">{entityNameOf(entity)}</span>
            {entity.roleTier === 'main' && (
              <span className="novel-tts-cast-badge">{t('tts.cast.roleMain')}</span>
            )}
            {chapterNo !== undefined && (
              <span className="novel-tts-cast-chapter">{t('tts.cast.chapterOf', { n: chapterNo })}</span>
            )}
            {extraAliases.length > 0 && (
              <span className="novel-tts-cast-aliases" title={extraAliases.join(' / ')}>
                {extraAliases.join(' / ')}
              </span>
            )}
          </div>
          <div className="novel-tts-cast-meta-group">
            <button
              type="button"
              className={`novel-tts-cast-gender is-${gender}`}
              data-action="gender"
              aria-label={t('tts.cast.genderToggleAria', { name: entityNameOf(entity), gender: genderLabel })}
              title={t('tts.cast.genderToggleTitle')}
              disabled={saving}
              onClick={() => { toggleGender(entity) }}
            >
              {genderLabel}
            </button>
            {entity.ageHint !== 'unknown' && (
              <span className="novel-tts-cast-meta">
                {t(`tts.cast.age.${entity.ageHint}` as Parameters<Translate>[0])}
              </span>
            )}
            <span className="novel-tts-cast-meta">
              {t('tts.cast.mentionCountShort', { n: entity.mentionCount })}
            </span>
          </div>
        </div>
        {entity.lockMissingOnEngine && (
          <div className="novel-tts-cast-warn-line">{t('tts.cast.lockMissingHint')}</div>
        )}
        <div className="novel-tts-cast-card-ops">
          <span className="novel-select-wrap novel-tts-cast-voice">
            <select
              className="novel-tts-select"
              aria-label={`${t('tts.voice')} · ${entityNameOf(entity)}`}
              value={voiceValue}
              disabled={saving || voices.length === 0}
              onChange={(event) => {
                const next = event.target.value === '' ? null : event.target.value
                lockEntity(entity, next)
              }}
            >
              <option value="">{t('tts.cast.voiceAuto')}</option>
              {voices.map((voice) => (
                <option key={voice.id} value={voice.id}>{voice.name}</option>
              ))}
            </select>
            <SelectChevron />
          </span>
          <button
            type="button"
            className={isAuditioning ? 'novel-chip on' : 'novel-chip'}
            data-action="audition"
            aria-pressed={isAuditioning}
            title={isAuditioning ? t('tts.cast.auditionStop') : t('tts.cast.audition')}
            disabled={voices.length === 0}
            onClick={() => { void audition(entity) }}
          >
            {isAuditioning ? t('tts.cast.auditioning') : t('tts.cast.audition')}
          </button>
          {entity.locked && (
            <button
              type="button"
              className="novel-chip on"
              data-action="lock"
              disabled={saving || voices.length === 0}
              aria-pressed={true}
              onClick={() => { lockEntity(entity, null) }}
            >
              {t('tts.cast.unlock')}
            </button>
          )}
          <button
            type="button"
            className={isMerging ? 'novel-chip on' : 'novel-chip'}
            data-action="merge"
            aria-expanded={isMerging}
            disabled={saving || entities.length < 2}
            onClick={() => {
              if (isMerging) {
                setMergeFrom(null)
                setMergeTarget('')
              } else {
                setMergeFrom(entity.entityId)
                setMergeTarget('')
              }
            }}
          >
            {t('tts.cast.merge')}
          </button>
          <button
            type="button"
            className="novel-chip"
            data-action="exclude"
            aria-label={t('tts.cast.excludeAria', { name: entityNameOf(entity) })}
            title={t('tts.cast.excludeAria', { name: entityNameOf(entity) })}
            disabled={saving}
            onClick={() => { excludeEntity(entity) }}
          >
            {t('tts.cast.exclude')}
          </button>
        </div>
        {isMerging && (
          <div className="novel-tts-cast-merge">
            <span className="novel-tts-label">{t('tts.cast.mergeTo')}</span>
            <span className="novel-select-wrap">
              <select
                className="novel-tts-select"
                aria-label={t('tts.cast.mergeTo')}
                value={mergeTarget}
                disabled={saving}
                onChange={(event) => { setMergeTarget(event.target.value) }}
              >
                <option value="">{t('tts.cast.reassignSelect')}</option>
                {mergeTargets.map((target) => (
                  <option key={target.entityId} value={target.entityId}>
                    {entityNameOf(target)}
                  </option>
                ))}
              </select>
              <SelectChevron />
            </span>
            <button
              type="button"
              className="novel-chip on"
              disabled={saving || mergeTarget === ''}
              onClick={() => { mergeAlias(entity.entityId, mergeTarget) }}
            >
              {t('tts.cast.mergeConfirm')}
            </button>
            <button
              type="button"
              className="novel-chip"
              onClick={() => { setMergeFrom(null); setMergeTarget('') }}
            >
              {t('common.cancel')}
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="novel-tts-cast">
      {!hideBackButton && (
        <div className="novel-tts-cast-head">
          <button type="button" className="novel-chip" onClick={onBack}>
            <span aria-hidden="true">← </span>{t('tts.cast.backToSettings')}
          </button>
        </div>
      )}

      <div className="novel-tts-group novel-tts-cast-mode">
        <div className="novel-tts-row">
          <span className="novel-tts-label">{t('tts.mode.label')}</span>
          <div className="novel-tts-mode-grid">
            {TTS_MODES.map((mode) => {
              const allowed = allowedModes.includes(mode)
              const label = t(`tts.mode.${mode}` as Parameters<Translate>[0])
              return (
                <button
                  key={mode}
                  type="button"
                  className={view?.mode === mode ? 'novel-chip on' : 'novel-chip'}
                  aria-pressed={view?.mode === mode}
                  disabled={!allowed || saving}
                  title={allowed ? label : t('tts.mode.tierLocked', { mode: label })}
                  onClick={() => { setMode(mode) }}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {activeFragment !== null && fixTargets.length > 0
        ? (
          <div className="novel-tts-group novel-tts-cast-fix">
            <div className="novel-tts-cast-fix-head">
              <span className="novel-tts-cast-badge">{currentSpeakerLabel}</span>
              <span className="novel-tts-cast-quote" title={activeFragment.text}>
                {activeFragment.text}
              </span>
              {activeFragment.degradedReason !== undefined && (
                <span className="novel-tts-cast-warn-badge" role="status" title={t('tts.cast.degradedWarning')}>
                  {t('tts.cast.degradedShort')}
                </span>
              )}
            </div>
            <div className="novel-tts-cast-fix-bar">
              <span className="novel-tts-label">{t('tts.cast.reassignShort')}</span>
              {fixTargets.length <= INLINE_REASSIGN_LIMIT
                ? (
                  <div className="novel-tts-actions">
                    {fixTargets.map((entity) => {
                      const aria = t('tts.cast.reassignAria', { name: entityNameOf(entity) })
                      return (
                        <button
                          key={entity.entityId}
                          type="button"
                          className="novel-chip"
                          aria-label={aria}
                          title={aria}
                          disabled={saving}
                          onClick={() => { fixSpeaker(entity.entityId) }}
                        >
                          {entityNameOf(entity)}
                        </button>
                      )
                    })}
                  </div>
                )
                : (
                  <span className="novel-select-wrap">
                    <select
                      className="novel-tts-select"
                      aria-label={t('tts.cast.reassignTo')}
                      value=""
                      disabled={saving}
                      onChange={(event) => { fixSpeaker(event.target.value) }}
                    >
                      <option value="">{t('tts.cast.reassignSelect')}</option>
                      {fixTargets.map((entity) => (
                        <option key={entity.entityId} value={entity.entityId}>
                          {entityNameOf(entity)}
                        </option>
                      ))}
                    </select>
                    <SelectChevron />
                  </span>
                )}
            </div>
          </div>
        )
        : activeFragment?.degradedReason !== undefined
          ? (
            <div className="novel-tts-group novel-tts-cast-fix">
              <span className="novel-tts-cast-warn-badge" role="status" title={t('tts.cast.degradedWarning')}>
                {t('tts.cast.degradedShort')}
              </span>
            </div>
          )
          : null}

      <div className="novel-tts-group novel-tts-cast-list">
        <div className="novel-tts-cast-list-head">
          <div className="novel-tts-cast-list-title">
            <span className="novel-tts-label">{t('tts.cast.listTitle')}</span>
            {view !== null && view.chaptersRecorded > 0 && (
              <span
                className="novel-tts-cast-pill"
                data-readout="chapters"
                title={t('tts.cast.basedOnChapters', { n: view.chaptersRecorded })}
              >
                {t('tts.cast.chaptersShort', { n: view.chaptersRecorded })}
              </span>
            )}
            {collisionBudgetExceeded === true && (
              <span className="novel-tts-cast-warn-badge" role="status" title={t('tts.cast.collisionHint')}>
                {t('tts.cast.collisionShort')}
              </span>
            )}
          </div>
          <div className="novel-tts-actions">
            <button
              type="button"
              className="novel-chip"
              data-action="ai-organize"
              title={t('tts.cast.aiOrganizeTitle')}
              disabled={saving || organizing}
              onClick={() => { void organizeCast() }}
            >
              {organizing ? t('tts.cast.aiOrganizing') : t('tts.cast.aiOrganize')}
            </button>
            {organizing && (
              <button
                type="button"
                className="novel-chip"
                data-action="ai-organize-cancel"
                onClick={cancelOrganize}
              >
                {t('common.cancel')}
              </button>
            )}
          </div>
          {admittedEntities.length >= SEARCH_THRESHOLD && (
            <input
              type="search"
              className="novel-input novel-tts-cast-search"
              value={query}
              placeholder={t('tts.cast.searchPlaceholder')}
              aria-label={t('tts.cast.searchPlaceholder')}
              onChange={(event) => { setQuery(event.target.value) }}
            />
          )}
        </div>
        {error !== null ? <div className="novel-tts-fail" role="alert">{error}</div> : null}
        {saving ? <div className="novel-tts-note" role="status">{t('tts.cast.saving')}</div> : null}
        {organizeNote !== null ? <div className="novel-tts-note" role="status">{organizeNote}</div> : null}
        <div className="novel-tts-cast-scroll">
        {entities.length === 0
          ? <div className="novel-tts-note">{t('tts.cast.emptyEntities')}</div>
          : admittedEntities.length === 0
            ? <div className="novel-tts-note">{t('tts.cast.candidatesOnly')}</div>
            : filteredEntities.length === 0
              ? <div className="novel-tts-note">{t('tts.cast.searchEmpty')}</div>
              : filteredEntities.map((entity) => renderEntityCard(entity))}
        {candidateEntities.length > 0 && (
          <details className="novel-tts-cast-candidates">
            <summary className="novel-tts-cast-history-sum" title={t('tts.cast.candidatesHint')}>
              {t('tts.cast.candidatesCount', { n: candidateEntities.length })}
            </summary>
            {candidateEntities.length > 1 && (
              <div className="novel-tts-actions">
                <button
                  type="button"
                  className="novel-chip"
                  data-action="exclude-all"
                  disabled={saving}
                  onClick={excludeCandidates}
                >
                  {t('tts.cast.excludeAllCandidates', { n: candidateEntities.length })}
                </button>
              </div>
            )}
            {candidateEntities.map((entity) => renderEntityCard(entity))}
          </details>
        )}
        {constraints.length > 0 && (
          <details className="novel-tts-cast-history">
            <summary className="novel-tts-cast-history-sum">
              {t('tts.cast.historyCount', { n: constraints.length })}
            </summary>
            <div className="novel-tts-cast-history-list">
              {constraints.map((constraint) => {
                const value = constraintValueOf(constraint)
                return (
                  <div className="novel-tts-cast-history-row" key={constraint.id}>
                    <span className="novel-tts-ro">
                      {t(`tts.cast.constraint.${constraint.kind}` as Parameters<Translate>[0])} · {displayNameOf(constraint.a)}
                      {constraint.b === null ? '' : ` → ${displayNameOf(constraint.b)}`}
                      {value === null ? '' : ` = ${value}`}
                      {constraint.source === 'director' ? ` · ${t('tts.cast.sourceDirector')}` : ''}
                    </span>
                    <button type="button" className="novel-chip" disabled={saving} onClick={() => { undo(constraint.id) }}>
                      {t('tts.cast.undo')}
                    </button>
                  </div>
                )
              })}
            </div>
          </details>
        )}
        </div>
      </div>
    </div>
  )
}
