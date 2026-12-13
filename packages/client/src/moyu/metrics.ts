/**
 * 摸鱼台状态坞读数的唯一换算处：四格（章进度 / 本章剩余 / 全书进度 / 听书段读数）与
 * 三个弹层要的数字全在这里算，视图只取成品。
 *
 * 口径：全部来自**现有数据**——章号、总章数、本章字数、阅读位置（`ADR-0127` 的唯一出口）、
 * 已载章字数；不新增计时器、不落盘、不读墙钟。字数类读数是按已载章平均折算的估计值，
 * 上屏一律带「约」，视图不许把估计值渲染成精确值。
 *
 * 为什么「剩 N 分钟」只用一条阅读常数而不是实测速度：实测速度要计时器（可见时长 +
 * 前台判定 + 按书落盘），那是一条新的数据来源；读者要的是「这一章还要多久」的量级，
 * 300 字/分够用，且它不是统计读数、不进任何弹层的「统计」行。
 */

/** 阅读速度常数（字/分钟）：只服务「剩 N 分钟」这一个显示换算，不是统计读数。 */
export const MOYU_READ_CHARS_PER_MINUTE = 300

/** tok 折算率：中文字数 × ~0.65（轮尾用量胶囊与轮读数用的估算口径）。 */
export const MOYU_TOK_PER_CHAR = 0.65

/** 揭示速度兜底：每秒揭示的字数（台账没记过真实耗时时按它估，轨迹台账与轮读数的缺省值）。 */
export const MOYU_REVEAL_CHARS_PER_SECOND = 86

function finiteNonNeg(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

function clampFraction(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/**
 * 章内比例：到 `paragraphIndex` 所指段**段首**为止的累计字数 ÷ 本章字数，夹 [0,1]。
 * 段号来自阅读位置探针（`MoyuStage` 的量法 → `moyuReadingPositionAt`）；量不到（null）
 * 或空章按 0 报，不除零。段号越界按「整章读完」夹回 1——正文未落版时探针可能给出旧段号。
 * 「贴底即章尾」另住 `chapterFractionForView`（本函数只认段号，不认滚动）。
 */
export function chapterFractionOf(lengths: readonly number[], paragraphIndex: number | null): number {
  const total = lengths.reduce((sum, value) => sum + finiteNonNeg(value), 0)
  if (total <= 0 || paragraphIndex === null || !Number.isFinite(paragraphIndex) || paragraphIndex <= 0) return 0
  let read = 0
  for (let index = 0; index < Math.min(paragraphIndex, lengths.length); index += 1) {
    read += finiteNonNeg(lengths[index] ?? 0)
  }
  return Math.min(1, Math.max(0, read / total))
}

/**
 * 视图要的章内比例：贴底（且正文已落、没在揭示）即按章尾算，否则回到探针段号。
 * 两条判据各管一件事——探针回答「视口顶在哪一段」，`atChapterTail` 回答「滚到底了没有」；
 * 后者不能由前者推出来（滚到底时探针只给最后一段的段首），所以合成住这一处、视图不各写一遍。
 */
export function chapterFractionForView(input: {
  hasChapterText: boolean
  streaming: boolean
  atChapterTail: boolean
  lengths: readonly number[]
  paragraphIndex: number | null
}): number {
  return input.hasChapterText && !input.streaming && input.atChapterTail
    ? 1
    : chapterFractionOf(input.lengths, input.paragraphIndex)
}

/**
 * 本章剩余分钟：`ceil(剩余字数 / 300)`，最少 1 分钟。
 * 剩余字数 ≤ 0（读完 / 空章）返 null——调用方显示「本章已读完」，不报 0 分钟。
 */
export function remainingMinutesOf(chars: number, fraction: number): number | null {
  const total = finiteNonNeg(chars)
  const left = total * (1 - clampFraction(fraction))
  if (left <= 0) return null
  return Math.max(1, Math.ceil(left / MOYU_READ_CHARS_PER_MINUTE))
}

/**
 * 全书进度（0–100 取整）：`(当前章 + 章内比例) / 总章数`。
 * 按**当前位置**算而不是按已读覆盖算——跳读之后读者要的是「我在全书哪儿」。
 * 没到书末不报 100：末章刚开头时 `(N-1)/N` 四舍五入就是 100%，与旁边的「本章剩余」自相矛盾
 * （进度条说读完了、舱里还有几分钟）。
 */
export function bookProgressOf(currentChapter: number, fraction: number, totalChapters: number): number {
  const total = finiteNonNeg(totalChapters)
  if (total <= 0) return 0
  const at = finiteNonNeg(currentChapter) + clampFraction(fraction)
  const percent = Math.round((at / total) * 100)
  return at >= total ? 100 : Math.min(99, Math.max(0, percent))
}

/**
 * 已载章的平均字数（只数 >0 的章），四舍五入；样本不足 3 章返 null——不拿一两个样本外推全书。
 * 调用方据 null 隐藏「全书 / 剩余字数」两行，而不是显示一个编出来的数。
 */
export function averageChapterCharsOf(loadedChars: readonly number[]): number | null {
  const loaded = loadedChars.filter((value) => Number.isFinite(value) && value > 0)
  if (loaded.length < 3) return null
  return Math.round(loaded.reduce((sum, value) => sum + value, 0) / loaded.length)
}

/** 全书字数（约）：平均章字数 × 总章数。样本不足 3 章或总章数未知时，调用方据 null 隐藏该行。 */
export function bookCharsOf(averageChars: number, totalChapters: number): number | null {
  const total = Math.round(finiteNonNeg(totalChapters))
  if (total <= 0) return null
  return Math.round(finiteNonNeg(averageChars) * total)
}

/** 剩余字数（约）：平均章字数 × 剩余章数（含章内剩余）；总章数未知时返 null，不摆「约 0 字」。 */
export function remainingCharsOf(
  averageChars: number,
  currentChapter: number,
  fraction: number,
  totalChapters: number,
): number | null {
  const total = finiteNonNeg(totalChapters)
  if (total <= 0) return null
  const left = Math.max(0, total - finiteNonNeg(currentChapter) - clampFraction(fraction))
  return Math.round(finiteNonNeg(averageChars) * left)
}

/** 章字数 → 揭示秒数估算（至少 1 秒；台账里没有真实读数时才用）。 */
export function estimateRevealSecondsOf(chars: number): number {
  return Math.max(1, Math.round(finiteNonNeg(chars) / MOYU_REVEAL_CHARS_PER_SECOND))
}

/** 章字数 → 输入侧 tok 估算（轮尾用量胶囊的 `{count} tok` 形态，估算带 ~）。 */
export function tokOf(chars: number): number {
  return Math.round(finiteNonNeg(chars) * MOYU_TOK_PER_CHAR)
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
