import { describe, expect, it } from 'vitest'
import {
  BOOK_IDENTITY_SCHEMA_VERSION,
  isPlaceholderAuthor,
  normalizeBookIdentityParts,
} from '@dsh-novel/shared/book-identity.js'

/**
 * 书身份归一化（共享叶子，零 Node 依赖）：只调 `shared/relevance.ts` 的 `normalizeRelevance`，
 * 不另写第二份装饰字符表——两处各写一份，「同一本」就会在搜索面与图谱面分叉。
 *
 * 这一层管「能不能构成身份」：书名空/纯标点、作者缺席/占位 → null（弱身份，退回条目身份）；
 * 哈希在 Node 半（`services/tts/book-identity.ts`），本文件不许出现 `node:*`。
 */

describe('normalizeRelevance 口径下的书名归一', () => {
  it('书名号与首尾空白不进规范化键：装饰写法与裸写法同键', () => {
    const a = normalizeBookIdentityParts('《万古第一废材》', '鬼谷仙师')
    const b = normalizeBookIdentityParts('万古第一废材', '  鬼谷仙师 ')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a?.normalizedTitle).toBe(b?.normalizedTitle)
    expect(a?.normalizedAuthor).toBe(b?.normalizedAuthor)
    expect(a?.normalizedTitle).toBe('万古第一废材')
    expect(a?.normalizedAuthor).toBe('鬼谷仙师')
  })

  it('全角空格与全半角标点由 normalizeRelevance 吃平', () => {
    const a = normalizeBookIdentityParts('万古第一废材', '鬼谷仙师')
    const b = normalizeBookIdentityParts(' 万古第一废材\u3000', '\u3000鬼谷仙师\u3000')
    expect(a?.normalizedTitle).toBe(b?.normalizedTitle)
    expect(a?.normalizedAuthor).toBe(b?.normalizedAuthor)
  })

  it('返回原样 trim 后的展示串（书名号保留，展示与键是两栏）', () => {
    const parts = normalizeBookIdentityParts('  《万古第一废材》  ', ' 鬼谷仙师 ')
    expect(parts).toEqual({
      title: '《万古第一废材》',
      author: '鬼谷仙师',
      normalizedTitle: '万古第一废材',
      normalizedAuthor: '鬼谷仙师',
    })
  })

  it('schema 版本是常量单点（改归一公式必须同时抬版本）', () => {
    expect(BOOK_IDENTITY_SCHEMA_VERSION).toBe(1)
  })
})

describe('占位作者：弱身份的唯一判据', () => {
  it('名单内的中英文占位词一律命中', () => {
    for (const author of ['佚名', '未知', '作者', '无', 'N/A', 'unknown', 'anonymous', 'none', 'UNKNOWN']) {
      expect(isPlaceholderAuthor(author), `占位作者：${author}`).toBe(true)
    }
  })

  it('纯标点与空白经归一后成空串，同样命中', () => {
    for (const author of ['-', '- -', '——', '  ', '\u3000']) {
      expect(isPlaceholderAuthor(author), `纯标点作者：${JSON.stringify(author)}`).toBe(true)
    }
  })

  it('缺席（null / undefined / 空串）是占位', () => {
    expect(isPlaceholderAuthor(null)).toBe(true)
    expect(isPlaceholderAuthor(undefined)).toBe(true)
    expect(isPlaceholderAuthor('')).toBe(true)
  })

  it('真作者名不误杀（含与占位词同前缀的真名）', () => {
    for (const author of ['鬼谷仙师', '张三', 'unknown_writer', '无名的猫', '作者小明']) {
      expect(isPlaceholderAuthor(author), `真作者：${author}`).toBe(false)
    }
  })
})

describe('normalizeBookIdentityParts：不构成身份的四条路一律 null', () => {
  it('占位作者（含纯标点、空串、null、undefined）', () => {
    for (const author of ['佚名', '未知', '作者', '无', '-', 'N/A', 'unknown', '', null, undefined]) {
      expect(normalizeBookIdentityParts('万古第一废材', author), `作者=${String(author)}`).toBeNull()
    }
  })

  it('缺作者与空书名同罪：身份要两栏都在', () => {
    expect(normalizeBookIdentityParts('万古第一废材')).toBeNull()
    expect(normalizeBookIdentityParts('万古第一废材', '   ')).toBeNull()
  })

  it('空书名或纯标点书名', () => {
    expect(normalizeBookIdentityParts('', '鬼谷仙师')).toBeNull()
    expect(normalizeBookIdentityParts('   ', '鬼谷仙师')).toBeNull()
    expect(normalizeBookIdentityParts('《》', '鬼谷仙师')).toBeNull()
    expect(normalizeBookIdentityParts('—— ……', '鬼谷仙师')).toBeNull()
  })
})
