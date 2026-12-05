import { normalizeRelevance } from './relevance.js'

/**
 * 书身份的**纯归一化**部分：规范化书名 + 占位作者判据。零 Node 依赖（`shared/` 可能被浏览器 bundle 引入），
 * 故哈希不在这里——`services/tts/book-identity.ts` 拿本文件的产物算 SHA-256。
 *
 * 归一只调 `shared/relevance.ts` 的 `normalizeRelevance`（书名号 / 标点 / 空白 / 全半角同一把尺）：
 * 这里再抄一份装饰字符表，就会与搜索面「同一本」的判据分叉。身份 = 归一后的书名 + 作者两栏，
 * 作者缺席或占位（佚名 / 未知 / 纯标点…）时**不构成身份**——拿占位词跨源合并会把互不相干的书焊成一本。
 */

/** 归一公式的代数：改公式（而不是改格式）必须抬这一版，旧 key 自然失效而不是静默续用。 */
export const BOOK_IDENTITY_SCHEMA_VERSION = 1

/** 占位作者名单（已是 `normalizeRelevance` 的形态；中文项归一前后同形）。 */
const PLACEHOLDER_AUTHORS: readonly string[] = [
  '佚名', '未知', '作者', '无', 'na', 'unknown', 'anonymous', 'none',
]

/** 作者是不是「没名字」：缺席、空串与纯标点（归一后成空串）、占位词都算。真名不误杀——按整串相等比，不按前缀。 */
export function isPlaceholderAuthor(author: string | null | undefined): boolean {
  const normalized = normalizeRelevance(author ?? '')
  // 空串是纯标点与纯空白归一后的形态（`-`、`- -`、`《》`…）：它们和缺席是同一件事
  if (normalized === '') return true
  return PLACEHOLDER_AUTHORS.includes(normalized)
}

/** 归一化产物的两栏 + 两枚展示串：`null` = 不构成身份（书名空/纯标点，或作者缺席/占位）。 */
export function normalizeBookIdentityParts(
  title: string, author?: string | null,
): { title: string; author: string; normalizedTitle: string; normalizedAuthor: string } | null {
  const trimmedTitle = title.trim()
  if (trimmedTitle === '') return null
  const normalizedTitle = normalizeRelevance(trimmedTitle)
  // 纯标点书名（如 `《》`）归一后为空：它不是一本书的标题
  if (normalizedTitle === '') return null
  if (isPlaceholderAuthor(author)) return null
  const trimmedAuthor = (author ?? '').trim()
  return {
    title: trimmedTitle,
    author: trimmedAuthor,
    normalizedTitle,
    normalizedAuthor: normalizeRelevance(trimmedAuthor),
  }
}