import { HMAP_OPS } from './js-sandbox-host-call.js'
import { asyncBridgeSource, asyncMountSource } from './js-protocol.js'
import { elemWrapperSource } from './host-surface-elem.js'
import { pkgWrapperSource } from './host-surface-pkg.js'
import { scriptGlobals, scriptGlobalOf, scriptKeyOf } from './script-surface.js'

const SIMPLE_GLOBALS = scriptGlobals()
  .map((g) => `  g.${g.name} = d.${g.key}`)
  .join('\n')

const BOOK_KEY = scriptKeyOf('book')
const CHAPTER_KEY = scriptKeyOf('chapter')
const SOURCE_KEY = scriptKeyOf('source')
const SOURCE_NAME_KEY = scriptKeyOf('sourceName')
const SOURCE_COMMENT_KEY = scriptKeyOf('sourceComment')
const SOURCE_LOGIN_URL_KEY = scriptKeyOf('sourceLoginUrl')
const BOOK_GLOBAL = scriptGlobalOf('book')
const CHAPTER_GLOBAL = scriptGlobalOf('chapter')
const SOURCE_GLOBAL = scriptGlobalOf('source')

/**
 * 沙箱引导脚本（在 vm 上下文内执行一次）。
 *
 * `book` / `chapter` 的全局只在这里物化一次：在本串之外补一句裸赋值会把 `mkHostObj` 给它们装的宿主方法面
 * 覆盖成普通对象（`tests/engine/js-sandbox.test.ts` 钉住）。
 *
 * 逃逸防御：宿主绝不把函数/对象直接交给用户代码——唯一入口 `__host_call__` 被本闭包捕获后即从全局锁死；
 * `java`/`console` 全是 vm realm 包装函数，双向 JSON 序列化，宿主错误只取 `.message` 后以本 realm 的 Error
 * 重抛，故沿 `.constructor` 或错误对象都够不到宿主 realm。V8 会把 CallSite 交给 `Error.prepareStackTrace`，
 * worker 的 CJS 宿主帧可经 `getThis()` 取到 `require`，故该属性必须锁死。vm 不是 OS 级安全沙箱（`ADR-0004`）。
 */
export const BOOTSTRAP = `;(function (g) {
  'use strict'
  const call = g.__host_call__
  const d = JSON.parse(g.__init__)
  const hide = function (k) {
    try { delete g[k] } catch (e) {}
    try { Object.defineProperty(g, k, { value: 0, writable: false, configurable: false }) } catch (e) {}
  }
  hide('__host_call__')
  hide('__init__')
  // 沙箱 realm 的 Promise 打标：宿主侧的 unhandledRejection 防线靠它区分「脚本自建的悬空 promise」
  // 与「宿主/别的插件的真错误」。打在 Promise.prototype 上，异步函数用的 intrinsic %Promise%
  // 一样继承这个标（给构造器打标会漏掉 async 函数创建的那些）。不可写不可配置；用户代码即使
  // 拿到这个 symbol，也只能给自己的 promise 打标，碰不到宿主的对象。
  // key 与 rejection-guard.ts 的 SANDBOX_REALM_MARK 必须同一个串（本串是模板，不能 import）——
  // tests/engine/unhandled-guard.test.ts 直接读本文件源码钉住两处一致。
  try {
    Object.defineProperty(Promise.prototype, Symbol.for('dsh-novel.sandbox-realm'), {
      value: true, writable: false, configurable: false,
    })
  } catch (e) {}
  // V8 格式化错误栈时会回调 realm 里的 Error.prepareStackTrace，并把 CallSite 交给它；CallSite
  // 的 getThis()/getFunction() 能取到**宿主帧**的 this/函数——worker 的 CJS 宿主帧可据此
  // 直达 require。锁成不可写、不可配置，用户脚本改不掉；默认格式化仍给出
  // 字符串栈。vm 仍是纵深防御层，不是 OS 级安全沙箱。
  try {
    Object.defineProperty(Error, 'prepareStackTrace', { value: undefined, writable: false, configurable: false })
  } catch (e) {}
  // JSON.parse 对象幂等 wrap（两形态共存的兼容口径）：对象直传 JSON.parse 会被 ToString 成
  // "[object Object]" → SyntaxError → 目录全灭（JSON 页 result 按已解析对象绑定、而 init 脚本又写
  // JSON.parse(result)）。对已解析对象先 stringify 回原文再 parse（parse 的逆，深拷贝幂等），
  // 字符串/标量走原生不变。
  const nativeJsonParse = JSON.parse
  const nativeJsonStringify = JSON.stringify
  const parseJson = nativeJsonParse
  JSON.parse = function (text, reviver) {
    // 仅对无自定义字符串化的纯对象/数组做 JSON.stringify 幂等兜底；携带自定义 toString() 的
    // String 包装对象（mkElem）、Java 字符串/响应/Map 宿主对象透传原生 JSON.parse（走其 toString()）。
    var plain = typeof text === 'object' && text !== null
      && !(text instanceof String)
      && text.__host === undefined
      && (Array.isArray(text) || text.toString === Object.prototype.toString || typeof text.toString !== 'function')
    return nativeJsonParse.call(this, plain ? nativeJsonStringify(text) : text, reviver)
  }
  const ser = function (a) { return nativeJsonStringify(a) }
  const msg = function (e) { return (e && e.message) ? String(e.message) : String(e) }
  // 宿主对象物化器：跨 JSON 桥只传 __host 描述符，方法壳在这里统一包。
  // 判别字段与 packages/engine/src/host-object.ts 同步；BOOTSTRAP 是模板字符串，不能 import。
  const utf8Bytes = function (s) {
    var out = []
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i)
      // 代理对按码点编成 4 字节（逐 UTF-16 单元编会得到 CESU-8，emoji 字节与 UTF-8 不一致）
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var d = s.charCodeAt(i + 1)
        if (d >= 0xdc00 && d <= 0xdfff) {
          var cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00)
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
          i++
          continue
        }
      }
      if (c < 0x80) out.push(c)
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return out
  }
  const materialize = function (v) {
    if (v === null || typeof v !== 'object' || v.__host === undefined) return v
    if (v.__host === 'map') {
      const entries = v.entries || {}
      const ci = v.caseInsensitive === true || v.liveHeaderMap === true
      const findKey = function (k) {
        k = String(k)
        if (Object.prototype.hasOwnProperty.call(entries, k)) return k
        if (ci) {
          var low = k.toLowerCase()
          for (var ek in entries) {
            if (Object.prototype.hasOwnProperty.call(entries, ek) && ek.toLowerCase() === low) return ek
          }
        }
        return null
      }
      const m = {
        get: function (k) {
          var hit = findKey(k)
          return hit !== null ? entries[hit] : null
        },
        put: function (k, val) { entries[String(k)] = String(val); return val },
        size: function () { return Object.keys(entries).length },
        containsKey: function (k) { return findKey(k) !== null },
        keySet: function () { return Object.keys(entries) },
        entrySet: function () {
          return Object.keys(entries).map(function (k) { return { key: k, value: entries[k] } })
        },
        toString: function () { return JSON.stringify(entries) },
        // Map 作 java.post/connect 的头参数时经 JSON 桥交给宿主；没有 toJSON 时方法全是函数，
        // JSON.stringify 得到空对象——脚本意图被静默丢掉（源会拿空头去请求）。
        toJSON: function () { return entries },
      }
      // URL 选项 js 的 java.headerMap：put/remove 必须落回宿主侧（沙箱里的 entries 只是本地镜像），
      // 否则脚本改了头、真正出站看不到。写口是 __hmap.*（与 __elem./__pkg. 同族内部桥，不进协议表）。
      if (v.liveHeaderMap === true) {
        // 与宿主侧合并同一条大小写不敏感口径：HTTP 头名不分大小写，镜像里不许并存 Cookie/cookie 两格。
        var sameKeys = function (k) {
          var out = []
          for (var ek in entries) if (ek.toLowerCase() === k.toLowerCase()) out.push(ek)
          return out
        }
        // 旧值以 String 对象交给脚本（新键为 null）。显式 String(old) 可取回原串，末句 put
        // 本身却不会冒充改址用的字符串标量。不能按旧值内容猜，Referer 本来就可能是完整 URL。
        m.put = function (k, val) {
          k = String(k); val = String(val)
          var old = null
          var same = sameKeys(k)
          for (var i = 0; i < same.length; i++) { if (old === null) old = entries[same[i]]; delete entries[same[i]] }
          entries[k] = val
          callHost(${JSON.stringify(HMAP_OPS.put)}, ser([k, val]))
          return old === null ? null : new String(old)
        }
        m.remove = function (k) {
          k = String(k)
          var same = sameKeys(k)
          for (var i = 0; i < same.length; i++) delete entries[same[i]]
          callHost(${JSON.stringify(HMAP_OPS.remove)}, ser([k]))
        }
      }
      return new Proxy(m, {
        get: function (t, p) {
          if (typeof p === 'string' && !(p in t)) {
            var hit = findKey(p)
            if (hit !== null) return entries[hit]
          }
          return t[p]
        },
      })
    }
    if (v.__host === 'response') {
      const headers = v.headers || {}
      const lower = {}
      for (const k of Object.keys(headers)) lower[String(k).toLowerCase()] = headers[k]
      const headersMap = function () { return materialize({ __host: 'map', entries: lower, caseInsensitive: true }) }
      return {
        __host: 'response',
        __data: {
          url: v.url, statusCode: v.statusCode, headers: lower, body: v.body,
          contentType: v.contentType || '', charset: v.charset || '', cookies: v.cookies || {},
        },
        statusCode: function () { return v.statusCode },
        code: function () { return v.statusCode },
        statusMessage: function () { return v.statusMessage || '' },
        header: function (n) { const k = String(n).toLowerCase(); return lower[k] === undefined ? '' : lower[k] },
        headers: function (n) {
          if (arguments.length === 0) return headersMap()
          const k = String(n).toLowerCase()
          return lower[k] === undefined ? [] : [lower[k]]
        },
        body: function () { return v.body },
        bodyAsBytes: function () { return utf8Bytes(String(v.body)) },
        charset: function () { return v.charset || '' },
        contentType: function () { return v.contentType || '' },
        url: function () { return v.url },
        cookies: function () { return materialize({ __host: 'map', entries: v.cookies || {} }) },
        toString: function () { return v.body },
      }
    }
    return v
  }
  // 宿主错误必须在**本 realm** 换成 Error 再交给脚本：宿主 Error 的 constructor.constructor
  // 是宿主 Function，脚本一旦 catch 到就能拿回 process/require（node vm 实测）。所有直接
  // call 的桥都必须走这里，不能只包 invoke —— AES/Java 类桥是直调。
  const callHost = function (name, payload) {
    try { return call(name, payload) } catch (e) { throw new Error(msg(e)) }
  }
  const invoke = function (name, a) {
    return callHost(name, ser(a))
  }
  const sync = function (name) {
    return function () { return materialize(parseJson(invoke(name, [].slice.call(arguments)))) }
  }
${asyncBridgeSource()}
${elemWrapperSource()}
${pkgWrapperSource()}
  const log = function (kind) {
    return function () {
      try { call(kind, ser([].slice.call(arguments))) } catch (e) {}
    }
  }
  // async 行的挂载行由协议表生成（js-protocol.asyncMountSource）——新增异步方法只该动表；
  // 不要手写挂载列表，那会把「挂上了没有」交给记性。
  g.java = {
${asyncMountSource()}
    log: log('console.log'),
    toast: function(){}, longToast: function(){}, copyText: function(){},
    startBrowser: function(){}, open: function(){}, openUrl: function(){},
    // createSymmetricCrypto：支持 AES/DES/DESede 加解密与 setIv 链式调用，key/iv 原样透传（支持 string 与 byte[]）
    createSymmetricCrypto: function (transformation, key, iv) {
      var curTrans = (transformation === undefined || transformation === null) ? 'AES/CBC/PKCS5Padding' : String(transformation)
      var curIv = (iv === undefined || iv === null) ? null : iv
      var api = {
        setIv: function (nextIv) {
          curIv = (nextIv === undefined || nextIv === null) ? null : nextIv
          return api
        },
        decryptStr: function (data) {
          return JSON.parse(callHost('aesBase64DecodeToString', ser([data, key, curTrans, curIv])))
        },
        decrypt: function (data) {
          return JSON.parse(callHost('aesDecryptToBytes', ser([data, key, curTrans, curIv])))
        },
        decryptBase64: function (data) {
          return JSON.parse(callHost('aesDecryptBase64ToBytes', ser([String(data), key, curTrans, curIv])))
        },
        decryptHex: function (data) {
          return JSON.parse(callHost('aesDecryptHexToBytes', ser([String(data), key, curTrans, curIv])))
        },
        encrypt: function (data, charset) {
          return JSON.parse(callHost('aesEncryptToBytes', ser([data, key, curTrans, curIv, charset])))
        },
        encryptBase64: function (data, charset) {
          return JSON.parse(callHost('aesEncryptBase64', ser([data, key, curTrans, curIv, charset])))
        },
        encryptHex: function (data) {
          return JSON.parse(callHost('aesEncryptHex', ser([data, key, curTrans, curIv])))
        },
        encryptStr: function (data) {
          return JSON.parse(callHost('aesEncryptStr', ser([data, key, curTrans, curIv])))
        },
      }
      return api
    },
  }
  // 同步方法名单从协议表派生（js-protocol.SANDBOX_MOUNTS，经 __init__ 注入）——
  // 加一个 java 方法只改表一行（async 行另带 bridge），此处零改动；async 行不走 sync()，不在名单内
  d.mounts.javaSync.forEach(function (n) { g.java[n] = sync(n) })
  // java.get 双形态：单参 = 源变量 getter（同步名单）；双参 = HTTP GET（脚本侧 Connection.Response
  // 形状）。按**实参个数**分派：
  // java.get(url, undefined) 仍是双参 HTTP，按值判会把显式空头误当变量 getter。
  // HTTP 形态走同步 worker，主线程先抛哨兵换道——与 ajax/downloadFile 同一套同步桥。
  const getVar = g.java.get
  g.java.get = function (key, headers) {
    if (arguments.length <= 1) return getVar(key)
    return getHttp.apply(null, arguments)
  }
  g.java.ruleUrl = d.ruleUrl || d.baseUrl || ''
  // URL 选项 js 钩子的两个宿主绑定（Legado UrlOption.js 口径）：java.url 是当前请求地址、
  // java.headerMap 是可变请求头表。只在钩子求值时注入；普通求值里 java.url 不是编出来的近似值。
  if (d.requestUrl !== null && d.requestUrl !== undefined && d.requestUrl !== '') g.java.url = d.requestUrl
  if (d.requestHeaders !== null && d.requestHeaders !== undefined) {
    g.java.headerMap = materialize({ __host: 'map', entries: d.requestHeaders, liveHeaderMap: true })
  }
  // Packages.java.util.UUID.randomUUID（Packages 互操作面；输入脚本有用它生成请求 id 的形态）
  g.Packages.java.util.UUID = { randomUUID: function () { return g.java.randomUUID() } }
  // getElements/getElement 返回值包成元素包装对象（.attr/.select/.toArray 可用）——
  // 宿主侧仍按 {html,text} JSON 序列化，包装在沙箱内完成
  ;['getElements', 'getElement'].forEach(function (n) {
    const rawFn = g.java[n]
    if (typeof rawFn !== 'function') return
    g.java[n] = function () {
      const r = rawFn.apply(null, arguments)
      if (r === null || r === undefined) return null
      if (Array.isArray(r)) return wrapElems(r.map(function (o) { return String(o && o.html !== undefined ? o.html : o) }))
      return mkElem(String(r && r.html !== undefined ? r.html : r))
    }
  })
  // java.getStringList 返回的是**宿主 ArrayList** 形状：脚本会在结果上直接调 .size()/.get(i)/.isEmpty()
  // （现库正文脚本 r=java.getStringList(...); if(r.size()...) 的真形态）。沙箱里它是数组，
  // 助手以不可枚举属性补在数组本体上——既让 .size() 一类调用可用，又不改变 Array.isArray 与遍历口径。
  ;['getStringList'].forEach(function (n) {
    const rawFn = g.java[n]
    if (typeof rawFn !== 'function') return
    g.java[n] = function () {
      const r = rawFn.apply(null, arguments)
      if (!Array.isArray(r)) return r
      if (typeof r.size !== 'function') {
        Object.defineProperty(r, 'size', { value: function () { return r.length } })
      }
      if (typeof r.get !== 'function') {
        Object.defineProperty(r, 'get', { value: function (i) { return r[i] } })
      }
      if (typeof r.isEmpty !== 'function') {
        Object.defineProperty(r, 'isEmpty', { value: function () { return r.length === 0 } })
      }
      return r
    }
  })
  // 宿主桩名单：只放本仓真没有对应实现的名字（书源会调、但需安卓宿主/WebView/字体栈）。
  // 只列协议表没有真实现的名字；若把已有实现的方法列进来，本循环会把它覆盖成抛错桩，
  // 协议表测试仍绿而脚本一调就报「需要安卓宿主环境」。这条边界由
  // tests/legado-coverage/bridge-surface.test.ts 的「协议表真实现没被沙箱桩覆盖」钉住。
  ;['refreshTocUrl','createAsymmetricCrypto',
    'aesBase','queryTTF','queryBase','replaceFont',
    'createSign'].forEach(function (n) {
    g.java[n] = function () { throw new Error('java.' + n + ' 不支持：需要安卓宿主环境（WebView/加密/系统服务无法仿真）') }
  })
  // 设备 ID：本仓用数据根 generation 一次的稳定 ID——不随机冒充（脚本要的是宿主级稳定的设备 ID，
  // 每次调用都变会让按设备绑定的脚本逻辑失效）
  g.java.androidId = function () {
    if (!d.deviceId) throw new Error('java.androidId 需要宿主设备 ID（ctx.deviceId 未接线）')
    return d.deviceId
  }
  g.cookie = {}
  d.mounts.cookie.forEach(function (p) { g.cookie[p.key] = sync(p.name) })
  // CookieStore.mapToCookie(Map)：Map 形（response.cookies() 的产物）→ k=v; … 串；
  // 空表回 null。纯值变换，留在 vm 内，不进协议表。
  g.cookie.mapToCookie = function (map) {
    if (map === null || map === undefined) return null
    var keys = typeof map.keySet === 'function' ? map.keySet() : Object.keys(map)
    var parts = []
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i]
      var v = typeof map.get === 'function' ? map.get(k) : map[k]
      if (v !== null && v !== undefined) parts.push(String(k) + '=' + String(v))
    }
    return parts.length === 0 ? null : parts.join('; ')
  }
  // cache（进程内键值表最小仿真——按源隔离，搜索面写、目录面读的跨面形态）
  g.cache = {}
  d.mounts.cache.forEach(function (p) { g.cache[p.key] = sync(p.name) })
  const noHost = function (name) {
    return new Proxy({}, { get: function (t, p) {
      if (p === Symbol.toPrimitive || p === 'toString' || p === 'valueOf') return function () { return name }
      throw new Error(name + ' 不支持：需要安卓宿主环境')
    } })
  }
  g.android = noHost('android.*')
  // org.jsoup.Jsoup.parse 最小仿真（输入脚本有直接 org.jsoup.Jsoup.parse(result) 再
  // .select(...) 的形态；我们以 cheerio 元素包装等价承接 parse 入口，
  // 其余 org.* 仍如实报需要安卓宿主）
  g.org = new Proxy({ jsoup: { Jsoup: { parse: function (html) { return mkElem(String(html)) } } } }, {
    get: function (t, p) {
      if (p in t) return t[p]
      if (p === Symbol.toPrimitive || p === 'toString' || p === 'valueOf') return function () { return 'org.' + String(p) }
      throw new Error('org.' + String(p) + ' 不支持：需要安卓宿主环境')
    },
  })
  // 浏览器基础全局：部分书源脚本用 atob/btoa 处理二进制串（eval 已允许，这两个补上）
  g.atob = function (s) {
    var b = sync('base64DecodeToByteArray')(String(s))
    var out = ''
    for (var i = 0; i < b.length; i++) out += String.fromCharCode(b[i])
    return out
  }
  g.btoa = function (s) {
    var str = String(s)
    var b = []
    for (var i = 0; i < str.length; i++) b.push(str.charCodeAt(i) & 255)
    return sync('base64EncodeBytes')(b)
  }
  g.console = { log: log('console.log'), error: log('console.error') }
  g.__d__ = d
  g.__src__ = { key: d.${SOURCE_KEY}, bookSourceUrl: d.${SOURCE_KEY}, bookSourceName: d.${SOURCE_NAME_KEY} || '',
    // 脚本可见的源实体字段（脚本里 source 就是书源实体）；脚本不读的字段不进投影，面窄是刻意选择
    bookSourceComment: d.${SOURCE_COMMENT_KEY} || '', loginUrl: d.${SOURCE_LOGIN_URL_KEY} || '',
    header: d.header || '{}',
    getKey: function () { return d.${SOURCE_KEY} },
    // 登录面投影：服务层供出 loginInfo；未接线时空。形状按 Map / String 给，
    // 让脚本的 info.get(...) / source.getLoginHeader() 不再因 TypeError 整段炸。
    getLoginHeader: function () { return d.loginHeader || '' },
    getLoginHeaderMap: function () {
      if (!d.loginHeader) return null
      try {
        var obj = JSON.parse(d.loginHeader)
        return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? materialize({ __host: 'map', entries: obj }) : null
      } catch (e) { return null }
    },
    getLoginInfoMap: function () { return materialize({ __host: 'map', entries: d.loginInfo || {} }) },
    toString: function () { return d.${SOURCE_KEY} }, valueOf: function () { return d.${SOURCE_KEY} } }
  // 源变量垫片方法（getVariable/setVariable/get/put）同样从协议表派生
  d.mounts.source.forEach(function (p) { g.__src__[p.key] = sync(p.name) })
  const wrapJsonResult = function (parsed, rawStr) {
    if (parsed === null || typeof parsed !== 'object') return parsed
    return new Proxy(parsed, {
      get: function (t, p) {
        if (p === 'toString' || p === 'valueOf') return function () { return rawStr }
        if (typeof p === 'string' && !(p in t) && typeof String.prototype[p] === 'function') {
          return function () { return String.prototype[p].apply(rawStr, arguments) }
        }
        var v = Reflect.get(t, p, t)
        return typeof v === 'function' ? v.bind(t) : v
      },
    })
  }
  g.result = d.resultHost !== null && d.resultHost !== undefined
    ? materialize(d.resultHost)
    : d.resultMap !== null && d.resultMap !== undefined
      ? materialize({ __host: 'map', entries: d.resultMap })
      : d.resultLive !== null && d.resultLive !== undefined
    ? g.__mkElemLive__(d.resultLive)
    : d.resultJson
    // JSON 页/条目：result 按解析后的对象绑定，同时透传 String.prototype 方法（兼容 result.replace 等清洗链）
    ? (function () { try { return wrapJsonResult(JSON.parse(d.resultJson), d.result) } catch (e) { return d.result } })()
    : (d.resultKind === 'nodes' && d.resultCtx === 'list')
      // 列表路径：result 是**元素集合**——forEach/length/下标/size/get 全能用
      ? wrapElems(elemOps('split', { html: d.result }))
      : (d.resultKind === 'nodes' || d.resultPageHtml === true)
        ? g.__mkElem__(d.result)
      : (d.resultItems !== null && d.resultItems !== undefined)
        // JSONPath / 正则列表进 JS：绑成**数组 + ArrayList 助手**（toArray/size/get/isEmpty），
        // 逐项按 JSON 文本回解析成对象（result.toArray()[0].novelid 这类逐项取字段的形态靠它）。
        // toString 覆写成换行 join：本仓旧的「列表 → 串」口径由 String(result) 保住，不回归既有脚本。
        ? (function () {
            var items = []
            for (var i = 0; i < d.resultItems.length; i++) {
              var raw = d.resultItems[i]
              var t = typeof raw === 'string' ? raw.trim() : ''
              if (t.charAt(0) === '{' || t.charAt(0) === '[') {
                try { items.push(JSON.parse(raw)); continue } catch (e) {}
              }
              items.push(raw)
            }
            var helpers = {
              toArray: function () { return items.slice() },
              size: function () { return items.length },
              get: function (i) { return items[i] },
              isEmpty: function () { return items.length === 0 },
              // 旧口径是「JSON 文本逐行 join」：对象项回 JSON.stringify（不是 [object Object]），
              // 字符串项原样。测试面钉住完整串，别只数行数。
              toString: function () {
                var parts = []
                for (var i = 0; i < items.length; i++) {
                  parts.push(typeof items[i] === 'string' ? items[i] : JSON.stringify(items[i]))
                }
                return parts.join('\\n')
              },
            }
            for (var k in helpers) Object.defineProperty(items, k, { value: helpers[k], enumerable: false, writable: true })
            return items
          })()
        : d.result
  // 函数体形态（代码里有顶层 return/await）的 result 首参取的是 __d__.result；脚本形态看的是 g.result。
  // 两种形态必须同值，**且**函数体形态拿到的是物化后的那个值（元素包装 / JSON 代理 / 响应对象）：
  // 只回写响应与 JSON 三支时，函数体形态里 result.select(...) 这类写法会拿到原始串而丢一整套节点方法。
  // 回写放这里而不是各分支里：物化判据只有 g.result 一处，抄成条件表迟早漏支。
  d.result = g.result
  // book/chapter 是服务层按面注入的**镜像**，这里补齐脚本要调的方法面（setType/getVariable 等）：
  // type 落回镜像自身字段（本次调用内可读，落库不在本层职责）；variable 用镜像自带的局部表，
  // 不与源级变量表混用——book 级与 source 级是两个存储，合并会把用户级开关串味。本仓没有 Book 级
  // 持久变量存储，跨一次规则调用不保留（取不到即空串走默认分支，与「从未设置」同形）。
  const mkHostObj = function (o) {
    const t = o && typeof o === 'object' ? o : {}
    const own = Object.create(null)
    t.getVariable = function (k) { const v = own[String(k)]; return v === undefined ? '' : v }
    t.putVariable = function (k, v) { own[String(k)] = String(v); return v }
    t.removeVariable = function (k) { delete own[String(k)] }
    t.getType = function () { return t.type === undefined ? 0 : t.type }
    t.setType = function (n) { t.type = n }
    t.getName = function () { return String(t.name ?? t.title ?? '') }
    t.getBookUrl = function () { return String(t.bookUrl ?? '') }
    t.getOrigin = function () { return String(t.origin ?? t.baseUrl ?? d.${SOURCE_KEY}) }
    // 书籍实体的两个附加方法面（目录逆序开关 / 自定义变量单槽）：只在本次调用内可读，落库不在本层职责。
    // 目录逆序的**展示**后果本仓没有对应出口（宿主侧由阅读器按 Book.reverseToc 倒序），这里只兑现脚本
    // 不炸与同次调用内读回，差别如实记在矩阵 h-book-mirror-fields。
    t.setReverseToc = function (v) { t.reverseToc = v === true; return v }
    t.getReverseToc = function () { return t.reverseToc === true }
    t.putCustomVariable = function (v) { t.customVariable = v === null || v === undefined ? '' : String(v); return t.customVariable }
    t.getCustomVariable = function () { return t.customVariable === undefined ? '' : t.customVariable }
    // chapter.isVip()/isVolume()/isPay()（目录 ruleToc 标记折出的实体字段；非章节实体不挂也不冒充）
    if (t.vip !== undefined) t.isVip = function () { return t.vip === true }
    if (t.volume !== undefined) t.isVolume = function () { return t.volume === true }
    if (t.pay !== undefined) t.isPay = function () { return t.pay === true }
    return t
  }
  g.${BOOK_GLOBAL} = mkHostObj(d.${BOOK_KEY})
  g.${CHAPTER_GLOBAL} = mkHostObj(d.${CHAPTER_KEY})
  // 宿主脚本绑定里 chapter 名是**独立全局** title（正文脚本直接 title.match(...)），不是 chapter 的方法：
  // 由 chapter 镜像派生，缺席给空串（与「未设置」同形，不编值）。见矩阵 h-script-title-global。
  g.title = (d.${CHAPTER_KEY} !== null && d.${CHAPTER_KEY} !== undefined
      && typeof d.${CHAPTER_KEY}.title === 'string') ? d.${CHAPTER_KEY}.title : ''
  // nextChapterUrl 同样是宿主绑定里的独立全局（连续页脚本用它避免绕回下一章）。本仓求值上下文不携带
  // 「下一章地址」，绑定成空串而不是缺席：脚本普遍写成 (nextChapterUrl || ''），缺席会直接 ReferenceError
  // 整段炸，空串则落回「不知道下一章」这条既有分支。差别记在矩阵 h-script-title-global。
  g.nextChapterUrl = ''
${SIMPLE_GLOBALS}
  g.${SOURCE_GLOBAL} = g.__src__
  g.key = d.key
  g.page = d.page
})(globalThis)`

/**
 * 在 node:vm 受限上下文中执行用户 JS 片段（`js:` 前缀段 / `<js>…</js>` 内联段；切法见 `rule/parser.ts` 的 branchNode）。
 * - codeGeneration:{strings:true,wasm:false}：eval / Function 在 vm 内可用，但宿主入口 `__host_call__` 与宿主帧
 *   通道已锁；vm 是纵深防御层（矩阵 h-sandbox-escape-defense）。
 * - wrapper 为 async IIFE：顶层 `await` 可用；vm timeout 杀同步死循环，异步总时长由外层 Promise.race 硬超时约束。
 * - 返回值映射：string→Value；array→List；null/undefined/''→Miss；对象→JSON.stringify 的 Value。
 * - `console.log/error` 收进 logs；`java.ajax` 语义唯一（同步返回 body，主线程撞哨兵即换 worker）。
 * - 结束统一 flush 源状态：同一段脚本内的多次 set 合并为一次写入；落盘失败不打断求值。
 */
