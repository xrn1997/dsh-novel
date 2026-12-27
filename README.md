# dsh-novel

[![npm version](https://img.shields.io/npm/v/@xrn1997/dsh-novel.svg)](https://www.npmjs.com/package/@xrn1997/dsh-novel)
[![Tested with DSH 0.2.2-rc.1 … 0.4.0-rc.1](https://img.shields.io/badge/DSH-0.2.2--rc.1%20%E2%80%A6%200.4.0--rc.1-brightgreen)](#兼容性)
[![CI](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xrn1997/dsh-novel/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

在 **DeepSeek Harness（DSH）** 里看小说、读文档、听书。打开本地文件就能读，也可以导入自己的 [legado](https://github.com/gedoor/legado) 书源，跨站搜索同一本书。

![《雾起夜航》双页阅读，鼠标悬停时段落左侧显示耳机按钮](docs/screenshots/screenshot-04.png)

## 安装

需要 Node.js 24 或更高版本和[兼容的 DSH](#兼容性)。把 `<profile>` 换成你正在使用的配置名称。

```sh
dsh plugin --profile <profile> add @xrn1997/dsh-novel
```

重启 DSH，打开左侧栏的 **小说**。升级后也请重启。

<details>
<summary>用 GitHub 发布包安装、从源码运行或卸载</summary>

从 [GitHub Releases](https://github.com/xrn1997/dsh-novel/releases/latest) 下载 `dsh-novel.tgz`，在下载目录执行以下命令。

```sh
dsh plugin --profile <profile> add ./dsh-novel.tgz
```

从源码运行时，先在仓库根目录执行 `pnpm install` 和 `pnpm build`，再用 `dsh plugin --profile <profile> add link:<仓库路径>/packages/plugin` 挂载。直接安装 Git 仓库会缺少构建产物。

卸载用 `dsh plugin --profile <profile> remove @xrn1997/dsh-novel`。

</details>

## 读第一本书

**读本地文件**　点「书架 → 导入本地书籍」，选择 TXT、EPUB、PDF、Markdown、HTML 或 DOCX。文件在本机处理，无需书源。缺图或文字提取不完整时，可在「导入说明」查看原因。

**找网络小说**　插件不内置书源。在「书源管理」拖入书源 JSON 文件或粘贴内容，点「待办」验证。回到书架搜书名或作者，展开结果对比各站的最新章。也可以去「书城」按分类挑书。

**回到书架**　书架按最近阅读排序，自动保存进度。搜索时可以离开页面，回来点「本轮搜索」查看结果。

<details>
<summary>查看书架、书城和书源管理</summary>

![书架筛选、阅读进度与本地导入入口](docs/screenshots/screenshot-03.png)

![书城按书源和分类展示书单](docs/screenshots/screenshot-01.png)

![书源管理中的验证状态和 AI 搜索选项](docs/screenshots/screenshot-02.png)

</details>

## 阅读与下载

点右上角 **Aa** 调整字号、行距和纸色，切换连续滚动或翻页。翻页时可用方向键、空格或滚轮。桌面端按 `Alt+M` 进入摸鱼模式，正文会变成会话，目录变成文件列表。再按一次就能切回来。

| 文件                       | 阅读方式                                                                         |
| -------------------------- | -------------------------------------------------------------------------------- |
| TXT                        | 按标题分章，支持 UTF-8 和 GBK。                                                  |
| EPUB、Markdown、HTML、DOCX | 文档排版保留标题、表格、插图和内链。想翻页时切到小说排版，两种版式共用进度。     |
| PDF                        | 默认显示原页，可缩放和跳页。点「重排」按文字阅读。需无密码文件，扫描页不做 OCR。 |

点 **下载** 可保存本地原件或整本 TXT。TXT 和纯扫描 PDF 直接下载原件。网络书可按章节范围导出 TXT。

<details>
<summary>查看 PDF 原版、文档排版与摸鱼模式</summary>

![PDF 原版显示《海岛手记》的插图和版面，顶部可切换文字重排](docs/screenshots/screenshot-09.png)

![Markdown 文档中的引用和表格，下载菜单可选原件或纯文本](docs/screenshots/screenshot-10.png)

![摸鱼模式以会话展示正文，右侧文件列表可跳章](docs/screenshots/screenshot-08.png)

</details>

## 听书

点 **听书** 从当前位置开始，或把鼠标移到段落左侧，点耳机图标从该段起听。离开阅读器后，浮窗会继续播放。手动翻页后，点「定位到正在念的段」恢复跟读。

在「设置 → 听书」选择内置中文朗读、浏览器本地语音、HTTP 朗读订阅或宿主语音服务。支持多音色的引擎可为角色分配声音，在演员表里纠正台词归属。听书设置中还可以导出整章有声剧。

<details>
<summary>查看演员表和跨页面续听</summary>

![跟读高亮、听书控制和演员表](docs/screenshots/screenshot-06.png)

![回到书架后，浮窗显示正在朗读的段落](docs/screenshots/screenshot-07.png)

</details>

## AI 助手与隐私

AI 工具默认关闭。在「设置 → AI 工具」选择「按需」或「常驻」，核对权限后保存。要让助手找书，还需在「书源管理」为启用的书源勾选 **AI 搜索**。然后可以试试「帮我找《雾起夜航》，对比各个书源的最新章」。

- 书架、进度、登录信息和本地书默认保存在 `$DSH_HOME/novel/`，未设置时为 `~/.dsh/novel/`。**从书架删除本地书会删除书库副本**，请保留原件。
- 在线阅读会访问书源。局域网和 WebView 默认关闭，只给可信书源授权。下载的 HTML 原件可能含有阅读时已过滤的脚本。
- 云端朗读会把文本发给语音服务。可选的章节导演会把对白和邻近旁白发给所选模型。助手读取本地书默认每次询问，获准后正文可能进入模型上下文。

## 常见问题

**看不到「小说」入口？** 确认安装和启动使用同一 profile，并重启 DSH。没有图形界面的 profile 不显示侧栏。

**搜不到书或目录为空？** 在结果页底部点「按源看」，查看每个书源的错误。可在「书源管理」单独试跑，网络错误可检查「设置 → 网络」中的代理。空目录可直接点「重试」。

**书源提示 WebView 未获授权？** 在「书源管理 → ⋯ → 权限」中按需开启。本机需安装 Edge 或 Chrome。部分依赖移动端专有功能的书源无法运行。

<details>
<summary>查看设置界面</summary>

![小说设置中的分区导航、参数与保存按钮](docs/screenshots/screenshot-05.png)

</details>

## 兼容性

DSH 安装范围为 `>=0.2.2-rc.1 <0.5.0-0`。范围和实测记录来自[插件清单](packages/plugin/package.json)的 `engines.dsh` 和 `xrn1997.dshReleases`。

<details>
<summary>已在真机验证的 DSH 版本</summary>

0.2.2-rc.1、0.2.2-rc.3、0.2.2-rc.5、0.2.3-alpha.4、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3、0.3.0-rc.4、0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-rc.1

</details>

[更新日志](CHANGELOG.md) · [问题反馈](https://github.com/xrn1997/dsh-novel/issues) · [开发指南](AGENTS.md) · [架构](ARCHITECTURE.md) · [接口](packages/shared/src/wire-routes.ts) · [配置](packages/server/src/config.ts) · [Apache-2.0](LICENSE)

书源兼容参考 [legado](https://github.com/gedoor/legado) 和 [legado-with-MD3](https://github.com/HapeLee/legado-with-MD3)，UMD 文件识别参考 [UMD 格式解析](https://zhuanlan.zhihu.com/p/572973436)。
