/** API 传输层的共享机械：query/路径取值、二进制流回包、书架与登录态写口的小路由、405/404 措辞。
 *  从 `dispatch.ts` 抽出（单文件行数上限约束）；全部只依赖 `wire.ts` 与门面类型，不持有路由表。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { SVG_MEDIA_TYPE } from '@dsh-novel/epub/resources.js'
import { readBodies } from '@dsh-novel/shared/body-readers.js'
import { isTtsMode, NOVEL_API_PREFIX, PARAMS } from '@dsh-novel/shared/wire.js'
import type { AuthSavedReceipt, RunLoginReceipt, TtsMode } from '@dsh-novel/shared/wire.js'
import { log } from '../services/http/log.js'
import { BookNotOnShelfError } from '../services/http/errors.js'
import type { ShelfOps } from '../services/reading/shelf-ops.js'
import type { SourcesDomain } from '../services/reading/sources-domain.js'
import { ApiError, readJsonBody, writeOk } from './wire.js'

/** 「书不在架上」文案单点（shelfPut 的更新形态共用这一句） */
const NOT_ON_SHELF = '书不在架上，先带 title 调用加入'

/** 书不在架（`BookNotOnShelfError`）→ 400 与可行动文案；三种更新形态共用，服务层不带 HTTP 措辞。 */
export function shelfUpdate<T>(apply: () => T): T {
  try {
    return apply()
  } catch (e) {
    if (e instanceof BookNotOnShelfError) throw new ApiError(NOT_ON_SHELF, 400, 'BadRequest')
    throw e
  }
}

/** 路径段百分号解码：非法编码（decodeURIComponent 抛 URIError）→ 400；不要归到 'other'，那会变 500 */
export function decodeSegKey(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new ApiError('路径含非法百分号编码', 400, 'BadRequest')
  }
}

/** book/toc/chapter 共用：sourceId 与 url 必填（参数名归 wire 契约 PARAMS） */
export function requireSourceUrl(url: URL): { sourceId: string; url: string } {
  const sourceId = requireQuery(url, PARAMS.sourceId)
  const bookUrl = requireQuery(url, PARAMS.url)
  return { sourceId, url: bookUrl }
}

/** 章计划的模式 query：缺席 = 门面缺省；在场但不在枚举里 → 400（不替调用方猜一档）。 */
export function ttsModeOf(raw: string | null): TtsMode | undefined {
  if (raw === null || raw === '') return undefined
  if (isTtsMode(raw)) return raw
  throw new ApiError(`非法 query 参数 ${PARAMS.mode}（需 single / multi / expressive）`, 400, 'BadRequest')
}

/** 必填 query 的唯一尺与措辞：trim 后非空才算在场，缺席点名缺哪一个。 */
export function requireQuery(url: URL, name: string): string {
  const v = url.searchParams.get(name)?.trim() ?? ''
  if (v === '') throw new ApiError(`缺 query 参数 ${name}`, 400, 'BadRequest')
  return v
}

/** `:` 段取值：表内每模式只有一个 `:` 段、匹配器按段数判等，首项必在界内；判空只让编译器跟上，落空 = 匹配器契约已破（404 家族）。 */
export function paramOf(params: readonly string[]): string {
  const [only] = params
  if (only === undefined) throw new ApiError('路径参数缺失', 404, 'NotFound')
  return only
}

/**
 * 二进制响应头（安全口径单点）：MIME 用已验证事实、禁嗅探、同源 CORP、私有缓存。本地 SVG 额外附强 CSP：
 * 书内 SVG 按不可信文档对待，`sandbox` 连带禁脚本/表单/插件。
 * `accept-ranges: none` 把「不支持分段」写成明话；将来补 Range 改这一处与读流器。
 * 原件仅允许作为附件下载，禁用缓存与活动内容。
 */
export function resourceHeaders(mediaType: string, bytes: number): Record<string, string> {
  return {
    'content-type': mediaType,
    'content-length': String(bytes),
    'accept-ranges': 'none',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, max-age=3600',
    ...(mediaType === SVG_MEDIA_TYPE ? { 'content-security-policy': "default-src 'none'; sandbox" } : {}),
  }
}

/** 二进制传输机械（本地资源与合成音频共用）：调用方已拿到资源并在发头前抛过 404。断连即销毁流，
 *  流出错即断连（头已发补不了信封，但错误必须留痕）。挂监听后立刻补查断连：await 期间客户端可能已走，
 *  FileHandle 没人销毁会挂到 GC，Node 当未捕获错误抛。 */
export function pipeBinary(
  res: ServerResponse,
  resource: { mediaType: string; bytes: number; stream: Readable; fileName?: string },
  label: string,
): void {
  const headers = resourceHeaders(resource.mediaType, resource.bytes)
  if (resource.fileName !== undefined) {
    headers['content-disposition'] =
      `attachment; filename*=UTF-8''${encodeURIComponent(resource.fileName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`
    headers['cache-control'] = 'private, no-store'
    headers['content-security-policy'] = "default-src 'none'; sandbox"
  }
  res.writeHead(200, headers)
  const { stream } = resource
  res.on('close', () => stream.destroy())
  if (res.destroyed) stream.destroy()
  stream.on('error', (e: unknown) => {
    log.error(`${label}流出错（响应头已发，只能断连）:`, e)
    res.destroy()
  })
  res.on('error', (e: unknown) => {
    log.error(`${label}响应出错:`, e)
    stream.destroy()
  })
  stream.pipe(res)
}

/** 按共享读口判定的动词调用门面，存在性与值域由门面校验。 */
export async function shelfPut(
  service: Pick<ShelfOps, 'add' | 'patch' | 'saveProgress' | 'saveListen'>,
  bookKey: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req)
  if (body === null) throw new ApiError('body 需为 JSON 对象', 400, 'BadRequest')
  const fields = readBodies.shelfPut(body)
  switch (fields.kind) {
    case 'add':
      return writeOk(res, service.add(bookKey, fields.meta))
    case 'patch':
      return writeOk(
        res,
        shelfUpdate(() => service.patch(bookKey, fields.patch)),
      )
    case 'progress':
      return writeOk(
        res,
        shelfUpdate(() => service.saveProgress(bookKey, fields.progress.chapterIndex, fields.progress.offsetRatio)),
      )
    case 'listen':
      return writeOk(
        res,
        shelfUpdate(() => service.saveListen(bookKey, fields.listen)),
      )
  }
}

/** auth 路由：run-login 交门面 `login` 后只翻 outcome（loginUrl 判别在门内）；loginAction 按按钮名跑动作；
 *  否则 cookie / loginInfo 录入。body 形状分派先于存在性（未知源 + 垃圾 body 报 400），body 读取也先于存在性
 *  （未知源 + 超大 body 报 413）。 */
export async function authRoute(
  service: Pick<SourcesDomain, 'login' | 'runLoginAction' | 'saveAuth' | 'saveLoginInfo'>,
  id: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req)
  const want = readBodies.auth(body)

  if (want.mode === 'run-login') {
    const out = await service.login(id) // 源不存在 → SourceNotFoundError（writeError 经 classify 映射 404）
    if (out.kind === 'manual') {
      // URL 形态：不执行，回传给 UI 开新 tab + cookie 录入（不注入 WebView）
      writeOk(res, { mode: 'manual', loginUrl: out.loginUrl } satisfies RunLoginReceipt)
      return
    }
    if (out.kind === 'no-login-url') throw new ApiError('该源未声明 loginUrl', 400, 'BadRequest')
    if (out.kind === 'empty-output')
      throw new ApiError('loginUrl 未产出 cookie（脚本未 return 或为空）——登录未生效，未写入登录态', 422, 'LoginFailed')
    writeOk(res, { auth: true } satisfies AuthSavedReceipt) // authed：JS 执行且产出登录态（已落盘）
    return
  }

  if (want.mode === 'login-action') {
    writeOk(res, await service.runLoginAction(id, want.name))
    return
  }

  if (want.mode === 'login-info') {
    await service.saveLoginInfo(id, want.loginInfo)
    writeOk(res, { auth: true } satisfies AuthSavedReceipt)
    return
  }

  // cookie 录入归门面动词（acquiredAt 盖章在门面——dispatch 不再手拼 SourceAuth）
  await service.saveAuth(id, want.cookies, want.headers, want.loginInfo)
  writeOk(res, { auth: true } satisfies AuthSavedReceipt)
}

/** 405 唯一措辞：路径认得、方法不对。路径拼上前缀，调用方拿到可直接照改的完整路径
 *  （health 的空 path 拼出 `/novel-api` 自己）。 */
export function methodMismatchError(method: string, expected: string, path: string): ApiError {
  const at = path === '' ? NOVEL_API_PREFIX : `${NOVEL_API_PREFIX}/${path}`
  return new ApiError(`方法不允许: ${method}（${at} 需 ${expected}）`, 405, 'MethodNotAllowed')
}

/** 404 唯一措辞：匹配器没认出的路径都由这句承接；`tests/server/api/routes.test.ts` 以「未知路由」前缀为落点判据，别处不再写。 */
export function unknownRoute(method: string, segs: string[]): ApiError {
  return new ApiError(`未知路由: ${method} ${NOVEL_API_PREFIX}/${segs.join('/')}`, 404, 'NotFound')
}
