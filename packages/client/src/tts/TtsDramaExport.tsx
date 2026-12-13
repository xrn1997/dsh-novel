import type { CSSProperties, ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TtsDramaExportView, TtsMode } from '@dsh-novel/shared/wire.js'
import { BROWSER_TTS_ENGINE_ID, ROUTES, bodies, ttsDramaExportAudioUrl } from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend } from '../app/api.js'
import { useCopy } from '../copy/index.js'

/**
 * 整章有声剧导出入口：挂在听书设置卡内，是 `POST /tts/drama-export` 的唯一 UI 面孔。
 *
 * 四态一屏：未开始 / 运行中（进度条 + 取消）/ 完成（主色下载 + 重导）/ 失败（可行动原因）。
 * 浏览器直出源（`browser:local`）不出音频字节，入口按「不可用不渲染」收起。
 * 合成、拼接与取消全在 Node 半后台任务里；组件只轮询快照，绝不在浏览器侧拼音频。
 * 告警（单片旁白兜底、MP3 静音省略）是数据，逐条原样上屏——它们的措辞归服务端诊断面。
 */

export interface TtsDramaExportProps {
  bookKey: string
  chapterIndex: number
  engineId: string
  /** 当前听书会话的朗读模式：导出必须复用同一份计划，不能退回本书偏好另算一档。 */
  mode?: TtsMode | null
  voice?: string | null
  /** 测试注入的轮询间隔；生产缺省 800ms（一次导出按秒级推进，不需要更密）。 */
  pollIntervalMs?: number
}

const DEFAULT_POLL_MS = 800
/** 连续读失败上限：服务确实不在时，别把「运行中」永远钉在 UI 上。 */
const MAX_POLL_FAILURES = 20

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 服务端响应不是契约：`apiGet` 只做类型断言，形状不认就按「没有任务」处理。 */
function isExportView(value: unknown): value is TtsDramaExportView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const view = value as Record<string, unknown>
  return (
    typeof view.id === 'string' &&
    typeof view.bookKey === 'string' &&
    typeof view.chapterIndex === 'number' &&
    typeof view.engineId === 'string' &&
    (view.phase === 'running'
      ? view.finishedAt === undefined &&
        view.downloadKey === undefined &&
        view.error === undefined &&
        view.errorCode === undefined
      : Number.isFinite(view.finishedAt) &&
        (view.phase === 'done'
          ? typeof view.downloadKey === 'string' && view.error === undefined && view.errorCode === undefined
          : view.downloadKey === undefined &&
            typeof view.error === 'string' &&
            ((view.phase === 'failed' && typeof view.errorCode === 'string') ||
              (view.phase === 'cancelled' && view.errorCode === undefined)))) &&
    typeof view.done === 'number' &&
    typeof view.total === 'number' &&
    Array.isArray(view.warnings) &&
    typeof view.startedAt === 'number'
  )
}

function jobOf(payload: unknown): TtsDramaExportView | null {
  if (typeof payload !== 'object' || payload === null) return null
  const job = (payload as Record<string, unknown>).job
  return isExportView(job) ? job : null
}

function belongsTo(view: TtsDramaExportView, bookKey: string, chapterIndex: number, engineId: string): boolean {
  return view.bookKey === bookKey && view.chapterIndex === chapterIndex && view.engineId === engineId
}

function baseExportView(view: TtsDramaExportView) {
  return {
    id: view.id,
    bookKey: view.bookKey,
    chapterIndex: view.chapterIndex,
    engineId: view.engineId,
    done: view.done,
    total: view.total,
    warnings: view.warnings,
    startedAt: view.startedAt,
    ...(view.fileName === undefined ? {} : { fileName: view.fileName }),
    ...(view.mediaType === undefined ? {} : { mediaType: view.mediaType }),
    ...(view.byteLength === undefined ? {} : { byteLength: view.byteLength }),
  }
}

export function TtsDramaExport({
  bookKey,
  chapterIndex,
  engineId,
  mode,
  voice,
  pollIntervalMs,
}: TtsDramaExportProps): ReactNode {
  const t = useCopy()
  const [view, setView] = useState<TtsDramaExportView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pollTick, setPollTick] = useState(0)
  /** 代际：卸载 / 切章 / 换引擎 / 重新导出后，迟到的启动或状态回执不许盖掉新现场。 */
  const generation = useRef(0)
  /** 连续轮询失败计数：成功即清零，超过上限按「任务不在」收口。 */
  const pollFailures = useRef(0)

  const markLost = useCallback((): void => {
    setView((current) =>
      current === null
        ? current
        : {
            ...baseExportView(current),
            phase: 'failed',
            finishedAt: current.finishedAt ?? Date.now(),
            errorCode: 'export-lost',
            error: t('tts.export.lost'),
          },
    )
  }, [t])

  const start = useCallback(async (): Promise<void> => {
    if (engineId === BROWSER_TTS_ENGINE_ID) return
    const run = generation.current + 1
    generation.current = run
    setBusy(true)
    setError(null)
    setView(null)
    pollFailures.current = 0
    try {
      const started = await apiSend<unknown>(
        ROUTES.ttsDramaExport,
        bodies.ttsDramaExport({
          bookKey,
          chapterIndex,
          engineId,
          ...(mode === null || mode === undefined ? {} : { mode }),
          ...(voice === null || voice === undefined || voice === '' ? {} : { voice }),
        }),
      )
      if (generation.current !== run) return
      if (isExportView(started)) setView(started)
      else setError(t('tts.export.lost'))
    } catch (e) {
      if (generation.current === run) setError(t('tts.export.failed', { detail: messageOf(e) }))
    } finally {
      if (generation.current === run) setBusy(false)
    }
  }, [bookKey, chapterIndex, engineId, mode, voice, t])

  const cancel = useCallback(async (): Promise<void> => {
    const run = generation.current
    try {
      const receipt = await apiSend<unknown>(ROUTES.ttsDramaExportCancel)
      if (generation.current !== run) return
      const cancelled =
        typeof receipt === 'object' && receipt !== null && (receipt as Record<string, unknown>).cancelled === true
      if (!cancelled) {
        // 取消晚于任务完成：服务说「没有可取消的」，就别把已完成的下载键盖成「已取消」。
        const job = jobOf(await apiGet<unknown>(ROUTES.ttsDramaExportStatus.path))
        if (generation.current !== run) return
        if (job !== null && belongsTo(job, bookKey, chapterIndex, engineId)) setView(job)
        else markLost()
        return
      }
      // 取消成功：作废在途轮询的迟到快照，别把刚收口的「已取消」又改回「运行中」
      generation.current += 1
      setView((current) =>
        current === null
          ? current
          : {
              ...baseExportView(current),
              phase: 'cancelled',
              finishedAt: Date.now(),
              error: t('tts.export.cancelled'),
            },
      )
    } catch (e) {
      if (generation.current === run) setError(t('tts.export.failed', { detail: messageOf(e) }))
    }
  }, [bookKey, chapterIndex, engineId, markLost, t])

  // 设置卡切章 / 换引擎 / 重挂：先清旧现场，再接回同书同章同引擎的后台任务（运行中→继续轮询，完成→给下载）。
  useEffect(() => {
    const run = generation.current + 1
    generation.current = run
    setView(null)
    setError(null)
    setBusy(false)
    pollFailures.current = 0
    if (engineId === BROWSER_TTS_ENGINE_ID) return
    void (async () => {
      try {
        const job = jobOf(await apiGet<unknown>(ROUTES.ttsDramaExportStatus.path))
        if (generation.current !== run) return
        if (job !== null && belongsTo(job, bookKey, chapterIndex, engineId)) setView(job)
      } catch {
        // 状态读失败不该挡住导出入口：用户仍可直接点「导出本章有声剧」。
      }
    })()
    return () => {
      generation.current += 1
    }
  }, [bookKey, chapterIndex, engineId])

  const running = view?.phase === 'running'
  useEffect(() => {
    if (!running) return
    const run = generation.current
    let disposed = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const job = jobOf(await apiGet<unknown>(ROUTES.ttsDramaExportStatus.path))
          if (disposed || generation.current !== run) return
          if (job !== null && belongsTo(job, bookKey, chapterIndex, engineId)) {
            pollFailures.current = 0
            setError(null)
            setView(job)
            return
          }
          // 任务消失 / 换成了别的书：服务端不会再给出这份快照，停止轮询并给出可行动原因
          markLost()
        } catch (e) {
          if (disposed || generation.current !== run) return
          pollFailures.current += 1
          if (pollFailures.current >= MAX_POLL_FAILURES) {
            markLost()
            return
          }
          // 轮询是读数不是写：一次失败不把整张卡判死，留一句原因并继续等下一拍。
          setError(t('tts.export.failed', { detail: messageOf(e) }))
          setPollTick((tick) => tick + 1)
        }
      })()
    }, pollIntervalMs ?? DEFAULT_POLL_MS)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [running, view, pollTick, pollIntervalMs, bookKey, chapterIndex, engineId, markLost, t])

  if (engineId === BROWSER_TTS_ENGINE_ID) return null

  const pct = view !== null && view.total > 0 ? Math.min(1, Math.max(0, view.done / view.total)) : 0

  return (
    <div className="novel-tts-group novel-tts-drama-export">
      <div className="novel-tts-drama-head">
        <span className="novel-tts-label" title={t('tts.export.hint')}>
          {t('tts.export.title')}
        </span>
        <div className="novel-tts-drama-acts">
          {running ? (
            <button
              type="button"
              className="novel-chip"
              onClick={() => {
                void cancel()
              }}
            >
              {t('tts.export.cancel')}
            </button>
          ) : view?.phase === 'done' ? (
            <>
              <a
                className="novel-btn primary sm"
                href={ttsDramaExportAudioUrl(view.downloadKey)}
                download={view.fileName ?? 'chapter.wav'}
              >
                {t('tts.export.download')}
              </a>
              <button
                type="button"
                className="novel-chip"
                disabled={busy}
                onClick={() => {
                  void start()
                }}
              >
                {t('tts.export.retry')}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="novel-chip"
              disabled={busy}
              onClick={() => {
                void start()
              }}
            >
              {t('tts.export.drama')}
            </button>
          )}
        </div>
      </div>

      {view !== null && view.phase === 'running' && (
        <div className="novel-tts-drama-progress" role="status">
          <div className="novel-tts-drama-bar" style={{ '--novel-pct': pct } as CSSProperties}>
            <i />
          </div>
          <span className="novel-tts-note">{t('tts.export.progress', { done: view.done, total: view.total })}</span>
        </div>
      )}

      {view !== null && view.phase === 'cancelled' && (
        <div className="novel-tts-note" role="status">
          {t('tts.export.cancelled')}
        </div>
      )}
      {view !== null && view.phase === 'failed' && (
        <div className="novel-tts-fail" role="alert">
          {t('tts.export.failed', { detail: view.error })}
        </div>
      )}
      {error !== null && (
        <div className="novel-tts-fail" role="alert">
          {error}
        </div>
      )}
      {view !== null && view.warnings.length > 0 && (
        <div className="novel-tts-drama-warnings-box">
          <div className="novel-tts-note">{t('tts.export.warnings')}</div>
          <ul className="novel-tts-drama-warnings">
            {view.warnings.map((warning, index) => (
              <li key={`${index}-${warning}`}>{warning}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
