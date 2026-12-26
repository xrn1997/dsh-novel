import { EpubHrefError, rejectBook } from '@dsh-novel/epub/errors.js'
import type { EpubHref } from './package-shared.js'

// ── 归档内的 href 解析 ────────────────────────────────────────────────────────────

/**
 * 从书内某份文档的位置解释一个 href。**这是归档内寻址的唯一口**（manifest href、nav/NCX 目标、encryption.xml
 * 的 URI 都走它）。
 * 与 ZIP 条目名闸门的分工：条目名没有「相对于谁」的语境，越出归档根就是攻击；href 有文档目录，`../Images/x.png`
 * 是合法引用，**只有逃出书根才拒**。两者规则不能互相套用。
 * 解析顺序按 URI 规则：先切 fragment 与查询串，再**解一次**百分号（`%2520` 解成字面 `%20`，不二次解码），
 * 最后按目录栈归一（`.` 丢掉，`..` 退一层）。不支持的 scheme、绝对路径、解码后的 NUL / 反斜杠都拒；失败带 `fromPath`。
 */
export function resolveEpubHref(fromPath: string, href: string): EpubHref {
  const raw = href.trim()
  if (raw === '') hrefFail(fromPath, `书内链接是空 href：${JSON.stringify(href)}`)
  const hash = raw.indexOf('#')
  const beforeFragment = hash < 0 ? raw : raw.slice(0, hash)
  const rawFragment = hash < 0 ? null : raw.slice(hash + 1)
  const query = beforeFragment.indexOf('?') // 查询串不参与归档寻址（href 指向的是 ZIP 条目）
  const rawPath = query < 0 ? beforeFragment : beforeFragment.slice(0, query)
  const fragment = rawFragment === null || rawFragment === '' ? null : decodeHrefPart(rawFragment, raw, fromPath)
  if (rawPath === '') return { path: fromPath, fragment } // 只有 fragment：目标就是文档自己

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath))
    hrefFail(fromPath, `书内链接用了不支持的 scheme（书外资源不寻址）：${raw}`)
  if (rawPath.startsWith('/')) hrefFail(fromPath, `书内链接是绝对路径（只认相对引用）：${raw}`)

  const stack = fromPath === '' ? [] : fromPath.split('/').slice(0, -1) // 文档所在目录
  for (const segment of decodeHrefPart(rawPath, raw, fromPath).split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length === 0) hrefFail(fromPath, `书内链接越出书根（\`..\` 没有上一层可退）：${raw}`)
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  if (stack.length === 0) hrefFail(fromPath, `书内链接归一后为空：${raw}`)
  return { path: stack.join('/'), fragment }
}

/**
 * 路径失败的点名一律带上**出处文档**（与预算的 `what` 同口径）：基准为空时基准就是归档根，按归档根解析的两处
 * （container.xml 的 rootfile、encryption.xml 的 URI）由调用方经 `rootRelativeHref` 补上文档名。
 * 交出去的是 `EpubHrefError`（引用级），不是书级异常：包层一条声明解不开与正文层一条链接解不开主语不同，各按各的半径接。
 */
function hrefFail(fromPath: string, message: string): never {
  throw new EpubHrefError(fromPath === '' ? message : `${fromPath}：${message}`)
}

/**
 * 在**按归档根解析**的语境里解释 href（OCF 容器与加密清单的 URI）：基准是归档根，出处文档是调用方——报错点名读者
 * 能去翻的那份文件。包文档指不到 OPF / 加密清单指不到东西是整本书读不出，按书级收口。
 */
export function rootRelativeHref(documentPath: string, href: string): string {
  try {
    return resolveEpubHref('', href).path
  } catch (e) {
    if (e instanceof EpubHrefError) rejectBook(`${documentPath}：${e.message}`)
    throw e
  }
}

/**
 * 包层解释一条 href：解不开就是**这本书的结构声明**读不出，按书级收口。`resolveEpubHref` 交回的是引用级失败
 * （主语是那条引用），而包层三条路（manifest href、nav/NCX 条目目标）的主语是声明本身——在册待裁把这暂留书级
 * （`ADR-0061`/`ADR-0063`）。这一处收口否则引用级异常会穿过门面变成 500，把读者的书说成服务端坏了。
 */
export function packageHref(fromPath: string, href: string): EpubHref {
  try {
    return resolveEpubHref(fromPath, href)
  } catch (e) {
    if (e instanceof EpubHrefError) rejectBook(e.message)
    throw e
  }
}

/** 百分号解码一次 + 解码后的名字闸门（NUL / 反斜杠会造成同一名字的两种解释） */
function decodeHrefPart(part: string, whole: string, fromPath: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(part)
  } catch {
    hrefFail(fromPath, `书内链接的百分号序列不合法：${whole}`)
  }
  if (decoded.includes('\0')) hrefFail(fromPath, `书内链接解码后含 NUL：${whole}`)
  if (decoded.includes('\\')) hrefFail(fromPath, `书内链接含反斜杠（同一份书内会出现两棵目录树）：${whole}`)
  return decoded
}
