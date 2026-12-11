import { describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { SANDBOX_MOUNTS, invokeJavaMethod } from '@dsh-novel/engine/js-protocol.js'
import type { BridgeDeps } from '@dsh-novel/engine/js-protocol.js'
import { createSourceSession, runScript } from '@dsh-novel/engine/js-sandbox.js'
import { decodePngToArgb, javaDecode, javaEncode, normalizeCharset } from '@dsh-novel/engine/js-utils.js'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import { JsSandboxError } from '@dsh-novel/engine/errors.js'
import type { EvalContext, Facet, SegmentLoc } from '@dsh-novel/engine/types.js'
import { pick } from '../support/fixture.js'

/**
 * 缺口的回归钉子（脚本打到缺口的五处形态，逐族点名）：
 * A. cache.putMemory/getFromMemory/deleteMemory 三别名 + java.randomUUID
 * B. `tag.li.` 尾点号（!排除 切走 base 后的尾巴）不炸选择器
 * E. 字节组方法 / downloadFile↔readTxtFile / Packages.*（PNG/AES/HMAC）沙箱面
 */

const L: SegmentLoc = { segmentIndex: 0, segmentRaw: '@js:test' }
const FACET: Facet = 'content'
const depsOf = (over: Partial<BridgeDeps> = {}): BridgeDeps => ({
  ctx: { vars: {} } satisfies EvalContext,
  code: 'test-script',
  loc: L,
  facet: FACET,
  result: '',
  session: createSourceSession(),
  sourceKey: 'https://m.example.com',
  evaluateRef: undefined,
  contentBase: null,
  ...over,
})
const run = (code: string, ctx: EvalContext = {}): Promise<{ value: { kind: string; text?: string } }> =>
  runScript({ code, loc: L, facet: FACET, scriptForm: true, ...ctx })

describe('A. cache 内存三别名 + randomUUID（协议表行）', () => {
  it('putMemory/getFromMemory/deleteMemory 与 put/get/delete 同存储（本仓 cache 本就纯内存）', () => {
    const d = depsOf()
    invokeJavaMethod(d, 'cachePutMemory', ['k1', 'V1'])
    expect(invokeJavaMethod(d, 'cacheGetFromMemory', ['k1'])).toBe('V1')
    expect(invokeJavaMethod(d, 'cacheGet', ['k1'])).toBe('V1') // 别名与主名同仓
    invokeJavaMethod(d, 'cachePut', ['k2', 'V2'])
    expect(invokeJavaMethod(d, 'cacheGetFromMemory', ['k2'])).toBe('V2')
    invokeJavaMethod(d, 'cacheDeleteMemory', ['k1'])
    expect(invokeJavaMethod(d, 'cacheGetFromMemory', ['k1'])).toBeNull()
  })
  it('三别名都进了 SANDBOX_MOUNTS.cache（漏挂 → 红）', () => {
    const keys = SANDBOX_MOUNTS.cache.map((p) => p.key)
    expect(keys).toContain('putMemory')
    expect(keys).toContain('getFromMemory')
    expect(keys).toContain('deleteMemory')
  })
  it('java.randomUUID：小写带连字符的 uuid 形态（header 规则里的写法）', () => {
    const d = depsOf()
    const a = invokeJavaMethod(d, 'randomUUID', []) as string
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(invokeJavaMethod(d, 'randomUUID', [])).not.toBe(a)
  })
  it('vm 形态：cache.putMemory → cache.getFromMemory 跨段读回（目录脚本的跨段读回形态）', async () => {
    const r = await run('cache.putMemory("articleid", "abc"); cache.getFromMemory("articleid")')
    expect(r.value).toMatchObject({ kind: 'value', text: 'abc' })
  })
})

describe('B. 段尾点号剥离（`tag.li.!0:1:-1` 形态）', () => {
  it('!排除 切走后的尾点不再进选择器：mode/arg 干净、exclude 保留', () => {
    const p = compileRulePlan('class.pages@tag.ul@tag.li.!0:1:-1@tag.a@href')
    const seg = pick(pick(p.branches, 0).segments, 2) as { kind: string; mode: string; arg: string; exclude: number[] }
    expect(seg).toMatchObject({ kind: 'default', mode: 'tag', arg: 'li' })
    expect(seg.exclude).toEqual([0, 1, -1])
  })
  it('无排除的裸尾点同样剥离：tag.li. → tag.li', () => {
    const p = compileRulePlan('tag.li.@text')
    const seg = pick(pick(p.branches, 0).segments, 0) as { mode: string; arg: string }
    expect(seg).toMatchObject({ mode: 'tag', arg: 'li' })
  })
  it('中段点不受影响（class.note.clearfix 语义不动）', () => {
    const p = compileRulePlan('class.note.clearfix@text')
    const seg = pick(pick(p.branches, 0).segments, 0) as { mode: string; arg: string }
    expect(seg).toMatchObject({ mode: 'class', arg: 'note.clearfix' })
  })
})

describe('E-1. 字节组方法（桥面 hex / bytes 互转）', () => {
  it('strToBytes：ISO8859_1 字节往返无损（java 别名 → latin1）', () => {
    const d = depsOf()
    const bytes = invokeJavaMethod(d, 'strToBytes', ['héllo', 'ISO8859_1']) as number[]
    expect(bytes).toEqual([0x68, 0xe9, 0x6c, 0x6c, 0x6f])
    expect(javaDecode(Uint8Array.from(bytes), 'ISO8859_1')).toBe('héllo')
  })
  it('strToBytes UTF-8 形态', () => {
    const bytes = invokeJavaMethod(depsOf(), 'strToBytes', ['斗破']) as number[]
    expect(bytes).toEqual(Array.from(Buffer.from('斗破', 'utf8')))
  })
  it('hexDecodeToByteArray：合法 hex → 字节；非法 → JsSandboxError（宁炸不猜）', () => {
    expect(invokeJavaMethod(depsOf(), 'hexDecodeToByteArray', ['48656c6c6f'])).toEqual([72, 101, 108, 108, 111])
    expect(() => invokeJavaMethod(depsOf(), 'hexDecodeToByteArray', ['xyz'])).toThrow(JsSandboxError)
  })
  it('base64DecodeToByteArray', () => {
    expect(invokeJavaMethod(depsOf(), 'base64DecodeToByteArray', ['AQID'])).toEqual([1, 2, 3])
  })
  it('charset 归一：Java 别名与 iconv 名互通；未知 charset 抛错', () => {
    expect(normalizeCharset('ISO8859_1')).toBe('latin1')
    expect(normalizeCharset('UTF-8')).toBe('utf8')
    expect(() => javaEncode('x', 'no-such-charset')).toThrow(/不支持的 charset/)
  })
})

describe('E-2. downloadFile ↔ readTxtFile（进程内暂存，不暴露真实文件系统）', () => {
  it('下载字节 → readTxtFile 按 charset 解码回文本（往返闭环）', async () => {
    const png = Buffer.from('89504e47', 'hex') // 内容无所谓，只验往返
    const ctx = { fetchRaw: async () => png } as EvalContext
    const path = (await invokeJavaMethod(depsOf({ ctx }), 'downloadFile', [
      'https://x.com/a/key.png',
    ])) as Promise<string>
    const p = await path
    expect(p).toMatch(/^\/dsh-cache\/[0-9a-f]{32}\.png$/)
    const txt = invokeJavaMethod(depsOf({ ctx }), 'readTxtFile', [p, 'ISO8859_1']) as string
    expect(Buffer.from(txt, 'latin1')).toEqual(png)
  })
  it('readTxtFile 读未下载的路径 → 如实报错（不读任意本地路径）', () => {
    expect(() => invokeJavaMethod(depsOf(), 'readTxtFile', ['/etc/passwd'])).toThrow(/只支持本进程 downloadFile/)
  })
  it('选项后缀 `,{…}` 与逗号前空格都不进扩展名推断（分界式与 request 同源）', async () => {
    // 回归钉子：扩展名推断与 request 同源，前导空格必须一起吃掉——带空格的 URL 会把尾空格
    // 带进扩展名匹配 → 回落 `.bin`。
    const ctx = { fetchRaw: async () => Buffer.from('89504e47', 'hex') } as EvalContext
    const p = (await invokeJavaMethod(depsOf({ ctx }), 'downloadFile', [
      'https://x.com/a/key.png ,{"method":"POST"}',
    ])) as Promise<string>
    expect(p).toMatch(/^\/dsh-cache\/[0-9a-f]{32}\.png$/)
  })
  it('缺 fetchRaw → downloadFile 如实报网络能力缺席', async () => {
    await expect(invokeJavaMethod(depsOf(), 'downloadFile', ['https://x.com/a.png'])).rejects.toThrow(/fetchRaw 缺失/)
  })
  it('vm 形态：downloadFile 走 worker 同步桥（主线程哨兵换道后成功返回路径）', async () => {
    const r = await run(
      'var p = java.downloadFile("https://x.com/k.png"); p.indexOf("/dsh-cache/") === 0 ? "ok:" + p.length : "bad"',
      {
        fetchRaw: async () => Buffer.from([1, 2, 3]),
      },
    )
    expect((r.value as { text?: string }).text ?? '').toMatch(/^ok:\d+$/)
  })
})

// ── PNG 构造器（测试内自带最小编码器：deflate + 标准滤波 0）────────────────
function crc32(buf: Buffer): number {
  let c = ~0
  for (const b of buf) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
/** 构造非隔行 PNG：colorType 6（RGBA8）或 0（灰度8），滤波全 0 */
function makePng(width: number, height: number, colorType: 0 | 6, px: number[][]): Buffer {
  const ch = colorType === 6 ? 4 : 1
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const rows: Buffer[] = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * ch)
    for (let x = 0; x < width; x++) {
      const p = pick(pick(px, y), x)
      if (colorType === 6) {
        row[1 + x * 4] = (p >> 16) & 0xff
        row[2 + x * 4] = (p >> 8) & 0xff
        row[3 + x * 4] = p & 0xff
        row[4 + x * 4] = (p >>> 24) & 0xff
      } else row[1 + x] = p & 0xff
    }
    rows.push(row)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('E-3. decodePngToArgb（BitmapFactory 宿主实现）', () => {
  it('RGBA8：像素按位还原（ARGB int，与 Java getPixel 同语义）', () => {
    const png = makePng(2, 1, 6, [[0xff112233, 0x80445566]])
    const r = decodePngToArgb(new Uint8Array(png))
    expect(r).toMatchObject({ width: 2, height: 1 })
    expect(pick(r.pixels, 0) >>> 0).toBe(0xff112233 >>> 0)
    expect(pick(r.pixels, 1) >>> 0).toBe(0x80445566 >>> 0)
  })
  it('灰度8：扩展到 RGB 三通道', () => {
    const png = makePng(1, 1, 0, [[0x7f]])
    const r = decodePngToArgb(new Uint8Array(png))
    expect(pick(r.pixels, 0) >>> 0).toBe(0xff7f7f7f >>> 0)
  })
  it('非 PNG 数据 / 隔行标志 → 如实抛错（宁炸不猜）', () => {
    expect(() => decodePngToArgb(new Uint8Array([1, 2, 3]))).toThrow(/不是 PNG/)
    const png = makePng(1, 1, 6, [[0]])
    png[8 + 8 + 12] = 1 // IHDR dataStart(16) + interlace 字节偏移 12 → 置 Adam7
    expect(() => decodePngToArgb(new Uint8Array(png))).toThrow(/隔行/)
  })
  it('像素上限在 IHDR 处判：声明尺寸超限即抛，不等整图解完（重活之前挡住）', () => {
    const png = makePng(1, 1, 6, [[0]])
    png.writeUInt32BE(4000, 16)
    png.writeUInt32BE(4000, 20) // IHDR 声明 1600 万像素，IDAT 仍只有 1 像素
    // 若上限判在解码之后，这里先撞的是 IDAT 那两条错（数据不足 / 膨胀失败）——断言的是判定次序
    expect(() => decodePngToArgb(new Uint8Array(png), 4_000_000)).toThrow(/超过 4000000 像素上限/)
  })
  it('不设上限即不拦（策略值归调用方）：同一张超声明 PNG 照旧走到像素解码', () => {
    const png = makePng(1, 1, 6, [[0]])
    png.writeUInt32BE(4000, 16)
    png.writeUInt32BE(4000, 20)
    expect(() => decodePngToArgb(new Uint8Array(png))).toThrow(/IDAT 数据不足/)
  })
})

describe('E-4. Packages.* 沙箱面（爱腐文密钥图解密链的载体）', () => {
  it('ByteArrayOutputStream 写入/回读 + Arrays.copyOfRange Java 语义', async () => {
    const r = await run(`
      var BAOS = Packages.java.io.ByteArrayOutputStream;
      var b = new BAOS();
      b.write(255); b.write(0); b.write([1, 2]);
      var arr = b.toByteArray();
      var head = Packages.java.util.Arrays.copyOfRange(arr, 0, 2);
      JSON.stringify({ arr: arr, head: head, tail: Packages.java.util.Arrays.copyOfRange(arr, -2) })
    `)
    expect(String((r.value as { text?: string }).text)).toBe('{"arr":[255,0,1,2],"head":[255,0],"tail":[1,2]}')
  })
  it('AES/CBC 解密闭环：宿主加密 → Cipher.doFinal 还原明文', async () => {
    const key = crypto.randomBytes(32)
    const iv = crypto.randomBytes(16)
    const enc = crypto.createCipheriv('aes-256-cbc', key, iv)
    const ct = Buffer.concat([enc.update('斗破苍穹正文'.repeat(8), 'utf8'), enc.final()])
    const r = await run(`
      var key = ${JSON.stringify(Array.from(key))};
      var iv = ${JSON.stringify(Array.from(iv))};
      var ct = ${JSON.stringify(Array.from(ct))};
      var C = Packages.javax.crypto.Cipher;
      var c = C.getInstance('AES/CBC/PKCS5Padding');
      c.init(C.DECRYPT_MODE,
        new Packages.javax.crypto.spec.SecretKeySpec(key, 'AES'),
        new Packages.javax.crypto.spec.IvParameterSpec(iv));
      String(new Packages.java.lang.String(c.doFinal(ct), 'UTF-8'));
    `)
    expect(String((r.value as { text?: string }).text)).toBe('斗破苍穹正文'.repeat(8))
  })
  it('Packages.android.util.Base64.decode 出字节组：「解 base64 拿真地址」那一链（形态在册，读数见矩阵 h-packages-android-base64）', async () => {
    // 现库确有这一形态（读数与锚住矩阵 h-packages-android-base64 行）：那条正文规则从页面里的
    // `let code = "…"` 抠出 base64，解成字节再按 UTF-8 还原成
    // 真正的地址。`android.util` 路径已挂载：缺挂载会抛「未知 Packages 包路径」⇒ 整条正文规则失败。
    const realUrl = 'https://higequ.com/play/12345'
    const b64 = Buffer.from(realUrl, 'utf8').toString('base64')
    const r = await run(
      'var bytes = Packages.android.util.Base64.decode(' +
        JSON.stringify(b64) +
        ', 0);' +
        "String(new Packages.java.lang.String(bytes, 'UTF-8'))",
    )
    expect(String((r.value as { text?: string }).text)).toBe(realUrl)
  })
  it('decode 的 flags 不改变常规解码；URL 字母表也收（理由见注释）', async () => {
    // 解码器按标志位区分字母表（默认档拒 `-`/`_`、URL_SAFE 档换字母表），但本仓走 Node 的
    // base64 解码器——它**两种字母表都收**，所以「标志位换字母表」这一条在这里**不可观测**，
    // 硬写成断言等于自证 Node 行为。
    // 维持宽容并记下偏离：现库唯一需求方的正则已把输入限死在 `[A-Za-z0-9+/=]+`，没有任何源靠「拒 -_」行事
    // （读数见矩阵 h-packages-android-base64 行），因此不为此加一条 stricter-than-needed 的校验
    // （宁缺毋滥的反面是给没需求方的形态发明行为）。
    const bytes = [0xfb, 0xff, 0xbf, 0x7f, 0x00]
    const std = Buffer.from(bytes).toString('base64') // 含 + 与 /
    const urlAlph = Buffer.from(bytes).toString('base64url') // 含 - 与 _
    for (const [flag, input] of [
      [0, std],
      [8, urlAlph],
      [8, std],
      [0, urlAlph],
    ] as const) {
      const r = await run(`JSON.stringify(Packages.android.util.Base64.decode(${JSON.stringify(input)}, ${flag}))`)
      expect(JSON.parse(String((r.value as { text?: string }).text)), `flag=${flag} input=${input}`).toEqual(bytes)
    }
  })
  it('decode 容忍缺填充与内嵌换行（与设备侧解码器同向）', async () => {
    const six = [104, 105, 103, 101, 113, 117] // 'higequ'
    const a = await run('JSON.stringify(Packages.android.util.Base64.decode("aGlnZXF1", 2))')
    expect(JSON.parse(String((a.value as { text?: string }).text))).toEqual(six)
    const b = await run('JSON.stringify(Packages.android.util.Base64.decode("aGlnZXF", 1))') // 无 padding
    expect(JSON.parse(String((b.value as { text?: string }).text))).toEqual(six.slice(0, 5))
    const c = await run('JSON.stringify(Packages.android.util.Base64.decode("aGln\\nZXF1", 0))') // 折行
    expect(JSON.parse(String((c.value as { text?: string }).text))).toEqual(six)
  })
  it('未实现的包路径如实点名——不是裸 TypeError（取到包名不炸、用到才炸）', async () => {
    // 现库在册形态：`Packages.java.net`（一个源 loginUrl 的 `new Packages.java.net.URL(u)` 加
    // openConnection 那一路）与 `android.util` / `android.webkit` / `io.legado` 各一处——
    // 计数与锚住矩阵 h-packages-unknown-path 行。这套 Packages 面的语义是：`Packages.x.y` 是**惰性命名空间**（truthy，可探测），
    // 只有真去 new/调用才抛 ClassNotFound。改这里注意：`g.Packages` 不能是普通对象字面量——
    // 未实现路径会取到 `undefined`、抛裸 TypeError：既没说是哪条包路径，也让审计归因认不出
    // （那条消息不在任何锚点里 → 会落 `unattributed` 而不是 `host-gap`）。
    const probe = await run('String(typeof Packages.java.net)')
    expect(String((probe.value as { text?: string }).text)).not.toBe('undefined') // 包名可探测
    // java.net.URL 走 ctx.fetchConn 挂载（安全重开），不在未实现路径集合里
    const u = await run("String(new Packages.java.net.URL('https://x'))")
    expect(String((u.value as { text?: string }).text)).toBe('https://x')
    const e2 = await run('new Packages.android.webkit.WebView()').catch((x: unknown) => x)
    expect((e2 as Error).message).toMatch(/未知 Packages 包路径：android\.webkit\.WebView/)
  })
  it('不支持的变换 → 如实报错', async () => {
    const e1 = await run('Packages.javax.crypto.Cipher.getInstance("RC4/ECB/NoPadding")').catch((x: unknown) => x)
    expect((e1 as Error).message).toMatch(/不支持的加密变换/)
  })
  it('Cipher.ENCRYPT_MODE / DECRYPT_MODE：AES 与 DES 加解密闭环', async () => {
    const aesKey = Array.from(Buffer.from('0123456789abcdef', 'utf8'))
    const desKey = Array.from(Buffer.from('12345678', 'utf8'))
    const r = await run(`
      var C = Packages.javax.crypto.Cipher;
      var S = Packages.javax.crypto.spec.SecretKeySpec;
      var I = Packages.javax.crypto.spec.IvParameterSpec;
      var aesEnc = C.getInstance("AES/CBC/PKCS5Padding");
      aesEnc.init(C.ENCRYPT_MODE, new S(${JSON.stringify(aesKey)}, "AES"), new I(${JSON.stringify(aesKey)}));
      var enc1 = aesEnc.doFinal(java.strToBytes("你好AES"));
      var aesDec = C.getInstance("AES/CBC/PKCS5Padding");
      aesDec.init(C.DECRYPT_MODE, new S(${JSON.stringify(aesKey)}, "AES"), new I(${JSON.stringify(aesKey)}));
      var dec1 = java.bytesToStr(aesDec.doFinal(enc1));

      var desEnc = C.getInstance("DES/ECB/PKCS5Padding");
      desEnc.init(C.ENCRYPT_MODE, new S(${JSON.stringify(desKey)}, "DES"));
      var enc2 = desEnc.doFinal(java.strToBytes("hiDES"));
      var desDec = C.getInstance("DES/ECB/PKCS5Padding");
      desDec.init(C.DECRYPT_MODE, new S(${JSON.stringify(desKey)}, "DES"));
      var dec2 = java.bytesToStr(desDec.doFinal(enc2));
      dec1 + "|" + dec2
    `)
    expect(String((r.value as { text?: string }).text)).toBe('你好AES|hiDES')
  })
  it('HmacSHA256：与 Node crypto 同值', async () => {
    const expectMac = Array.from(
      crypto
        .createHmac('sha256', Buffer.from([1, 2, 3]))
        .update(Buffer.from([4, 5]))
        .digest(),
    )
    const r = await run(`
      var m = Packages.javax.crypto.Mac.getInstance('HmacSHA256');
      m.init(new Packages.javax.crypto.spec.SecretKeySpec([1,2,3], 'HmacSHA256'));
      m.update([4,5]);
      JSON.stringify(m.doFinal())
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual(expectMac)
  })
  it('Mac.doFinal(byte[]) 与 update(byte) 都算数：与 Java 同义（曾静默吞实参 → 对零字节签名）', async () => {
    const whole = Buffer.from([4, 5, 6, 7])
    const expectMac = Array.from(
      crypto
        .createHmac('sha256', Buffer.from([1, 2, 3]))
        .update(whole)
        .digest(),
    )
    const r = await run(`
      var m = Packages.javax.crypto.Mac.getInstance('HmacSHA256');
      m.init(new Packages.javax.crypto.spec.SecretKeySpec([1,2,3], 'HmacSHA256'));
      m.update(4);                            // 单字节实参：Java 收，不得静默丢弃
      JSON.stringify(m.doFinal([5,6,7]))      // doFinal(input) ≡ update(input) + doFinal()
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual(expectMac)
  })
  it('Mac.doFinal 结算后复位（Java 语义：同实例可再签，不把上一轮字节算进来）', async () => {
    const expectSecond = Array.from(
      crypto
        .createHmac('sha256', Buffer.from([1, 2, 3]))
        .update(Buffer.from([9]))
        .digest(),
    )
    const r = await run(`
      var m = Packages.javax.crypto.Mac.getInstance('HmacSHA256');
      m.init(new Packages.javax.crypto.spec.SecretKeySpec([1,2,3], 'HmacSHA256'));
      m.doFinal([4,5]);
      JSON.stringify(m.doFinal([9]))
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual(expectSecond)
  })
  it('ByteArrayInputStream.read() 逐字节前进（游标不自增 = 第一死循环，唯一出口是 js 超时）', async () => {
    const r = await run(`
      var s = new Packages.java.io.ByteArrayInputStream([7,8,9]);
      var out = []; var b;
      while ((b = s.read()) != -1) out.push(b);
      JSON.stringify({ bytes: out, avail: s.available() })
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual({ bytes: [7, 8, 9], avail: 0 })
  })
  it('BitmapFactory.decodeStream：PNG 字节 → getPixel 取 R 通道（脚本 (rgb>>16)&0xFF 形态）', async () => {
    const png = Array.from(makePng(2, 1, 6, [[0xffab1234, 0xff000000]]))
    const r = await run(`
      var bais = new Packages.java.io.ByteArrayInputStream(${JSON.stringify(png)});
      var bm = Packages.android.graphics.BitmapFactory.decodeStream(bais);
      JSON.stringify({ w: bm.getWidth(), h: bm.getHeight(), r0: (bm.getPixel(0,0) >> 16) & 0xFF, oob: bm.getPixel(9,9) })
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual({ w: 2, h: 1, r0: 0xab, oob: 0 })
  })
  it('Packages.android.util.Base64 挂载常量标志并支持字节/字符串双形态 encodeToString / encode', async () => {
    const rawBytes = [0xfb, 0xff, 0xbf]
    const expectedUrlSafeNoPad = Buffer.from(rawBytes).toString('base64url')
    const r = await run(`
      var B = Packages.android.util.Base64;
      JSON.stringify({
        flags: [B.DEFAULT, B.NO_PADDING, B.NO_WRAP, B.CRLF, B.URL_SAFE, B.NO_CLOSE],
        bytesOut: B.encodeToString(${JSON.stringify(rawBytes)}, B.URL_SAFE | B.NO_PADDING),
        strOut: B.encodeToString('a', B.DEFAULT),
        encBytes: java.bytesToStr(B.encode(${JSON.stringify(rawBytes)}, B.URL_SAFE | B.NO_PADDING)),
        encStr: java.bytesToStr(B.encode('a', B.NO_PADDING)),
      })
    `)
    expect(JSON.parse(String((r.value as { text?: string }).text))).toEqual({
      flags: [0, 1, 2, 4, 8, 16],
      bytesOut: expectedUrlSafeNoPad,
      strOut: 'YQ==',
      encBytes: expectedUrlSafeNoPad,
      encStr: 'YQ',
    })
  })
})
