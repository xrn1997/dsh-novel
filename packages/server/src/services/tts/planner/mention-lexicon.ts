/**
 * 角色提及的**分词与核心词表**：ICU 分词器、姓氏/称谓后缀/停用词/尾字拒绝表住这里。
 * 匹配阶段专用的角色标签、称谓与性别表就近住 `mention-match.ts` / `mention-hint.ts`；
 * 抽取算法（锚点发现、种子回扫、归并）在 `mention.ts`；本模块不含业务状态。
 */

const ZH_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' })
export const HAN_ONLY = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/u

export interface SegToken {
  text: string
  start: number
  end: number
  isHan: boolean
}

export function tokenize(text: string): SegToken[] {
  const tokens: SegToken[] = []
  for (const seg of ZH_SEGMENTER.segment(text)) {
    tokens.push({
      text: seg.segment,
      start: seg.index,
      end: seg.index + seg.segment.length,
      isHan: HAN_ONLY.test(seg.segment),
    })
  }
  return tokens
}

// ── 姓氏与称谓词表 ──────────────────────────────────────────────────────

export * from './mention-lexicon-names.js'
export * from './mention-lexicon-stopwords.js'
export * from './mention-lexicon-chars.js'
export * from './mention-lexicon-patterns.js'

// ── 归一化与停用词 ──────────────────────────────────────────────────────

/** 归一化结果的进程内 memo：同一章里同一个词元会被两遍扫描反复归一（`isStopWordName` 也走它）。
 *  纯函数、键是原文，故命中即同值；上限后整批清空（不做 LRU——这里没有「哪条更值钱」的信息）。 */

const NORMALIZE_CACHE_MAX = 4096
const normalizeCache = new Map<string, string>()

/**
 * 归一化实体名：去前后空白、包裹引号/括弧/标点与尾随括注，**不截断任何名字字**。
 * `“苏晴，”` → `苏晴`；`（林明远）` → `林明远`；`欧阳修。` → `欧阳修`。
 */
export function normalizeEntityName(raw: string): string {
  const cached = normalizeCache.get(raw)
  if (cached !== undefined) return cached
  let text = raw.trim()
  for (let round = 0; round < 4; round += 1) {
    const before = text
    text = text
      .replace(/^[（(【\u005B〔「『《〈“”"'‘’]+/u, '')
      .replace(/[）)】\]〕」』》〉“”"'‘’]+$/u, '')
      .replace(/[（(][^（）()]*[）)]$/u, '')
      .replace(/^[（(][^（）()]*[）)]/u, '')
    if (text === before) break
  }
  text = text.replace(/(?<=[\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/gu, '')
  const out = text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '').trim()
  if (normalizeCache.size >= NORMALIZE_CACHE_MAX) normalizeCache.clear()
  normalizeCache.set(raw, out)
  return out
}
