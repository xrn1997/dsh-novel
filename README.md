# dsh-novel

[![npm version](https://img.shields.io/npm/v/@xrn1997/dsh-novel.svg)](https://www.npmjs.com/package/@xrn1997/dsh-novel) [![Tested with DSH 0.2.2-rc.1 … 0.4.1-alpha.2](https://img.shields.io/badge/DSH-0.2.2--rc.1%20%E2%80%A6%200.4.1--alpha.2-brightgreen)](#兼容性) [![CI](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**在 DeepSeek Harness（DSH）里读小说、看文档、听有声剧。** 导入本地文件就能读，也可以用自己的 [legado](https://github.com/gedoor/legado) 书源跨站搜书、对比更新。阅读和听书共用进度，切回书架也能继续听。

[安装](#安装) · [快速上手](#快速上手) · [阅读与下载](#阅读与下载) · [听书与有声剧](#听书与有声剧) · [AI 助手](#ai-助手工具) · [设置与数据](#设置与数据) · [常见问题](#常见问题) · [HTTP API](#http-api)

|                                             双页阅读                                              |                                                PDF 原版                                                 |                                             书架续听                                              |
| :-----------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------: |
| [![《雾起夜航》双页排版](docs/screenshots/screenshot-04.png)](docs/screenshots/screenshot-04.png) | [![《海岛手记》的插图和原版页](docs/screenshots/screenshot-09.png)](docs/screenshots/screenshot-09.png) | [![在书架用浮窗继续听书](docs/screenshots/screenshot-07.png)](docs/screenshots/screenshot-07.png) |

**更多截图**　[书架](docs/screenshots/screenshot-03.png) · [书城](docs/screenshots/screenshot-01.png) · [书源管理](docs/screenshots/screenshot-02.png) · [摸鱼模式](docs/screenshots/screenshot-08.png) · [文档排版与下载](docs/screenshots/screenshot-10.png) · [演员表](docs/screenshots/screenshot-06.png) · [设置](docs/screenshots/screenshot-05.png)

## 安装

需要 Node.js 24 或更高版本和[兼容的 DSH](#兼容性)。下文以 `work` 为例，请换成你启动 DSH 时使用的 profile 名称。

```sh
dsh plugin --profile work add @xrn1997/dsh-novel
```

重启 DSH，点击左侧栏的 **小说**，就能看到「书架」「书城」「书源管理」和「设置」。升级后也请重启，版本变化见[更新日志](CHANGELOG.md)。

<details>
<summary>用 GitHub 发布包安装、从源码运行或卸载</summary>
<p><strong>发布包</strong>　从 <a href="https://github.com/xrn1997/dsh-novel/releases/latest">GitHub Releases</a> 下载 <code>dsh-novel.tgz</code>，在下载目录执行安装命令。</p>
<pre><code class="language-sh">dsh plugin --profile work add ./dsh-novel.tgz</code></pre>
<p><strong>源码</strong>　直接安装 Git 仓库会缺少构建产物。克隆后，在仓库根目录用 PowerShell 构建并链接发布包。</p>
<pre><code class="language-powershell">pnpm install&#10;pnpm build&#10;dsh plugin --profile work add &quot;link:$PWD/packages/plugin&quot;</code></pre>
<p><strong>卸载</strong>　使用安装时的 profile 名称。</p>
<pre><code class="language-sh">dsh plugin --profile work remove @xrn1997/dsh-novel</code></pre>
</details>

## 快速上手

### 读本地文件

在「书架」点 **导入本地书籍**，选择 TXT、EPUB、PDF、Markdown、HTML 或 DOCX，导入后点书封就能读。文件在本机处理，无需配置书源或 AI。缺图、文字提取不完整等情况可在「导入说明」里查看。

### 找网络小说

插件不内置书源。请准备一份可信的 legado 书源 JSON。

1. 在「书源管理 → 导入书源」拖入一个或多个 `.json` 文件，或粘贴 JSON。插件按书源地址去重。
2. 点「源列表」旁的 **待办 → 一键验证**，确认要用的文本书源已启用。验证会向站点发起真实搜索。
3. 回到「书架」搜书名或作者。同名同作者的结果会排在一起，展开书名即可对比各站的最新章，选一家点 **阅读** 或 **加书架**。

搜索时可以切到别处，点「搜索中」返回，点「停止」保留已有结果。搜索结束后，在书架点「回到本轮」可再次查看结果。

还没想好读什么？在「书城」选书源和分类，点书看简介、试读，或选「在其他源找这本」。书城只列出提供并开启分类浏览的书源，其他已启用的文本书源仍可在书架搜索。

## 阅读与下载

书架按最近阅读排序，自动保存进度，可筛选在读、未读和本地书。打开书后，点 **目录** 搜索章节，点右上角 **Aa** 调整字号、行距、栏宽和纸色，或切换阅读方式。

- **上下滚动** 会提前加载下一章，可以连续往下读。
- **翻页阅读** 按窗口宽度自动选单页或双页。可点击页面两侧、按方向键或空格翻页，也支持鼠标滚轮和触屏横滑。
- **摸鱼模式** 把正文显示成会话，右侧文件列表用来跳章，底部可查看进度和控制听书。桌面端按 `Alt+M` 进入，再按一次回到原来的阅读方式。

<details>
<summary>摸鱼模式的会话输入与网页版快捷键</summary>
<p>流式阅读时按空格可显示本章余下内容。底部输入框连接真实的 DSH 会话，选好工作区并发送后，DSH 会打开该会话。可选的会话模式和访问模式由 DSH 提供。若发送时无法确认所选模式，草稿会保留，可重新选择或稍后重试。</p>
<p>网页版默认用 <code>Ctrl+Shift+M</code>（Windows）或 <code>⌘+Shift+M</code>（macOS）切换，Linux 网页版默认未绑定。如果 DSH 支持自定义快捷键，可在快捷键设置中搜索「小说」改键。</p>
</details>

### 本地书格式

| 格式           | 阅读方式                                   | 导入限制                             |
| -------------- | ------------------------------------------ | ------------------------------------ |
| TXT            | 按标题分章，识别 UTF-8 和 GBK              | 不接受空白文件或含空字符的文本       |
| EPUB 2 / 3     | 保留目录、插图、表格、内链和脚注           | 不支持固定版式和 DRM，不加载远程图片 |
| Markdown、HTML | 按标题分章，保留引用、代码、表格和内嵌图片 | 不执行脚本，不加载外部资源           |
| DOCX           | 重排标题、列表、表格、内嵌图片和脚注       | 不保留 Word 打印分页，不支持 `.doc`  |
| PDF            | 默认显示原版，可跳页、缩放或切到文字重排   | 需无密码文件，扫描页不做 OCR         |

EPUB、Markdown、HTML 和 DOCX 可在 **Aa → 本书版式** 切换文档排版与小说排版。文档排版连续滚动，想翻页就选小说排版。每本书记住上次选择，切换时保留进度。

Markdown 中的折叠区可点击摘要展开或收起。内链跳转或听书跟读到隐藏段落时，阅读器会自动展开对应内容。导出 TXT 时也会保留折叠区里的正文。

阅读 PDF 原版时，按住 `Ctrl` 滚动鼠标滚轮可缩放，点「从本页听」从页首起听。切到「重排」后可以逐段跟读。没有文字层的页面只显示原图，连续朗读会跳过这些页。

### 下载原件或导出文字

- **网络书**　点「下载」导出 TXT，可选整本、当前章或指定章节范围。
- **本地书**　点「下载」选择「原文件」或「纯文本（TXT）」，一次下载整本。TXT 和纯扫描 PDF 直接下载原件。混合 PDF 导出文字时会标出缺少文字的页码。

Markdown 中的折叠区可在阅读时展开或收起。下载原件保留原始文件，导出 TXT 会按顺序写出折叠标题和正文。

HTML 原件可能含有阅读时已过滤的脚本，请只打开可信文件。

## 听书与有声剧

点 **听书** 从当前阅读位置开始，或将鼠标移到段落左侧，点耳机图标 **从本段听**。播放时正文会高亮并跟随朗读。手动滚动、翻页或跳章后，点「定位到正在念的段」恢复跟读。离开阅读器后，浮窗会继续播放。

**默认的内置中文朗读会将文本发送给百度。** 在「设置 → 听书」可换用浏览器本地语音、DSH 宿主朗读或 [dsh-xiaomi-tts](https://www.npmjs.com/package/dsh-xiaomi-tts)，也可在「HTTP 朗读订阅」粘贴 legado 朗读引擎 JSON 或从 URL 导入。云端服务会收到朗读文本，可能产生费用。

| 朗读模式   | 引擎要求                       | 可用功能                       |
| ---------- | ------------------------------ | ------------------------------ |
| 单声（T0） | 内置朗读、浏览器语音等基础引擎 | 用一个声音朗读整段             |
| 多声（T1） | 可切换同语种的多个音色         | 区分旁白和角色，为角色指定声音 |
| 入戏（T2） | 支持多声和语气指令             | 根据上下文调整台词的语气和情绪 |

使用多声或入戏模式时，点听书条上的说话人打开「演员表与纠错」，可改派当前台词、合并别名、试听和锁定音色。要保存音频，在「听书设置」点 **导出本章有声剧**。浏览器本地语音只支持播放，无法导出音频。

**章节导演** 默认关闭。需要模型帮忙辨认说话人和情绪时，在「设置 → 听书 → 章节导演」选择服务商和模型，再启用并保存。插件会把对白和邻近旁白发给所选模型。此功能独立于下方的 AI 助手工具。

## AI 助手工具

**AI 工具默认关闭。** 只想自己阅读或听书，可以跳过本节。

1. 打开「设置 → AI 工具」，选「按需」或「常驻」，检查各项权限后点 **保存**。
2. 要让助手搜书，在「书源管理」为可信且已启用的文本书源勾选 **AI 搜索**。这个标记只影响助手，书架搜索无需勾选。
3. 在 DSH 对话里试试「帮我找《雾起夜航》，对比各个书源的最新章」，或「看看我书架上哪些书还没开始读」。

「按需」会在助手加载 `dshnovel-reading` 技能后提供工具。也可以先发送 `/dshnovel-reading`，再发一条消息说明需求。「常驻」会在每次请求中提供已授权的工具。DSH 缺少技能服务时，「按需」会回退到「常驻」。

开启后，助手默认可搜书、读在线目录和正文、查看书架与进度、列出书源。**读取本地书目录或正文、验证书源和写入操作默认每次询问。** 获准读取的文字可能进入模型上下文，PDF 原页图片不会发送给助手。

<details>
<summary>查看六个工具、权限和使用限制</summary>
<table>
<thead><tr><th>工具</th><th>用途</th></tr></thead>
<tbody>
<tr><td><code>dshnovel_search</code></td><td>搜索标为「AI 搜索」的已启用文本书源，按书对比结果</td></tr>
<tr><td><code>dshnovel_toc</code></td><td>读取目录，获取章节编号</td></tr>
<tr><td><code>dshnovel_read</code></td><td>读取指定章节的文字，插图以文字占位</td></tr>
<tr><td><code>dshnovel_shelf</code></td><td>列出书架、加书、保存进度或移出书架</td></tr>
<tr><td><code>dshnovel_source</code></td><td>查看、验证、启停或删除书源，调整 AI 搜索范围</td></tr>
<tr><td><code>dshnovel_import_source</code></td><td>导入 legado 书源 JSON，导入后可另行验证</td></tr>
</tbody>
</table>
<p>移出书架、删除书源、调整 AI 搜索范围和导入书源只能选「禁止」或「每次询问」。DSH 无法提供审批时，需要询问的操作会被拒绝。关闭 AI 工具会保留各项权限选择。</p>
</details>

## 设置与数据

在「小说 → 设置」按名称、配置键或说明查找选项。修改后点 **保存** 即可生效，离开设置页会丢弃未保存的修改。若 DSH 未提供设置界面，打开当前 profile 的 `cordis.patch.yml`，修改本插件的 `config` 后重启 DSH。

<details>
<summary>常用配置表与默认值</summary>
<table>
<thead><tr><th>配置键</th><th>默认值</th><th>用途</th></tr></thead>
<tbody>
<tr><td><code>searchTimeoutMs</code></td><td><code>15000</code></td><td>单个书源的搜索超时，单位为毫秒</td></tr>
<tr><td><code>searchParallel</code></td><td><code>5</code></td><td>同时搜索的书源数</td></tr>
<tr><td><code>jsTimeoutMs</code></td><td><code>15000</code></td><td>书源脚本的执行时限，单位为毫秒</td></tr>
<tr><td><code>proxyUrl</code></td><td>自动探测</td><td>填代理地址或 <code>direct</code> 强制直连</td></tr>
<tr><td><code>localImportMaxBytes</code></td><td><code>52428800</code></td><td>单个本地文件导入上限，默认 50 MiB</td></tr>
<tr><td><code>cacheMaxBytes</code></td><td><code>209715200</code></td><td>目录与正文缓存上限，默认 200 MiB</td></tr>
<tr><td><code>exportDelayMs</code></td><td><code>300</code></td><td>网络书逐章导出的请求间隔，单位为毫秒</td></tr>
<tr><td><code>ttsDefaultEngine</code></td><td><code>builtin:baidu</code></td><td>默认朗读引擎，优先使用本书已选的引擎</td></tr>
<tr><td><code>ttsDefaultRate</code></td><td><code>1</code></td><td>初始语速，可选 0.5 到 3 倍，之后按书记住</td></tr>
<tr><td><code>ttsDefaultVolume</code></td><td><code>0.8</code></td><td>初始音量，可选 0 到 1，之后按书记住</td></tr>
<tr><td><code>ttsCacheMaxBytes</code></td><td><code>134217728</code></td><td>合成音频缓存上限，默认 128 MiB</td></tr>
<tr><td><code>ttsPrefetchParagraphs</code></td><td><code>10</code></td><td>预取下一章的段数，填 <code>0</code> 关闭跨章预取</td></tr>
<tr><td><code>agentTools</code></td><td><code>off</code></td><td><code>off</code> 关闭、<code>on-demand</code> 按需、<code>always</code> 常驻</td></tr>
<tr><td><code>dataDir</code></td><td><code>$DSH_HOME/novel/</code></td><td>数据目录</td></tr>
<tr><td><code>apiAllowHosts</code></td><td>不追加</td><td>允许在本机访问接口的额外主机名</td></tr>
</tbody>
</table>
<p><code>dataDir</code> 和 <code>apiAllowHosts</code> 只能在 <code>cordis.patch.yml</code> 里修改，重启 DSH 后生效。完整取值和校验规则见<a href="packages/server/src/config.ts">配置定义</a>，逐项授权的默认值见<a href="packages/shared/src/config-names.ts">工具权限表</a>。</p>
</details>

- **本机存储**　书源、书架、进度、缓存和本地书副本默认保存在 `$DSH_HOME/novel/`。未设置 `DSH_HOME` 时为 `~/.dsh/novel/`。**从书架删除本地书会同时删除书库副本和进度**，你导入时选择的原文件不受影响。
- **登录信息**　在「书源管理 → ⋯ → 登录态」可为书源设置 Cookie。书源与朗读引擎的登录信息保存在数据目录的 `secrets.json`，请勿分享。导出朗读订阅时会去掉登录态，但会保留订阅自带的静态请求头 `header`，分享前请检查。
- **联网权限**　搜索和在线阅读会按书源规则访问站点。局域网访问和 WebView 默认关闭。仅对可信书源在「书源管理 → ⋯ → 权限」里按需勾选并保存。撤销后，下一次请求即受限制。

## 常见问题

**安装后看不到「小说」？** 确认安装和启动使用同一个 profile，重启 DSH。没有图形界面的 profile 不显示侧栏。从源码安装时，确认已运行 `pnpm build` 并链接到 `packages/plugin`。

**搜不到书，怎么判断是哪家书源出了问题？** 在结果页底部展开「按源看」，查看各书源的错误码和原文。回到「书源管理」，找到对应书源点「试跑」。网络失败可能显示「待复核」，可以稍后重试。若提示规则不支持，请查看报错的规则段，或换用其他书源。

**浏览器能访问，所有书源却都报网络错误？** 到「设置 → 网络」填写可用的代理地址，例如 `http://127.0.0.1:7897`。留空时沿用启动时的探测结果，依次检查环境变量、Windows 系统代理，最后尝试直连。

**提示 WebView 未获授权或不可用？** 「未获授权」时先核对该书源的[联网权限](#设置与数据)。「不可用」时确认运行 DSH 的电脑装有 Edge 或 Chrome。部分依赖移动端专有功能的书源无法运行。

**搜得到书，目录却是空的？** 在目录里点「重试」可立即重新获取。前一章或后一章加载失败时，可以单独重试对应方向。

**本地书太大，无法导入？** 单个文件默认上限为 50 MiB。可在「设置 → 存储上限」调整「本地文件导入上限」，保存后再导入。

## HTTP API

插件在 DSH 的 Web 服务下提供 `/novel-api`。在运行 DSH 的电脑上，将 `<端口>` 替换成实际服务端口，即可检查插件是否加载。

```sh
curl "http://127.0.0.1:<端口>/novel-api"
```

正常响应中包含 `"ok":true` 和 `"name":"dsh-novel"`。完整的请求方法、路径和参数见[路由定义](packages/shared/src/wire-routes.ts)。

<details>
<summary>常用读取接口与 403 排查</summary>
<p>以下路径都以 <code>/novel-api</code> 开头。</p>
<table>
<thead><tr><th>请求</th><th>用途</th></tr></thead>
<tbody>
<tr><td><code>GET /sources</code></td><td>查看书源及状态</td></tr>
<tr><td><code>GET /shelf</code></td><td>查看书架与进度</td></tr>
<tr><td><code>GET /search?keyword=…</code></td><td>按关键词搜索</td></tr>
<tr><td><code>GET /toc?sourceId=…&amp;url=…</code></td><td>读取目录，追加 <code>&amp;refresh=1</code> 可重新获取</td></tr>
<tr><td><code>GET /chapter?sourceId=…&amp;url=…&amp;index=0</code></td><td>读取第一章，章节索引从 0 开始</td></tr>
</tbody>
</table>
<p>接口只接受本机回环请求。若返回 403，请检查访问地址和错误原文。默认允许 <code>localhost</code>、<code>127.0.0.1</code> 和 <code>[::1]</code>，请求携带的 <code>Origin</code> 和 <code>Referer</code> 必须同源。DSH 识别出已登录身份时，只允许所有者访问。</p>
<p>若错误明确指出自定义主机名不在名单内，可在 <code>apiAllowHosts</code> 中添加自己控制的本机别名，如 <code>[&quot;dsh.local&quot;]</code>，然后重启 DSH。添加别名不会开放远程访问。</p>
</details>

## 兼容性

DSH 安装范围为 `>=0.2.2-rc.1 <0.5.0-0`。安装范围和实测记录分别以[插件清单](packages/plugin/package.json)的 `engines.dsh` 和 `xrn1997.dshReleases` 为准。

<details>
<summary>已在真机验证的 DSH 版本</summary>
<p>0.2.2-rc.1、0.2.2-rc.3、0.2.2-rc.5、0.2.3-alpha.4、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4、0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-rc.1、0.4.0-rc.2、0.4.1-alpha.1、0.4.1-alpha.2</p>
</details>

## 反馈与贡献

遇到问题或有功能建议，欢迎提交 [GitHub Issue](https://github.com/xrn1997/dsh-novel/issues)。报告问题时请附上 DSH 和插件版本、复现步骤和错误原文。提交前请移除令牌、Cookie 和私人书籍内容。

[开发指南](AGENTS.md) · [架构](ARCHITECTURE.md) · [决策记录](docs/adr/README.md) · [书源兼容清单](tests/legado-coverage/matrix.ts) · [Apache-2.0 许可](LICENSE)

书源兼容参考 [legado](https://github.com/gedoor/legado) 和 [legado-with-MD3](https://github.com/HapeLee/legado-with-MD3)，UMD 文件识别参考 [UMD 格式解析](https://zhuanlan.zhihu.com/p/572973436)。
