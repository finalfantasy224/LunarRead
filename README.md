# 月读 LunarRead

> 自托管的聚合电子书阅读器。一个地址，手机、平板、电脑、电视盒子都能打开；搜索结果来自多个书源，
> 书架和阅读进度跟着账号走。

![CI](https://github.com/finalfantasy224/LunarRead/actions/workflows/ci.yml/badge.svg)
![License](https://img.shields.io/badge/license-MIT-blue)

月读的形态对标 LunaTV：**整个软件是一个自托管的 Web 服务**，浏览器就是客户端，
不需要为每个系统单独打包。装在一台常开的机器（NAS、树莓派、旧笔记本、云主机）上，
全家设备用浏览器访问同一个地址即可，也可以「添加到主屏幕」当 App 用。

- 多书源聚合搜索：一次搜索同时查内置公版书源和自建书源，**哪个源先返回就先显示哪个**，慢源不挡路
- 书源订阅：把一整套书源放在一个网址上（JSON / base58 / base64），订阅后自动更新，一次分发全员生效
- 阅读器：EPUB / TXT / Markdown 整本解析，分章书源按章在线抓取；目录、字号、行距、主题、书内查找
- 书架与进度：进度按账号同步，换设备接着读
- 多用户与后台：管理员初始化，可开关注册；后台能改站点名与公告、增删用户、改密、强制下线、导出/导入备份、一键清空
- 搜索历史：最近 10 个关键词留在本地，输入框聚焦即可复用
- PWA：可安装、离线缓存界面外壳；Docker 一键部署

| 发现（桌面） | 搜索聚合 | 阅读器 |
|---|---|---|
| ![](docs/screenshot-home.png) | ![](docs/screenshot-search.png) | ![](docs/screenshot-reader.png) |

| 书籍详情 | 书架 | 书源（含订阅） |
|---|---|---|
| ![](docs/screenshot-book.png) | ![](docs/screenshot-shelf.png) | ![](docs/screenshot-sources.png) |

| 管理后台 | 后台 · 手机 |
|---|---|
| ![](docs/screenshot-admin.png) | ![](docs/screenshot-admin-mobile.png) |

| 手机 · 发现 | 手机 · 阅读 |
|---|---|
| ![](docs/screenshot-mobile-home.png) | ![](docs/screenshot-mobile-reader.png) |

## 快速开始

需要 **Node.js 22.5 或更高版本**（内置 `node:sqlite`，不需要额外数据库）。

### 方式一：一键脚本（Windows / macOS / Linux）

```bash
# macOS / Linux
./start.sh

# Windows：双击 start.cmd
```

脚本会检查 Node、首次自动装依赖、然后在浏览器打开 <http://127.0.0.1:7788>。

### 方式二：手动启动

```bash
npm install
npm start          # 默认 7788 端口
```

### 方式三：Docker（NAS / 服务器推荐）

```bash
docker compose up -d --build
# 或
docker build -t lunarread . && docker run -d --name lunarread -p 7788:7788 -v $PWD/data:/data lunarread
```

首次打开会引导创建管理员账号（第一个账号即管理员），之后在「书源」页确认要启用的书源即可开始搜索。
数据都在本地 `data/` 目录（不入版本库）；想从头再来就 `rm -rf data && npm start`。

## 全平台怎么用

| 系统 | 用法 |
|---|---|
| Windows / macOS / Linux | 浏览器打开服务地址；Chrome/Edge 地址栏右侧「安装」可变成独立桌面窗口 |
| Android / iOS | 浏览器打开后「添加到主屏幕」，从图标启动即全屏运行 |
| NAS（群晖、威联通、Unraid） | Docker 部署，局域网内任意设备访问 `http://<NAS_IP>:7788` |
| 旧电脑 / 树莓派 | 直接 `npm start`，或写成 systemd 服务常驻 |
| 电视 / 车机 | 浏览器输入地址，遥控器方向键可翻章 |

局域网访问：启动日志会打印 `局域网 http://192.168.x.x:7788`，手机连同一个 Wi-Fi 直接打开。
公网访问请放在反向代理（Nginx / Caddy）后面并启用 HTTPS，本服务只适合可信网络。

## 书源

月读只提供「书源引擎」，不内置任何盗版站。内置的四个书源都是**公版 / 开放授权**内容：

| 书源 | 内容 | 能力 |
|---|---|---|
| Project Gutenberg | 7 万余册公版书（含数百本中文古籍小说） | 搜索 / 详情 / 整本 EPUB·TXT |
| Standard Ebooks | 精校英文公版书 | 搜索 / 详情 / 分章在线阅读（站点对 EPUB 直链有人机验证，所以走单页正文） |
| 中国哲学书电子化计划（ctext） | 先秦两汉典籍全文 | 搜索可用；正文页有 Cloudflare 反爬，默认停用，配 `CTEXT_API_KEY` 后可读 |
| 古诗文网 | 诗词曲赋与古文 | 搜索 / 详情 / 分章在线阅读（原文，不含译文） |

### 书源订阅

和 LunaTV 的「配置订阅」同一个思路：把整份书源配置放到一个可访问的网址上，别人订阅这个地址即可。
内容支持三种编码，服务端会依次尝试：

1. 明文 JSON（数组，或 `{sources:[...]}` / `{bookSources:[...]}`）
2. base58 编码后的 JSON（LunaTV 同款，便于分享时避免直接暴露明文）
3. base64（标准或 URL-safe）

在「书源 → 订阅书源」里填地址（可选名称、自动更新开关）。订阅后：

- 手动「更新」会重新拉取并**整份替换**它导入的书源；同一个站点地址的源 **id 保持稳定**，
  所以书架里的书不会被「换源」弄丢（早期版本导入的随机 id 也会被沿用）
- 开启自动更新后，服务端每 30 分钟扫一次，超过 6 小时没检查的订阅会自动同步
- 抓取失败**不会**破坏已有书源，订阅行会显示失败原因，方便排查
- 删除订阅会连带删掉它导入的书源；确实消失的源，书架上的书会标成「书源已失效」，
  不会打开报错，移出后重新搜索即可

> 订阅地址指向的内容由你自己提供或选择，月读不内置任何第三方书源合集。

### 导入自己的书源

「书源」页 → 「导入书源」：

1. **Legado（阅读 3.0）书源 JSON**：支持 `searchUrl`、`ruleSearch`、`ruleBookInfo`、`ruleToc`、`ruleContent`
   以及 `@css` / `@json` / `@regex` / `&&` / `||` / `{{key}}` 等常用规则语法。
   纯 JS 规则（`<js>`）暂不支持，导入时会在测试按钮里明确提示。字段说明与可运行示例见
   [docs/legado-import.md](docs/legado-import.md)。
2. **OPDS 目录**：填入 OPDS 地址（如自建 Calibre-Web、Standard Ebooks 私有 feed），即可浏览与检索。

书源是用户自己添加的，内容版权与合规责任由添加者承担；月读不会绕过登录、付费墙或验证码。
如果你只需要读公版书，保持默认四个书源即可。

## 阅读器

- 整本书源（EPUB/TXT/MD）：浏览器端解包 EPUB（`DecompressionStream`），解析 OPF/spine 目录，
  图片从压缩包里取出成 blob URL；TXT/MD 自动识别 UTF-8 / GBK / GB18030 并按章节标题分章。
- 分章书源：按章向服务端要 `/api/book/:id/chapter/:n`，服务端抓取、消毒 HTML、缓存最近 120 章，
  并预取下一章，翻页基本无等待。
- 排版：字号 16–28、行距 1.5–2.2、衬线/黑体、页宽四档、四套配色（纸 / 日 / 夜 / 护眼）。
- 操作：`←` `→` 翻章、空格下翻、`Ctrl/⌘+F` 书内查找、`Esc` 退出；手机上左右 1/4 区域轻点翻章，
  中间轻点呼出工具栏，滚动时自动收起。
- 进度：滚动比例每 1.2 秒节流上报，退出时再报一次；换设备打开同一本书自动落到原位置。

## 管理后台

管理员登录后侧栏会多出「后台」，分三块：

- **站点**：站点名（侧栏与浏览器标题）、首页公告（可关闭，改文案会重新出现）、开放注册、搜索缓存时长
- **用户**：新建用户、设为管理员、重置密码、强制下线、删除（不能删自己，至少保留一个管理员）
- **备份与数据**：数据目录与缓存占用、导出 JSON 备份（站点设置 / 订阅 / 自建书源 / 书架 / 进度 / 偏好）、
  导入备份（合并语义，按 `sourceId + key` 去重）、清空我的数据（需要输入 `RESET` 二次确认）

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址，只想本机访问设 `127.0.0.1` |
| `LUNARREAD_DATA` | `./data` | 数据目录（SQLite、缓存书文件、封面缓存） |
| `LUNARREAD_DEBUG` | 未设置 | 设为 `1` 打印请求日志与书源调试日志 |

数据都在 `data/`：`lunarread.db`（SQLite，含账号/书架/进度/书源）、`books/`（缓存或上传的书文件）、
`covers/`（封面缓存）。备份这一个目录即可；换机器把它拷过去就行。

## 和 DSH 插件的关系

同目录下的 `dsh-ebook-reader` 是配套的 DeepSeek Harness 插件（独立仓库/目录，**保持原样，未做任何改动**）：
它负责在 DSH 会话里直接打开本地 EPUB/TXT，适合随手看手里的文件；月读负责多源聚合与跨设备同步。
两者互不依赖，可以同时使用。

## 项目结构

```
lunarread/
  server/
    main.js              入口：静态资源 + API 路由
    lib/                 抓取（限速/编码/超时）、SQLite、鉴权、HTML 消毒、路由
    api/                 auth / sources / books / shelf / settings
    sources/             书源注册表 + 各书源适配器 + Legado 规则引擎
  web/
    index.html           单页外壳
    js/app.js            路由与页面装配
    js/views/            发现、搜索、详情、书架、书源、设置、登录
    js/reader/           EPUB 解析、TXT 分章、阅读器视图
    sw.js                离线缓存
  docs/CONTRACT.md       前后端与书源的接口契约
  scripts/smoke.mjs      端到端冒烟测试
```

技术选择：后端零框架（`node:http` + `node:sqlite`），前端零依赖（原生 ES Module + CSS），
生产依赖只有 `node-html-parser` 与 `iconv-lite` 两个，没有构建步骤，改完刷新即生效。

## 开发与自测

```bash
npm run dev                                   # --watch 自动重启
npm run smoke -- http://127.0.0.1:7788 账号 密码   # 端到端冒烟（含后台与订阅接口）
npm run e2e                                   # 离线端到端：自带夹具，不连外网
```

`npm run e2e` 会自己拉起假书站和一个临时数据目录的月读实例，跑完自动清理，断言 16 项：
订阅拉取 → 书源稳定 id → 搜索 → 目录 → 正文 → 加入书架 → 进度落库 → 刷新订阅后 id 不变、
书架不断链 → 后台概览与备份导出。CI 里跑的就是它。

冒烟覆盖：健康检查 → 初始化/登录 → 书源 → 中英文搜索 → 详情 → 取章/整本文件 → 加书架 →
存进度 → 重新登录后进度保持 → 统计 → 后台概览/用户/导出 → 站点配置 → 订阅接口。

### 离线夹具（不连外网也能验证书源全链路）

`scripts/fixture.mjs` 会起一个本地「假书站」，带一份现成的 Legado 书源：

```bash
# 终端 A：允许抓内网 + 起服务
LUNARREAD_ALLOW_LOCAL=1 npm start

# 终端 B：起夹具（默认 8899）
npm run fixture
```

然后在「书源 → 订阅书源」填 `http://127.0.0.1:8899/sources.json`，搜索「山海」，
应该能拿到《山海拾遗录》，点进去有三章、正文可读。整个过程不发一个外部请求，
用来验证 Legado 规则引擎、订阅、目录、正文、进度是否正常。

> `LUNARREAD_ALLOW_LOCAL=1` 只用于本地联调，它会放开内网地址校验；生产环境别开。

## 已知限制与路线图

- [x] Legado 书源规则引擎（CSS / JSONPath / 正则 / 串联 / 兜底 / 模板变量）
- [ ] Legado 书源的 JS 规则、Cookie 登录态尚未实现
- [ ] ctext 正文需要订阅 API Key（站点 Cloudflare 反爬，默认停用该源）
- [ ] 分章书源只缓存最近 120 章，暂不支持整本离线打包
- [ ] 暂无「听书」TTS 与阅读统计
- [x] 书源订阅（JSON / base58 / base64 + 定时自动更新）
- [x] 流式搜索、搜索历史、管理后台、数据备份导入
- [ ] 收藏/标签、书单分享、多用户权限细分（按用户限制可用书源）
- [ ] 定时清理章节缓存与失效封面

## 免责声明

月读是阅读工具，不存储、不分发任何受版权保护的书籍内容。内置书源均为公版或开放授权资源；
用户自行导入的书源及其抓取内容，由用户自行承担相应责任。请支持正版。

## License

[MIT](LICENSE) © 2026 finalfantasy224

内置书源指向的第三方站点，其内容版权归各自权利人所有；本项目只提供阅读工具，不存储、不分发任何书籍内容。
