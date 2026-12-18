import { Icon } from '../../ui/icons.js'
import type { Translate } from '../../copy/index.js'
import { RefreshIcon } from './moyu-icons.js'
import { attachmentExtOf, attachmentSizeOf } from './moyu-stage-format.js'
import { removeMoyuDraftAttachment, retryMoyuDraftAttachment } from '../draft.js'
import type { MoyuDraftSnapshot } from '../draft.js'

export interface MoyuDraftAttachmentsProps {
  draftSnapshot: MoyuDraftSnapshot
  t: Translate
  setToast: (message: string) => void
}

/** 输入座的附件轨：图片缩略 / 文件卡、上传进度、失败重试与移除。 */
export function MoyuDraftAttachments(props: MoyuDraftAttachmentsProps) {
  const { draftSnapshot, t, setToast } = props
  return (
    <>
      {draftSnapshot.attachments.length > 0 && (
        <div className="novel-moyu-composer-attachments">
          {draftSnapshot.attachments.map((attachment) => {
            const upload = draftSnapshot.uploads[attachment.id]
            const uploading = upload?.status === 'uploading'
            const failed = upload?.status === 'error'
            const progressPct =
              uploading && upload.total !== undefined && upload.total > 0
                ? `${Math.round(Math.min(1, Math.max(0, upload.loaded / upload.total)) * 100)}%`
                : undefined
            if (attachment.kind === 'image') {
              const imageName = attachment.file.name || t('reader.moyu.attachment.fileLabel')
              return (
                <div
                  key={attachment.id}
                  className={`novel-moyu-att-item novel-moyu-att-image${failed ? ' is-failed' : ''}`}
                >
                  {failed ? (
                    <button
                      type="button"
                      className="novel-moyu-att-thumb is-failed"
                      aria-label={t('reader.moyu.attachment.retryAria', { name: imageName })}
                      title={t('reader.moyu.attachment.failed')}
                      onClick={() => {
                        if (!retryMoyuDraftAttachment(attachment.id)) setToast(t('reader.moyu.draft.retryUnavailable'))
                      }}
                    >
                      <img src={attachment.previewUrl} alt="" />
                      <span className="novel-moyu-att-fail-badge" aria-hidden="true">
                        <RefreshIcon />
                      </span>
                    </button>
                  ) : (
                    <div className="novel-moyu-att-thumb">
                      <img src={attachment.previewUrl} alt={imageName} />
                    </div>
                  )}
                  {uploading && (
                    <span className="novel-moyu-att-progress" aria-hidden="true">
                      <span
                        className="novel-moyu-att-progress-bar"
                        style={progressPct === undefined ? undefined : { width: progressPct }}
                      />
                    </span>
                  )}
                  <button
                    type="button"
                    className="novel-moyu-att-remove"
                    aria-label={t('reader.moyu.attachment.remove', { name: imageName })}
                    onClick={() => removeMoyuDraftAttachment(attachment.id)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )
            }
            const fileName = attachment.file.name || t('reader.moyu.attachment.fileLabel')
            const ext = attachmentExtOf(fileName)
            const meta = uploading
              ? t('reader.moyu.attachment.uploading')
              : failed
                ? t('reader.moyu.attachment.failed')
                : [ext, attachmentSizeOf(attachment.file.size)].filter(Boolean).join(' ')
            return (
              <div
                key={attachment.id}
                className={`novel-moyu-att-item novel-moyu-att-file${failed ? ' is-failed' : ''}`}
                title={fileName}
              >
                <span className="novel-moyu-att-file-icon" aria-hidden="true">
                  {uploading ? <span className="novel-moyu-att-spinner" /> : <Icon name="file" />}
                </span>
                {failed ? (
                  <button
                    type="button"
                    className="novel-moyu-att-file-body is-retry"
                    aria-label={t('reader.moyu.attachment.retryAria', { name: fileName })}
                    onClick={() => {
                      if (!retryMoyuDraftAttachment(attachment.id)) setToast(t('reader.moyu.draft.retryUnavailable'))
                    }}
                  >
                    <span className="novel-moyu-att-name">{fileName}</span>
                    <span className="novel-moyu-att-meta is-failed">{`${meta} · ${t('reader.moyu.attachment.retry')}`}</span>
                  </button>
                ) : (
                  <span className="novel-moyu-att-file-body">
                    <span className="novel-moyu-att-name">{fileName}</span>
                    <span className="novel-moyu-att-meta">{meta}</span>
                  </span>
                )}
                {uploading && (
                  <span className="novel-moyu-att-progress" aria-hidden="true">
                    <span
                      className="novel-moyu-att-progress-bar"
                      style={progressPct === undefined ? undefined : { width: progressPct }}
                    />
                  </span>
                )}
                <button
                  type="button"
                  className={`novel-moyu-att-remove${failed ? ' is-failed' : ''}`}
                  aria-label={t('reader.moyu.attachment.remove', { name: fileName })}
                  onClick={() => removeMoyuDraftAttachment(attachment.id)}
                >
                  <Icon name="close" />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
