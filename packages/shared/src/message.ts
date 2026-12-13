/**
 * 错误消息的**显示首行**：数据层（`services/sources/failure.ts` 的回执）保留完整 message，
 * 界面与横幅按需截到第一行；不要在数据层提前 `slice`，那会把段级定位与脚本堆栈丢掉。
 */
export function firstLineOf(message: string): string {
  const at = message.search(/[\r\n]/)
  return at < 0 ? message : message.slice(0, at)
}
