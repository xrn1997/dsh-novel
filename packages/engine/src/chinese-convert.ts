import { Converter } from 'opencc-js'

/** 繁简汉字转换策略接口 */
export interface ChineseConverter {
  t2s(text: string): string
  s2t(text: string): string
}

/** 基于 `opencc-js` 的繁简转换实现（按需惰性构建 Trie，避免启动期无谓加载词表） */
export class OpenCcChineseConverter implements ChineseConverter {
  private t2sFn: ((text: string) => string) | null = null
  private s2tFn: ((text: string) => string) | null = null

  t2s(text: string): string {
    if (text === '') return ''
    this.t2sFn ??= Converter({ from: 't', to: 'cn' })
    return this.t2sFn(text)
  }

  s2t(text: string): string {
    if (text === '') return ''
    this.s2tFn ??= Converter({ from: 'cn', to: 't' })
    return this.s2tFn(text)
  }
}

export const defaultChineseConverter: ChineseConverter = new OpenCcChineseConverter()
