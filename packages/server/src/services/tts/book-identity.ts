import { createHash } from 'node:crypto'
import { BOOK_IDENTITY_SCHEMA_VERSION, normalizeBookIdentityParts } from '@dsh-novel/shared/book-identity.js'
import type { BookIdentity } from '@dsh-novel/shared/wire.js'

/**
 * 跨源书身份（Node 半）：`sha256('v<schema>\u0001<归一书名>\u0001<归一作者>')`，64 位小写 hex。
 *
 * 归一化与占位判据住 `shared/book-identity.ts`（浏览器半也能引，零 Node 依赖）；`node:crypto` 只准留在
 * 本层——`shared/**` 混进 Node 内建会让浏览器 bundle 装载失败，纯度门与本文件的位置一起把这条钉住。
 *
 * 弱身份（`key: null`）仍带 trim 后的展示串：调用方可以不合并，但不该丢掉这次见到的书名/作者原文。
 */

export function identityOf(title: string, author?: string | null): BookIdentity {
  const parts = normalizeBookIdentityParts(title, author)
  if (parts === null) {
    return {
      key: null,
      title: title.trim(),
      author: (author ?? '').trim(),
      schemaVersion: BOOK_IDENTITY_SCHEMA_VERSION,
    }
  }
  const key = createHash('sha256')
    .update(`v${BOOK_IDENTITY_SCHEMA_VERSION}\u0001${parts.normalizedTitle}\u0001${parts.normalizedAuthor}`)
    .digest('hex')
  return {
    key,
    title: parts.title,
    author: parts.author,
    schemaVersion: BOOK_IDENTITY_SCHEMA_VERSION,
  }
}
