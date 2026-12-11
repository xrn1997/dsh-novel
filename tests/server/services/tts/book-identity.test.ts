import { describe, expect, it } from 'vitest'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import { BOOK_IDENTITY_SCHEMA_VERSION } from '@dsh-novel/shared/book-identity.js'

/**
 * 跨源书身份（Node 半）：`key = sha256(v<schema>\u0001<归一书名>\u0001<归一作者>)`。
 *
 * 两条读数各自钉死一件事：**同书同键**（装饰写法不制造第二个身份）与**同名不同作者不同键**
 * （重名书大量存在，作者不同就是两本）。占位作者一律弱身份 `key: null`——拿「佚名」去跨源合并
 * 会把一批互不相干的书焊成一本，比不合并坏得多。
 */

const KEY = /^[0-9a-f]{64}$/

describe('identityOf：强身份', () => {
  it('不同来源的装饰写法与空白产出同一枚 64 位 hex key', () => {
    const a = identityOf('《万古第一废材》', '鬼谷仙师')
    const b = identityOf('万古第一废材', '  鬼谷仙师\u3000')
    expect(a.key).toMatch(KEY)
    expect(b.key).toBe(a.key)
    expect(a.schemaVersion).toBe(BOOK_IDENTITY_SCHEMA_VERSION)
  })

  it('展示串保留 trim 前的书名号写法（键与展示是两栏）', () => {
    const id = identityOf('  万古第一废材  ', ' 鬼谷仙师 ')
    expect(id.title).toBe('万古第一废材')
    expect(id.author).toBe('鬼谷仙师')
    expect(id.key).toMatch(KEY)
  })

  it('同书名不同作者 → 不同 key（防同名不同书撞车）', () => {
    const zhang = identityOf('万古第一废材', '张三')
    const li = identityOf('万古第一废材', '李四')
    expect(zhang.key).toMatch(KEY)
    expect(li.key).toMatch(KEY)
    expect(zhang.key).not.toBe(li.key)
  })

  it('不同书名同一作者 → 不同 key', () => {
    expect(identityOf('万古第一废材', '鬼谷仙师').key).not.toBe(identityOf('万古第二废材', '鬼谷仙师').key)
  })

  it('确定性：同参数多次调用恒等（身份不许随进程/时间漂）', () => {
    const a = identityOf('万古第一废材', '鬼谷仙师')
    const b = identityOf('万古第一废材', '鬼谷仙师')
    expect(b).toEqual(a)
  })
})

describe('identityOf：弱身份', () => {
  it('占位作者 → key 严格为 null，title / author 仍是 trim 后的展示串', () => {
    for (const author of ['佚名', '未知', '作者', '无', '-', 'N/A', 'unknown', '', null, undefined]) {
      const id = identityOf(' 《万古第一废材》 ', author)
      expect(id.key, `作者=${String(author)}`).toBeNull()
      expect(id.title).toBe('《万古第一废材》')
      expect(id.author).toBe((author ?? '').trim())
      expect(id.schemaVersion).toBe(BOOK_IDENTITY_SCHEMA_VERSION)
    }
  })

  it('空书名/纯标点书名 → key 为 null，仍带 schemaVersion', () => {
    expect(identityOf('', '鬼谷仙师')).toEqual({
      key: null,
      title: '',
      author: '鬼谷仙师',
      schemaVersion: BOOK_IDENTITY_SCHEMA_VERSION,
    })
    expect(identityOf('《》', '鬼谷仙师').key).toBeNull()
  })
})
