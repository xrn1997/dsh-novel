import type { ReactNode } from 'react'
import type { TtsCastEntityView, TtsVoice } from '@dsh-novel/shared/wire.js'
import { genderOfCastScore } from '@dsh-novel/shared/cast-gender.js'
import { isProtagonistSpeaker } from '@dsh-novel/shared/wire.js'
import { useCopy } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { SelectChevron } from './TtsCastDrawerParts.js'

/**
 * 主表与「未确认」区共用的一张紧凑角色卡：姓名、性别切换、音色、试听、合并、非角色。
 * 只拿渲染需要的状态与动作，不持有请求；写路径仍归 `TtsCastDrawer`。
 */
export function TtsCastEntityCard({
  entity,
  voices,
  entities,
  saving,
  auditioningId,
  mergeFrom,
  mergeTarget,
  onToggleGender,
  onLockVoice,
  onAudition,
  onExclude,
  onMergeStart,
  onMergeTarget,
  onMergeConfirm,
  onMergeCancel,
}: {
  entity: TtsCastEntityView
  voices: readonly TtsVoice[]
  entities: readonly TtsCastEntityView[]
  saving: boolean
  auditioningId: string | null
  mergeFrom: string | null
  mergeTarget: string
  onToggleGender: (entity: TtsCastEntityView) => void
  onLockVoice: (entity: TtsCastEntityView, voiceId: string | null) => void
  onAudition: (entity: TtsCastEntityView) => void
  onExclude: (entity: TtsCastEntityView) => void
  onMergeStart: (entity: TtsCastEntityView) => void
  onMergeTarget: (value: string) => void
  onMergeConfirm: (fromId: string, targetId: string) => void
  onMergeCancel: () => void
}): ReactNode {
  const t = useCopy()
  const voiceValue = entity.voiceId ?? ''
  const extraAliases = entity.aliases.filter((alias) => alias !== entity.displayName)
  const gender = genderOfCastScore(entity.genderScore)
  const genderLabel = t(`tts.cast.genderShort.${gender}` as Parameters<Translate>[0])
  const isAuditioning = auditioningId === entity.entityId
  const isMerging = mergeFrom === entity.entityId
  // 只在合并态才需要目标表：卡片随抽屉每次状态变化重渲染，非合并态不分配 N 份数组。
  const mergeTargets = isMerging ? entities.filter((target) => target.entityId !== entity.entityId) : []
  /** 章内临时角色的来源章：同名不同章的两行靠它区分，而不是靠猜。 */
  const chapterNo = /^ch(\d+):/u.exec(entity.entityId)?.[1]
  const nameOf = (target: TtsCastEntityView): string =>
    isProtagonistSpeaker(target.entityId) ? t('tts.cast.protagonist') : target.displayName
  return (
    <div className="novel-tts-cast-card" role="group" aria-label={nameOf(entity)}>
      <div className="novel-tts-cast-card-head">
        <div className="novel-tts-cast-id">
          <span className="novel-tts-cast-name">{nameOf(entity)}</span>
          {entity.roleTier === 'main' && <span className="novel-tts-cast-badge">{t('tts.cast.roleMain')}</span>}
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
            className="novel-tts-cast-gender"
            data-action="gender"
            aria-label={t('tts.cast.genderToggleAria', { name: nameOf(entity), gender: genderLabel })}
            title={t('tts.cast.genderToggleTitle')}
            disabled={saving}
            onClick={() => {
              onToggleGender(entity)
            }}
          >
            {genderLabel}
          </button>
          {entity.ageHint !== 'unknown' && (
            <span className="novel-tts-cast-meta">
              {t(`tts.cast.age.${entity.ageHint}` as Parameters<Translate>[0])}
            </span>
          )}
          <span className="novel-tts-cast-meta">{t('tts.cast.mentionCountShort', { n: entity.mentionCount })}</span>
        </div>
      </div>
      {entity.lockMissingOnEngine && <div className="novel-tts-cast-warn-line">{t('tts.cast.lockMissingHint')}</div>}
      <div className="novel-tts-cast-card-ops">
        <span className="novel-select-wrap novel-tts-cast-voice">
          <select
            className="novel-tts-select"
            aria-label={`${t('tts.voice')} · ${nameOf(entity)}`}
            value={voiceValue}
            disabled={saving || voices.length === 0}
            onChange={(event) => {
              const next = event.target.value === '' ? null : event.target.value
              onLockVoice(entity, next)
            }}
          >
            <option value="">{t('tts.cast.voiceAuto')}</option>
            {voices.map((voice) => (
              <option key={voice.id} value={voice.id}>
                {voice.name}
              </option>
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
          onClick={() => {
            onAudition(entity)
          }}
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
            onClick={() => {
              onLockVoice(entity, null)
            }}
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
            if (isMerging) onMergeCancel()
            else onMergeStart(entity)
          }}
        >
          {t('tts.cast.merge')}
        </button>
        <button
          type="button"
          className="novel-chip"
          data-action="exclude"
          aria-label={t('tts.cast.excludeAria', { name: nameOf(entity) })}
          title={t('tts.cast.excludeAria', { name: nameOf(entity) })}
          disabled={saving}
          onClick={() => {
            onExclude(entity)
          }}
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
              onChange={(event) => {
                onMergeTarget(event.target.value)
              }}
            >
              <option value="">{t('tts.cast.reassignSelect')}</option>
              {mergeTargets.map((target) => (
                <option key={target.entityId} value={target.entityId}>
                  {nameOf(target)}
                </option>
              ))}
            </select>
            <SelectChevron />
          </span>
          <button
            type="button"
            className="novel-chip on"
            disabled={saving || mergeTarget === ''}
            onClick={() => {
              onMergeConfirm(entity.entityId, mergeTarget)
            }}
          >
            {t('tts.cast.mergeConfirm')}
          </button>
          <button type="button" className="novel-chip" onClick={onMergeCancel}>
            {t('common.cancel')}
          </button>
        </div>
      )}
    </div>
  )
}
