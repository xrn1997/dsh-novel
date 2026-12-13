import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must } from './fixture.js'

/** 一条能通过规范化的最小源夹具（搜索面套件共用）：只写取值判据关心的字段，其余给稳定缺省。
 *  本组四个用例曾各抄一份默认表；字段集由 `NovelSource` 与 normalize 钉，抄本会各自漂移。
 *  其他目录下的近型构造（如 reading/search-run、search-book-url-pattern）各有自己的参数化口径，未并入这里。 */
export function sourceFixture(over: Record<string, unknown> = {}): NovelSource {
  const n = normalizeSource({
    bookSourceName: 'S',
    bookSourceUrl: 'https://s.com',
    searchUrl: 'https://s.com/search?q={{key}}',
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#c@text',
    ...over,
  })
  if (!n.ok) throw new Error(`桩源应能规范化：${JSON.stringify(n.missing)}`)
  return { id: 'i', status: 'unverified', importedAt: 0, ...must(n.source, 'n 归一化后的 source') }
}
