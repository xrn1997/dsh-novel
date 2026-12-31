/** 本地书文件超限——类目 local-too-large（413 PayloadTooLarge 由分类表投影，与空文件的 400 分列） */
export class LocalFileTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/** 本地产物不存在（元数据 / 章号 / 文档 / 资源查不到）——类目 not-found（404）。与导入失败分列：
 *  读一个不存在的东西不是「这次的输入不成立」。 */
export class LocalArtifactNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}
