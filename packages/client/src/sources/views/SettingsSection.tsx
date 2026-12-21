import { Icon } from '../../ui/icons.js'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { paramOps, ROUTES } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { plural, useCopy, type CopyKey } from '../../copy/index.js'
import { prodDeps } from '../../app/deps.js'
import type { ClientCoreDeps, SettingsDeps } from '../../app/deps.js'
import {
  refreshJob,
  startSourceVerification,
  stopSourceTask,
  takeJobOpen,
  useJobOpenRequest,
  useJobSurface,
} from '../../app/jobs.js'
import { inboxCards, inboxIds, sourceInbox, visibleInboxCards } from '../source-inbox.js'
import type { InboxKind, SourceInbox } from '../source-inbox.js'
import { inboxUi, muteInboxCard, pruneInboxMuted, unmuteAllInboxCards } from '../source-inbox-ui.js'
import { useStore } from '../../app/store.js'
import { NovelStyles } from '../../styles.js'
import { focusRunCard } from '../../app/run-card.js'
import { ImportPane } from './SettingsImportPane.js'
import { ProbeRunCard } from './ProbeRunCard.js'
import { SourceList } from './SettingsSourceList.js'
import { ErrorBanner, StatusBadge } from '../../ui/bits.js'
import { Dialog } from '../../ui/dialog.js'
import type { JobState, SourceProbeReply, SourcePublic } from '@dsh-novel/shared/wire.js'

/**
 * 书源管理 tab 壳：**待办收件箱 + 任务槽 + 源列表 + 导入弹层**——按「用户带什么任务来」组织。
 * 组件职责边界：本文件只做接线与现场——sources 每次挂载经 api 拉取、组件内 useState；任务轮询
 * 单实例**不在本视图**（`useJobPolling` 住 `NovelStatusOverlay`，本区只读 `jobSurface` 镜像）。
 * 派生逻辑归纯函数：待办 → `source-inbox.ts`，列表 → `source-list-view.ts`。
 */
export function SettingsSection({
  deps = prodDeps,
  withStyles = true,
}: {
  /** 注入的 deps seam（缺省走生产实现） */
  deps?: SettingsDeps
  /** 样式层是否自带：宿主（`NovelView`）已在其根上注入时传 false，避免同一棵树里两份 NOVEL_CSS */
  withStyles?: boolean
}): ReactNode {
  const t = useCopy()
  type Sub = { name: 'list' } | { name: 'probe'; sourceId: string }
  const [sub, setSub] = useState<Sub>({ name: 'list' })
  const [sources, setSources] = useState<SourcePublic[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  // 失败不许伪装成空列表/空架：网络失败 → 显式错误，待办收件箱随之不渲染（不拿未知当「全部良好」）。
  const reloadSeq = useRef(0)
  const reload = useCallback((): void => {
    const seq = ++reloadSeq.current
    void deps.apiGet<SourcePublic[]>(ROUTES.sources.path).then(
      (list) => {
        if (seq !== reloadSeq.current) return
        setSources(list)
        setLoadError(null)
        // 忽略记录随源清单变化作废（挂在这一处写入点后面，不另开 effect）。**取数失败那一支不作废**：
        // 加载失败是「不知道」，不是「这批没了」，拿它清掉用户的忽略现场就是把未知当结论。
        pruneInboxMuted(sourceInbox(list))
      },
      (e: unknown) => {
        if (seq !== reloadSeq.current) return
        setSources([])
        setLoadError(describeError(e, t))
      },
    )
  }, [deps, t])
  // t 与 deps 身份挂载期不变，故 [reload] 只在挂载跑一次。**注入 deps 的调用方别给内联对象**——
  // 那会让 reload 每轮换身份，sources 跟着重拉一轮。
  useEffect(() => {
    reload()
    // 卸载后迟到的回包不许再写组件状态：序号抬一即作废在途。
    return () => {
      reloadSeq.current += 1
    }
  }, [reload])
  // 任务现场只读常驻状态层的镜像：切走 tab 轮询照跑，回到本区即刻最新；refresh 让驱动立刻重拉一次。
  const { job } = useJobSurface()
  // 任务收尾 → 刷新源列表（按 job.id 记账一次，不重复 reload）——待办读数随任务结果自动收敛
  const [reloadedJob, setReloadedJob] = useState<string | null>(null)
  useEffect(() => {
    if (job !== null && job.phase !== 'running' && job.id !== reloadedJob) {
      setReloadedJob(job.id)
      reload()
    }
  }, [job, reloadedJob, reload])
  /** 常驻状态层点击 → 跨子树意图：本区在场就消费（开弹层 / 回列表并滚到任务卡），消费即清空。
   *  试跑子视图也先退回列表；去现场分两拍：这一拍只落意图，滚动留给提交后的 effect。 */
  const [focusTick, setFocusTick] = useState(0)
  const openRequest = useJobOpenRequest()
  useEffect(() => {
    if (openRequest === null) return
    setSub({ name: 'list' })
    if (openRequest === 'import') setImportOpen(true)
    else {
      // 「看任务卡」与导入弹层互斥：弹层开着时卡片被遮罩挡在下面，关掉弹层再推进确认拍。
      setImportOpen(false)
      setFocusTick((n) => n + 1)
    }
    takeJobOpen()
  }, [openRequest])
  // 卡片挂载后的去现场：tick 只在消费「看任务卡」意图时前进；补一次后不再追（不把一次性意图做成轮询）。
  useEffect(() => {
    if (focusTick === 0) return
    if (focusRunCard('probe')) return
    // 卡片可能比意图晚一个任务挂载：补一次，之后不再追（不把一次性意图做成轮询）
    const timer = setTimeout(() => {
      focusRunCard('probe')
    }, 0)
    return () => clearTimeout(timer)
  }, [focusTick])

  // 待办集合唯一派生口在 `source-inbox.ts`：一次派生同时喂待办区与导入弹层的「去验证」。
  const inbox = sources === null ? null : sourceInbox(sources)
  const unverifiedIds = inbox === null ? [] : inboxIds(inbox, 'unverified')
  /** 待办处置动作的统一提交口：ids 点击时快照；提交后的编排归 `jobs.ts` 的 `startSourceVerification`。
   *  不要用 `() => undefined` 吞掉 rejection——「去验证」会点了没反应。 */
  const verifyIds = (ids: string[]): void => {
    void startSourceVerification(ids, deps, t)
  }
  const stopProbe = (): void => {
    if (job === null) return
    void stopSourceTask({ apiSend: deps.apiSend, pushError: deps.pushError }, job.id, t)
  }

  if (sub.name === 'probe') {
    return (
      <div data-novel-view="sources" data-novel-scope className="novel-view">
        {/* 样式层自带 + data-novel-scope token 锚点：单飞渲染（测试、未来任何新挂载点）都自足；
            NovelView 已在其根上注入时经 withStyles=false 让位，不在同一棵树里注两遍 NOVEL_CSS。
            状态条不在这里——它住 shell.overlay 的常驻层（NovelStatusOverlay），本视图只读它的镜像。 */}
        {withStyles ? <NovelStyles /> : null}
        <ProbePane sourceId={sub.sourceId} onBack={() => setSub({ name: 'list' })} deps={deps} />
      </div>
    )
  }

  return (
    <div data-novel-view="sources" data-novel-scope className="novel-view">
      {withStyles ? <NovelStyles /> : null}
      {loadError === null ? null : (
        <div className="novel-err novel-note-md">{t('sources.loadFailed', { detail: loadError })}</div>
      )}
      {/* 任务槽：验证类任务的运行卡归位于此（导入任务的运行卡在导入弹层内——kind 分家） */}
      {job !== null && job.kind !== 'import' && job.phase === 'running' && (
        <div data-novel-job-slot>
          <ProbeRunCard job={job} onCancel={stopProbe} />
        </div>
      )}
      {/* 源列表（资产清单）：过滤/编辑/批量/删除模态/行内动作全在其内 */}
      <SourceList
        inbox={inbox ?? undefined}
        reloadSeq={reloadSeq}
        inboxAction={
          inbox === null || loadError !== null ? null : <InboxSection inbox={inbox} job={job} onVerify={verifyIds} />
        }
        sources={sources}
        job={job}
        onChanged={reload}
        onProbe={(id) => setSub({ name: 'probe', sourceId: id })}
        onImport={() => {
          if (job?.phase !== 'running') setImportOpen(true)
        }}
        loadError={loadError}
        deps={deps}
      />
      {/* 导入弹层：低频任务收纳；提交后自动关闭，完成事项经待办收件箱回流（闭环）。
          焦点闭环与 Esc 归 `views/dialog.tsx`（宽档几何 = `.novel-modal.wide`，主人仍是样式层）。
          入场焦点按契约落面板内第一颗未禁用钮：缺省态是动作行「关闭」（更早的「导入粘贴内容」
          在无有效 JSON 时禁用），有完成回执时是回执里的「查看明细」。
          回归钉在 wiring-settings「导入弹层焦点不被壳层重渲染劫持」。 */}
      {importOpen && (
        <Dialog
          title={t('import.title')}
          variant="wide"
          onClose={() => {
            setImportOpen(false)
          }}
          actions={
            <button
              className="novel-btn sm"
              onClick={() => {
                setImportOpen(false)
              }}
            >
              {t('common.close')}
            </button>
          }
        >
          <ImportPane
            job={job}
            refresh={refreshJob}
            unverifiedCount={unverifiedIds.length}
            onVerifyUnverified={() => {
              setImportOpen(false)
              verifyIds(unverifiedIds)
            }}
            onSubmitted={() => setImportOpen(false)}
            deps={deps}
          />
        </Dialog>
      )}
    </div>
  )
}

/** 提醒只在有未处理的书源时亮起。全部忽略后保留入口供恢复，任务进度和失败仍在列表外显示。 */
function InboxSection({
  inbox,
  job,
  onVerify,
}: {
  inbox: SourceInbox
  job: JobState | null
  onVerify: (ids: string[]) => void
}): ReactNode {
  const t = useCopy()
  const { muted } = useStore(inboxUi)
  const [open, setOpen] = useState(false)
  const closeRef = useRef<HTMLButtonElement>(null)
  const { shown, hidden } = visibleInboxCards(inboxCards(inbox), muted)
  if (shown.length === 0 && hidden.length === 0) return null
  const count = shown.reduce((sum, card) => sum + card.sources.length, 0)
  const hint =
    count > 0 ? plural(t, count, 'sources.inbox.pending.one', 'sources.inbox.pending.other') : t('sources.inbox.muted')
  // 在途禁用面 = 任何任务：服务端**单任务槽**，import 在途时提交探针同样无处可去。
  const probing = job?.phase === 'running'
  return (
    <>
      <button
        type="button"
        className="novel-icon-btn novel-inbox-trigger"
        data-novel-inbox-trigger
        data-pending={count > 0}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={hint}
        title={hint}
        onClick={() => setOpen(true)}
      >
        <Icon name="inbox" size={17} />
      </button>
      {open && (
        <Dialog
          title={t('sources.inbox.title')}
          onClose={() => setOpen(false)}
          actions={
            <button ref={closeRef} data-dialog-initial className="novel-btn sm" onClick={() => setOpen(false)}>
              {t('common.close')}
            </button>
          }
        >
          <div data-novel-inbox className="novel-inbox">
            {hidden.length === 0 ? null : (
              <span className="novel-muted" data-novel-inbox-hidden>
                {plural(t, hidden.length, 'sources.inbox.hidden.one', 'sources.inbox.hidden.other')}
                <button
                  className="novel-btn sm"
                  onClick={() => {
                    unmuteAllInboxCards()
                    closeRef.current?.focus()
                  }}
                >
                  {t('sources.inbox.showAll')}
                </button>
              </span>
            )}
            {shown.length === 0 ? null : (
              <div className="novel-inbox-grid">
                {shown.map((c) => {
                  const copy = TODO_CARD[c.kind]
                  const label = t(copy.labelKey)
                  return (
                    <div key={c.kind} className={`novel-todo-card ${copy.tone}`} data-novel-todo={c.kind}>
                      <div className="novel-todo-head">
                        <span className={`novel-todo-label ${copy.tone}`}>
                          <Icon name={copy.icon} size={14} /> {label}
                        </span>
                        <span className="novel-grow" />
                        <button
                          className="novel-link-btn muted novel-todo-mute"
                          aria-label={t('sources.inbox.muteAria', { label })}
                          title={t(copy.muteTitleKey)}
                          onClick={() => {
                            muteInboxCard(c.kind, c.signature)
                            closeRef.current?.focus()
                          }}
                        >
                          {t('sources.inbox.mute')}
                        </button>
                      </div>
                      <span className="novel-todo-names">{c.sources.map((s) => s.name).join(' · ')}</span>
                      <div className="novel-todo-foot">
                        <span className="novel-todo-hint">{t(copy.hintKey)}</span>
                        <button
                          className="novel-btn sm"
                          disabled={probing}
                          onClick={() => {
                            setOpen(false)
                            onVerify(inboxIds(inbox, c.kind))
                          }}
                        >
                          {t(copy.actionKey)}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}

/** 两类待办的卡面文案：表驱动——两分支各写一份 JSX 是近逐字双胞胎。文字只存键，图标与色档是数据。 */
const TODO_CARD: Record<
  InboxKind,
  {
    icon: 'warning' | 'info'
    labelKey: CopyKey
    tone: 'err' | 'warn'
    actionKey: CopyKey
    hintKey: CopyKey
    muteTitleKey: CopyKey
  }
> = {
  broken: {
    icon: 'warning',
    labelKey: 'sources.filter.broken',
    tone: 'err',
    actionKey: 'sources.inbox.broken.action',
    hintKey: 'sources.inbox.broken.hint',
    muteTitleKey: 'sources.inbox.broken.muteTitle',
  },
  unverified: {
    icon: 'info',
    labelKey: 'sources.filter.unverified',
    tone: 'warn',
    actionKey: 'sources.inbox.unverified.action',
    hintKey: 'sources.inbox.unverified.hint',
    muteTitleKey: 'sources.inbox.unverified.muteTitle',
  },
}

// ── 试跑器（单源排查下钻）：段级 trace 结果卡 ────────────────────────────

/** 试跑器：deps 注入。失败必须显式呈现——`apiSend(...).then(setResult)` 没有 rejection handler 会
 *  永久停在「探针执行中…」并留下 unhandled rejection。 */
export function ProbePane({
  sourceId,
  onBack,
  deps = prodDeps,
}: {
  /** 试跑只发一次探针请求：读面与任务面都由壳层管，这里不吃整束 */
  sourceId: string
  onBack: () => void
  deps?: Pick<ClientCoreDeps, 'apiSend'>
}): ReactNode {
  const t = useCopy()
  const [result, setResult] = useState<SourceProbeReply | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const runIdRef = useRef(0)
  const run = useCallback((): void => {
    const seq = ++runIdRef.current
    setFailed(null)
    setResult(null)
    setProbing(true)
    void deps.apiSend<SourceProbeReply>(paramOps.sourceProbe.at(sourceId)).then(
      (res) => {
        if (seq !== runIdRef.current) return
        setResult(res)
        setProbing(false)
      },
      (e: unknown) => {
        if (seq !== runIdRef.current) return
        setFailed(describeError(e, t))
        setProbing(false)
      },
    )
    // deps 与 t 身份稳定（见上方 reload 同款口径），故 run 只随 sourceId 换。
  }, [deps, t, sourceId])
  useEffect(() => {
    run()
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- cleanup 只递增可变 run token（不指向渲染节点）；必须读最新 current 才能作废在途请求
      runIdRef.current++
    }
  }, [run])
  return (
    <div className="novel-group">
      <div className="novel-toolbar">
        <button className="novel-btn" onClick={onBack}>
          <Icon name="left" size={14} />
          {t('sources.probe.back')}
        </button>
        <button className="novel-btn" disabled={probing} onClick={run}>
          {t('sources.probe.rerun')}
        </button>
        <span className="novel-muted">{t('sources.probe.subtitle')}</span>
      </div>
      {failed !== null ? (
        <div className="novel-err novel-note-md">{t('sources.probe.requestFailed', { detail: failed })}</div>
      ) : result === null ? (
        <div className="novel-muted">{t('sources.probe.running')}</div>
      ) : (
        (() => {
          // 徽章与结论句读服务端落定的 status（verdict→status 的唯一判定在 probe.ts）：
          // 客户端不按 verdict 再推一遍，否则「verified 源网络类失败」会被自己说成待复核。
          const status = result.status
          return (
            <div className="novel-panel novel-group">
              <div>
                {status === null ? (
                  <span className="novel-muted">{t('sources.probe.stale')}</span>
                ) : (
                  <>
                    <StatusBadge status={status} />{' '}
                    {status === 'verified'
                      ? result.ok
                        ? plural(t, result.itemCount, 'sources.probe.hits.one', 'sources.probe.hits.other', {
                            title: result.firstTitle ?? '',
                          })
                        : t('sources.probe.retained')
                      : status === 'broken'
                        ? t('sources.probe.unavailable')
                        : null}
                  </>
                )}
              </div>
              {result.error === undefined ? null : (
                <ErrorBanner error={{ code: result.error.code, message: result.error.message }} />
              )}
            </div>
          )
        })()
      )}
    </div>
  )
}
