import type { ContentTag } from './wire.js'

/** 行内短语级内容标签：行内排版、不占独立纵向块带。
 *  文档导入分段、正文渲染器的链接内容判定、阅读几何的可见块筛选共用此集合。 */
export const PHRASING_TAGS: ReadonlySet<ContentTag> = new Set(['span', 'strong', 'em', 'code', 'sup', 'sub'])
