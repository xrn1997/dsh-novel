import { installShortcuts } from './ui/shortcuts.js'
import { speechHost } from './tts/SpeechPlugins.js'
import type { Context } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import { ENTRY_ID } from './sources/config-page.js'
import { beginSettingsSurfaceWait, markSettingsSurfaceAbsent, setSettingsSurface } from './app/settings-surface.js'
import type { RemoteResult, RemoteSettingsLike, SettingsDescribeValue } from './sources/config-settings.js'
import { CopyProvider, createTranslate, zhTranslate, type Translate } from './copy/index.js'
import { NOVEL_GLYPH_PATH, NOVEL_GLYPH_VIEWBOX } from './app/novel-glyph.js'
import {
  attachMoyuHost,
  moyuHostPortOf,
  restoreMoyuWorkspaceBinding,
  watchMoyuHostServices,
  watchMoyuLaunchFaces,
} from './moyu/host.js'
import { watchMoyuDraftLifecycle } from './moyu/draft.js'
import { TtsMiniBar } from './tts/TtsMiniBar.js'
import { disposeTtsPlayer, installTtsDefaults, watchDirectVoices } from './tts/player.js'
import { createLiveRefSource, createSettingsSnapshotSource } from './tts/tts-defaults-host.js'
import type { SettingsSnapshotSource } from './tts/tts-defaults-host.js'
import { NovelStatusOverlay } from './app/views/NovelStatusOverlay.js'
import { NovelView } from './app/views/NovelView.js'

/** 浏览器半的 fiber 名：cordis 用插件对象的 name 命名 fiber；带 `/client` 后缀与 Node 半的 name 区分（两半是两个 fiber）。 */
export const name = '@xrn1997/dsh-novel/client'

export const inject = ['slots', 'layout']

/**
 * 浏览器半入口：把「小说」注册为**全局面板**——侧栏 `sidebar.panellist` 一行图标 + `main` keyed
 * 槽同 id 的中央面板。`sidebar.panellist` 注册 `{ id, order?, label? }`，占用者只出图标；
 * `main` 注册 `{ key }`，按侧栏选中的 id 渲染同 key 的占用者（保留键 `conversation` 归 Conversation）。
 * **两个座位必须同批注册**：官方契约明写选中缺失的 main entry 会抛，apply 内同步双注册。
 *
 * 小说只挂全局面板这一个入口（不注册 `conversation.view` / `settings.section`）。业务真相在服务端，
 * 交互现场在模块级 store；keyed 槽切走即卸载，回来照常恢复。常驻状态层住 `shell.overlay`——
 * 任务读数要在**任何面板**都说得出口。
 */

/** 全局面板行的图标：宿主行给 `{ size, active }`，行本体（按钮、aria-current、tooltip）全归宿主
 *  sidebar shell——我们只出图。字形单点见 `novel-glyph.ts`；`fill="currentColor"` 随宿主行前景色。 */
function NovelPanelIcon({ size = 16 }: { size?: number; active?: boolean }): ReactNode {
  return (
    <svg width={size} height={size} viewBox={NOVEL_GLYPH_VIEWBOX} aria-hidden="true">
      <path fill="currentColor" d={NOVEL_GLYPH_PATH} />
    </svg>
  )
}

/** 全局面板的 id/key 同一个词（选中缺失的 main entry 会抛）。**带插件专属前缀**：宿主对 list id
 *  的规则是「复用已有 id = 替换占用者」，裸 `novel` 会被别家静默替换。 */
const NOVEL_PANEL_ID = '@xrn1997/dsh-novel.panel'
/** 常驻状态层的条目 id（`shell.overlay` 是 list 槽，规则同上）。 */
const NOVEL_STATUS_ID = '@xrn1997/dsh-novel.status'
/** 全局听书迷你条的条目 id：与状态层同住 `shell.overlay`，只按 order 排在它前面（90 < 100）。 */
const NOVEL_TTS_MINI_ID = '@xrn1997/dsh-novel.tts-mini'

/** `main` keyed 槽的占用者：小说全局面板本体；NovelView 自带样式层与 token 锚点，在 keyed 槽里自足。
 *  `t` 缺省走 zhTranslate：宿主槽位没接 inject 时保持既有中文断言。 */
function NovelPanel({ t = zhTranslate }: { t?: Translate }): ReactNode {
  return (
    <CopyProvider value={t}>
      <NovelView />
    </CopyProvider>
  )
}

/**
 * 浏览器半没有 served 配置路由：听书缺省的生效值经 `tts-defaults.ts` 的来源链读时求值——
 * 来源顺序 = 优先级（宿主同步配置的 live ref > 设置面快照 > wire 的 `TTS_DEFAULTS`），谁赢由
 * 链子声明、与到达顺序无关。两条来源都是可选能力：缺席 / 读失败就落下一来源，不阻断面板。
 * 设置面快照的首屏值从 `describe` 读一发（宿主设置面没有变更订阅）；之后配置页每次读到生效值
 * （初始 / 保存 / 恢复默认 / 冲突重读）经 `refresh` 推进同一份快照。
 */
function pushSettingsSnapshot(ctx: Context, settings: SettingsSnapshotSource): void {
  const remote = (
    ctx as unknown as {
      remote?: { settings?: { describe(): Promise<RemoteResult<SettingsDescribeValue>> } }
    }
  ).remote?.settings
  if (remote === undefined || typeof remote.describe !== 'function') return
  let cancelled = false
  let superseded = false
  let stopWatching = (): void => {
    /* 尚未挂监听或已摘除 */
  }
  const off = settings.watch?.(() => {
    superseded = true
    stopWatching()
  })
  stopWatching = () => {
    off?.()
    stopWatching = () => {
      /* 幂等摘除 */
    }
  }
  ctx.effect(
    () => () => {
      cancelled = true
      stopWatching()
    },
    'dsh-novel: tts defaults snapshot',
  )
  try {
    void remote
      .describe()
      .then((result) => {
        if (cancelled || superseded || !result.ok) return
        const value = result.value.namespaces.find((ns) => ns.ns === ENTRY_ID)?.value
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return
        settings.refresh(value)
      })
      .catch(() => undefined)
      .finally(stopWatching)
  } catch {
    stopWatching()
  }
}

export function apply(ctx: Context, config?: unknown): void {
  const slots = (
    ctx as unknown as {
      slots: {
        inject(name: string, fn: () => () => void): () => void
        register(options: Record<string, unknown>, component: unknown): () => void
      }
    }
  ).slots
  // 宿主 layout 服务窄镜像（ADR-0020：只声明用到的成员）：把面板带到前台是宿主的活，
  // 插件不碰 sidebar shell 的行按钮与选中态。
  const { layout } = ctx as unknown as { layout: { selectPanel(id: string | null): void } }
  // 文案入口只有这一处：locale 服务缺席时回退 zhTranslate，侧栏 / 面板 / 状态层 / 配置页共用同一个 t。
  // 宿主槽位缓存的是这个稳定函数本身，切语言由它调用时读当前 locale（`ADR-0038`）。
  const t = createTranslate(ctx)
  installShortcuts(ctx, t)
  // 直出语音表由平台异步给出：插件一挂上就触发首读并订阅，别等用户点开设置面才第一次问。
  ctx.effect(() => watchDirectVoices(), 'dsh-novel: direct voices')
  // 播放层随插件收口（热替换 / 停用 / 升级）：宿主拆 fiber 时会跑完 ctx.effect 清理，而模块图重建后
  // 旧模块里的单例与正在放的 Audio 不会自己消失——不收口就是没有控制面的幽灵朗读。
  // 视图卸载不走这里：常驻播放层跨面板卸载存活（`ADR-0072`）。
  ctx.effect(
    () => () => {
      disposeTtsPlayer()
    },
    'dsh-novel: tts playback',
  )
  // 全局面板双注册（同 id/key `NOVEL_PANEL_ID`，必须同批——官方契约：选中缺失的 main entry 会抛）
  ctx.effect(
    () =>
      slots.inject('sidebar.panellist', () =>
        slots.register(
          { name: 'sidebar.panellist', id: NOVEL_PANEL_ID, order: 20, label: () => t('nav.panel') },
          NovelPanelIcon,
        ),
      ),
    'dsh-novel: sidebar panel icon',
  )
  ctx.effect(
    () =>
      slots.inject('main', () =>
        slots.register({ name: 'main', key: NOVEL_PANEL_ID, inject: () => ({ t }) }, NovelPanel),
      ),
    'dsh-novel: main panel',
  )
  // 常驻层两个条目（状态层 + 听书迷你条）住在**同一次** shell.overlay inject 里：root 作用域、
  // list 基数、默认 click-through，切面板与切会话都不卸载；order 100/90 只决定列表先后。
  // 合并的理由：宿主「同一 slot 二次 inject」的语义无法在本仓验证，一次 inject 注册两枚在两种可能
  // 契约下都成立；两枚注册的退订也必须一起还。占用者都包一层只为把 ctx 递进去（把面板带到前台）。
  ctx.effect(
    () =>
      slots.inject('shell.overlay', () => {
        const StatusOverlay = ({ t = zhTranslate }: { t?: Translate }): ReactNode => (
          <CopyProvider value={t}>
            <NovelStatusOverlay focusPanel={() => layout.selectPanel(NOVEL_PANEL_ID)} />
          </CopyProvider>
        )
        const MiniBar = ({ t = zhTranslate }: { t?: Translate }): ReactNode => (
          <CopyProvider value={t}>
            {/* 样式层归状态层（同一 overlay 树已注入一份 NOVEL_CSS）：迷你条不再自注第二份。 */}
            <TtsMiniBar withStyles={false} focusPanel={() => layout.selectPanel(NOVEL_PANEL_ID)} />
          </CopyProvider>
        )
        const disposeStatus = slots.register(
          {
            name: 'shell.overlay',
            id: NOVEL_STATUS_ID,
            order: 100,
            label: () => t('nav.overlay'),
            inject: () => ({ t }),
          },
          StatusOverlay,
        )
        const disposeMini = slots.register(
          {
            name: 'shell.overlay',
            id: NOVEL_TTS_MINI_ID,
            order: 90,
            label: () => t('tts.overlay.label'),
            inject: () => ({ t }),
          },
          MiniBar,
        )
        return () => {
          disposeStatus()
          disposeMini()
        }
      }),
    'dsh-novel: shell overlay layers',
  )
  // 摸鱼工作区会话草稿的服务层：宿主公开面按名可选注入，晚到/退场增量更新，缺席只降级对应格。
  // 这一段任何抛都只降级输入面，不许把侧栏/面板注册整锅带走。
  try {
    restoreMoyuWorkspaceBinding()
    const reread = (): ReturnType<typeof moyuHostPortOf> => moyuHostPortOf(ctx)
    ctx.effect(() => {
      const detach = attachMoyuHost(reread(), reread)
      watchMoyuHostServices(ctx, reread)
      return detach
    }, 'dsh-novel: moyu host services')
    // 发射目录是 `remote.*` 命名空间：宿主对子命名空间做嵌套注入门禁，只能按名可选注入
    // （注入 fiber 是插件 fiber 的子代，随 apply 的收口一起拆除）。
    watchMoyuLaunchFaces(ctx)
    // 租约释放的两个模块级触发点（必需服务退场、工作区失效）在生命周期里注册；文案随当前 locale。
    watchMoyuDraftLifecycle(ctx, t)
  } catch (e) {
    console.error('[dsh-novel] moyu host attach failed; workspace composer degraded', e)
  }
  // 听书缺省来源链：来源顺序 = 优先级（live ref > 设置面快照 > wire 缺省），随插件收口卸链。
  const settingsSource = createSettingsSnapshotSource()
  const liveSource = createLiveRefSource(config)
  const sources = liveSource === null ? [settingsSource] : [liveSource, settingsSource]
  ctx.effect(() => installTtsDefaults(sources), 'dsh-novel: tts defaults chain')
  ctx.effect(() => beginSettingsSurfaceWait(), 'dsh-novel: settings surface wait')
  ctx.inject(['remote', 'remote.pluginManager'], (child) => {
    const manager = (child as unknown as { remote?: { pluginManager?: ReturnType<typeof speechHost.get>['manager'] } })
      .remote?.pluginManager
    if (typeof manager?.listBundles !== 'function') return
    child.effect(() => {
      speechHost.set({ manager })
      return () => speechHost.set({ manager: undefined })
    }, 'dsh-novel: speech plugin manager')
  })
  ctx.inject(['pluginNavigation'], (child) => {
    const navigation = (child as unknown as { get(name: string): ReturnType<typeof speechHost.get>['navigation'] }).get(
      'pluginNavigation',
    )
    if (typeof navigation?.openBundle !== 'function') return
    child.effect(() => {
      speechHost.set({ navigation })
      return () => speechHost.set({ navigation: undefined })
    }, 'dsh-novel: speech plugin navigation')
  })
  ctx.inject(['remote', 'remote.settings'], (child) => {
    // 设置页住小说面板的「设置」tab；面板注册得比这一发 inject 早，故经 settings-surface 交接。
    // 宿主没有设置面时超时或收到空面后落成 absent，设置 tab 仍常驻并在页内报不可用。
    const remote = (
      child as unknown as {
        remote?: { settings?: RemoteSettingsLike }
      }
    ).remote?.settings
    if (remote !== undefined && typeof remote.describe === 'function' && typeof remote.mutate === 'function') {
      const dispose = setSettingsSurface({ remote, refresh: settingsSource.refresh })
      child.effect(() => dispose, 'dsh-novel: settings surface')
    } else {
      markSettingsSurfaceAbsent()
    }
    pushSettingsSnapshot(child, settingsSource)
  })
}

export { NovelStatusOverlay, NovelView }
