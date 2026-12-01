/**
 * 摸鱼统计读数的唯一换算处（③编数据口径 b/c/d）：tok 折算、缓存命中、吞吐、错误码，
 * 外加统计坞的轮/步折算、ContextMeter 的三格 + 百分比与揭示秒兜底估算——视图只调用，
 * 算式与常量不再在 `MoyuStage.tsx` 里各写一遍。
 *
 * 为什么全是**估算**而不是真读数：伪装会话没有真 token 记账，界面上的 ~N tok / 缓存命中 /
 * tok/s 都是从「真阅读数据」（字数、段序、揭示耗时）折算的自洽读数——带 `~` 前缀的读数就是
 * 明说「这是估算」（宿主 UsagePill 的 `~` 同一语义）。数值随真实阅读量走，不随墙钟走：
 * 摸鱼台上任何读数都不许泄露「现在几点」。
 */

/** tok 折算率：中文字数 × ~0.65（中文语境下 1 字 ≈ 0.65 token 的常用估算口径）。 */
export const MOYU_TOK_PER_CHAR = 0.65

/** 一轮几枚工具步（`ADR-0113` 定死「1 轮 3 步」：读文件 / 思考 / 写回）。 */
export const MOYU_STEPS_PER_TURN = 3

/** 轮数 → 步数读数（统计坞 `{turns} 轮 · {steps} 步` 的步数一格）。 */
export function stepsCountOf(turns: number): number {
  return Math.max(0, Math.round(turns)) * MOYU_STEPS_PER_TURN
}

/** 目录上下文折算：每章目录项 ≈ 20 tok（宿主 system prompt 里目录块的每项估算）。 */
export const MOYU_TOC_TOK_PER_CHAPTER = 20

/** 揭示速度兜底：每秒揭示的字数（台账没记过真实耗时时按它估，轨迹台账与轮读数的缺省值）。 */
export const MOYU_REVEAL_CHARS_PER_SECOND = 86

/** 章字数 → 揭示秒数估算（至少 1 秒；台账里没有真实读数时才用）。 */
export function estimateRevealSecondsOf(chars: number): number {
  return Math.max(1, Math.round(Math.max(0, chars) / MOYU_REVEAL_CHARS_PER_SECOND))
}

/** ContextMeter 的输入：已载各章字数 + 当前章 + 已访问章 + 目录长度（都已读章与目录块各占一格）。 */
export interface MoyuContextInput {
  /** 逐章正文字数（未载章为 0，与 `turnProjections` 的 total 同口径）。 */
  chapterChars: readonly number[]
  currentChapter: number
  /** 已访问章（章节树已读标记）；当前章不重复计入历史。 */
  visited: ReadonlySet<number>
  tocLength: number
}

/** ContextMeter 的成品读数（单位 tok；`percent` 是环上的占用百分比）。 */
export interface MoyuContextMeter {
  /** 当前章正文。 */
  body: number
  /** 目录块（章数 × 每章 20 tok）。 */
  toc: number
  /** 已读的其他章。 */
  history: number
  /** 已占用 = 当前章 + 目录 + 已读历史。 */
  used: number
  /** 分母 = 全书已载正文字数 + 目录块。 */
  total: number
  /** 占用百分比（0–100；分母为 0 时报 0）。 */
  percent: number
}

/**
 * ContextMeter 的唯一换算处：当前章 / 目录块 / 已读历史三格 + 分母与百分比。
 * 数值口径：`tokOf` 取整、超额夹到 100%。
 */
export function contextMeterOf(input: MoyuContextInput): MoyuContextMeter {
  const { chapterChars, currentChapter, visited, tocLength } = input
  const usedChars = chapterChars[currentChapter] ?? 0
  const historyChars = [...visited].reduce(
    (sum, index) => index === currentChapter ? sum : sum + (chapterChars[index] ?? 0),
    0,
  )
  const toc = Math.max(0, Math.round(tocLength)) * MOYU_TOC_TOK_PER_CHAPTER
  const body = tokOf(usedChars)
  const history = tokOf(historyChars)
  const used = body + history + toc
  const total = tokOf(chapterChars.reduce((sum, value) => sum + value, 0)) + toc
  return {
    body,
    toc,
    history,
    used,
    total,
    percent: total === 0 ? 0 : Math.min(100, Math.round((used / total) * 100)),
  }
}

/** 章字数 → 输入侧 tok 估算（宿主 UsagePill 的 `{count} tok` 形态，估算带 ~）。 */
export function tokOf(chars: number): number {
  return Math.max(0, Math.round(chars * MOYU_TOK_PER_CHAR))
}

/** 缓存命中率：按章序从 45% 小步爬到 75%（伪装「越读越命中」的提示词缓存曲线）。 */
export function cacheHitPercentOf(chapterIndex: number, chapterCount: number): number {
  const span = Math.max(1, chapterCount - 1)
  const progress = Math.min(1, Math.max(0, chapterIndex / span))
  return Math.round(45 + progress * 30)
}

/**
 * 吞吐（tok/s）＝本章 tok ÷ 本章揭示真实耗时。耗时不足 1 秒按 1 秒算（分母不置零），
 * 吞吐按宿主 `formatTokensPerSecond` 的取整口径（≥10 取整、<10 一位小数）。
 */
export function tokensPerSecondOf(tok: number, revealSeconds: number): number {
  const seconds = Math.max(1, revealSeconds)
  const tps = tok / seconds
  return tps >= 10 ? Math.round(tps) : Math.round(tps * 10) / 10
}

/** 错误码芯片的五档（宿主 turnErrorRow 第三列 `<code>` 的量纲）。 */
export type MoyuErrorCode = 'NETWORK' | 'PARSE' | 'AUTH' | 'QUOTA' | 'INTERNAL'

/**
 * 真实错误原因 → 错误码芯片：按 API 错误自带的 `code` 字符串判档，判不出一律 INTERNAL——
 * 宁可报「内部」也不猜网络。`NetworkError` 是本仓客户端造的网络错（`client/app/api.ts`）。
 */
export function errorCodeOf(code: string | undefined): MoyuErrorCode {
  if (code === undefined) return 'INTERNAL'
  if (code === 'NetworkError' || /network|fetch|timeout/i.test(code)) return 'NETWORK'
  if (/parse|rule|unsupported|syntax/i.test(code)) return 'PARSE'
  if (/auth|login|credential|unauthorized|forbidden|401|403/i.test(code)) return 'AUTH'
  if (/quota|rate|limit|billing|429/i.test(code)) return 'QUOTA'
  return 'INTERNAL'
}
