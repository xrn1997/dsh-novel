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

/** 改派按钮铺开上限：≤ 4 人用一行快选 chip，超出收进下拉，避免十几人撑爆弹层。 */
const INLINE_REASSIGN_LIMIT = 4
/** 角色数达到此阈值时在列表顶部呈现过滤框。 */
const SEARCH_THRESHOLD = 6

function shortGenderOf(score: number, t: Translate): string {
  if (score > 0.25) return t('tts.cast.genderShort.female')
  if (score < -0.25) return t('tts.cast.genderShort.male')
  return t('tts.cast.genderShort.unknown')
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
  const loadSeq = useRef(0)
  const saveSeq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current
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

  // 卸载即收声：试听不许在用户离开抽屉之后继续响。
  useEffect(() => () => {
    auditionAbort.current?.abort()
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

  /** 显式触发 AI 整理演员表：用已选章节导演模型清理非角色词、合并别名并复核当章对白。 */
  const organizeCast = async (): Promise<void> => {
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
      )
      if (seq !== saveSeq.current) return
      applyView(result.view)
      const s = result.summary
      const total = s.excludedEntities + s.mergedAliases + s.addedEntities + s.patchedFragments
      setOrganizeNote(total === 0
        ? t('tts.cast.aiOrganizeNoChange')
        : t('tts.cast.aiOrganizeDone', {
            excluded: s.excludedEntities,
            merged: s.mergedAliases,
            added: s.addedEntities,
            patched: s.patchedFragments,
          }))
    } catch (e) {
      if (seq === saveSeq.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      // 整理期间用户仍可能改卡片并推进 saveSeq；整理态本身不是视图数据，必须无条件复位，
      // 否则一次交错就让按钮永久停在「整理中」。视图/错误条仍由 seq 守住。
      setOrganizing(false)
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

  /** 主表与「未确认」区共用一张角色卡：身份、音色、试听、合并一个都不少。 */
  const renderEntityCard = (entity: TtsCastEntityView): ReactNode => {
    const voiceValue = entity.voiceId ?? ''
    const extraAliases = entity.aliases.filter((alias) => alias !== entity.displayName)
    const metaSummary = t('tts.cast.metaSummary', {
      gender: shortGenderOf(entity.genderScore, t),
      age: t(`tts.cast.age.${entity.ageHint}` as Parameters<Translate>[0]),
      n: entity.mentionCount,
    })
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
              <span className="novel-tts-cast-aliases">
                {t('tts.cast.aliasPrefix', { aliases: extraAliases.join(' / ') })}
              </span>
            )}
          </div>
          <span className="novel-tts-cast-meta">{metaSummary}</span>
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

      {error !== null ? <div className="novel-tts-fail" role="alert">{error}</div> : null}
      {saving ? <div className="novel-tts-note" role="status">{t('tts.cast.saving')}</div> : null}
      {organizeNote !== null ? <div className="novel-tts-note" role="status">{organizeNote}</div> : null}
      {collisionBudgetExceeded === true
        ? <div className="novel-tts-note" role="status">{t('tts.cast.collisionHint')}</div>
        : null}
      {view !== null && view.chaptersRecorded > 0
        ? (
          <div className="novel-tts-note" data-readout="chapters">
            {t('tts.cast.basedOnChapters', { n: view.chaptersRecorded })}
          </div>
        )
        : null}

      <div className="novel-tts-group">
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
              <span className="novel-tts-label">{t('tts.cast.activeFragment')}</span>
              <span className="novel-tts-cast-badge">{currentSpeakerLabel}</span>
              {activeFragment.degradedReason !== undefined && (
                <span className="novel-tts-cast-warn-badge" role="status">
                  {t('tts.cast.degradedWarning')}
                </span>
              )}
            </div>
            <div className="novel-tts-cast-quote" title={activeFragment.text}>
              {activeFragment.text}
            </div>
            <div className="novel-tts-cast-fix-bar">
              <span className="novel-tts-label">{t('tts.cast.reassignTo')}</span>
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
          ? <div className="novel-tts-note" role="status">{t('tts.cast.degradedWarning')}</div>
          : null}

      <div className="novel-tts-group novel-tts-cast-list">
        <div className="novel-tts-cast-list-head">
          <span className="novel-tts-label">{t('tts.cast.open')}</span>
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
            <summary className="novel-tts-cast-history-sum">
              {t('tts.cast.candidatesCount', { n: candidateEntities.length })}
            </summary>
            <div className="novel-tts-note">{t('tts.cast.candidatesHint')}</div>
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
          <details className="novel-tts-cast-history" open>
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
