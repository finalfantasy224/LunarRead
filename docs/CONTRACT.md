# 月读 LunarRead · 实现契约

自托管的聚合电子书阅读器（形态对标 LunaTV：浏览器访问、多用户、多源聚合）。
本文是前后端与书源适配器之间的**唯一接口依据**，改接口必须先改本文件。

## 0. 技术约束

- **零构建**：`web/` 是原生 ES Module + CSS，浏览器直接加载，没有打包步骤。
- **后端零框架**：`node:http` 手写路由，数据库用 `node:sqlite`（Node ≥ 22.5 内置）。
- **依赖只有两个**：`node-html-parser`（HTML 抓取解析）、`iconv-lite`（GBK/Big5 解码）。
- 代码风格：ESM，2 空格缩进，函数式为主，中文注释可选，标识符与 API 字段一律英文小驼峰。
- 所有文件 UTF-8。

## 1. 目录

```
lunarread/
  server/main.js            # 入口：http server + 静态资源 + 路由挂载
  server/lib/{db,auth,http,router,sanitize,util}.js
  server/api/*.js           # 按域拆分的路由处理函数
  server/sources/index.js   # 书源注册表 + 聚合搜索
  server/sources/*.js       # 各书源适配器
  web/index.html
  web/css/app.css
  web/js/app.js             # 前端路由 + 状态
  web/js/api.js             # 后端调用封装
  web/js/views/*.js         # 页面视图
  web/js/reader/*.js        # 阅读器（EPUB 解析、章节渲染、排版设置）
  web/sw.js, web/manifest.webmanifest
  data/                     # 运行时数据（sqlite、缓存文件），不入库
```

## 2. 数据模型（SQLite，`data/lunarread.db`）

```sql
users(id INTEGER PK, username TEXT UNIQUE, pass_hash TEXT, role TEXT DEFAULT 'user',
      prefs_json TEXT DEFAULT '{}', created_at TEXT)
sessions(token TEXT PK, user_id INTEGER, created_at TEXT, expires_at TEXT)
settings(key TEXT PK, value TEXT)                     -- 全局设置，如 allowRegistration
sources(id TEXT PK, owner_id INTEGER NULL, builtin INTEGER DEFAULT 0,
        kind TEXT,            -- 'builtin' | 'legado' | 'opds'
        name TEXT, spec_json TEXT, enabled INTEGER DEFAULT 1, lang TEXT, created_at TEXT)
books(id TEXT PK, user_id INTEGER, source_id TEXT, key TEXT, title TEXT, author TEXT,
      cover TEXT, summary TEXT, lang TEXT, format TEXT,   -- 'epub'|'txt'|'stream'
      url TEXT, downloads_json TEXT,                     -- 候选下载地址（整本文件源用）
      chapters_json TEXT, total_chapters INTEGER,
      file_path TEXT, cached INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0,
      in_shelf INTEGER DEFAULT 1,                        -- 0 = 只是浏览过，不进书架
      created_at TEXT, updated_at TEXT)
progress(user_id INTEGER, book_id TEXT, chapter INTEGER, ratio REAL, locator TEXT,
         updated_at TEXT, PRIMARY KEY(user_id, book_id))
chapter_cache(book_id TEXT, idx INTEGER, title TEXT, html TEXT, fetched_at TEXT,
              PRIMARY KEY(book_id, idx))
subscriptions(id TEXT PK, owner_id INTEGER, name TEXT, url TEXT, auto_update INTEGER DEFAULT 1,
              last_check TEXT, last_status TEXT, last_error TEXT, imported_count INTEGER,
              created_at TEXT)
```

- `sources.subscription_id` 指向 subscriptions，用于「整份替换」式更新。

- 内置书源 `builtin=1, owner_id=NULL`，全局共享；用户导入的 `owner_id=<uid>`。
- `books.user_id` 归属用户；同一 source+key 在同一用户下只建一条（`UNIQUE(user_id, source_id, key)` 逻辑上保证）。

## 3. HTTP API

统一响应：成功 `{ ok: true, data: ... }`；失败 `{ ok: false, error: { code, message } }`，HTTP 状态码语义化（400/401/403/404/409/429/502）。
鉴权：cookie `lr_sid`（HttpOnly、SameSite=Lax、30 天），除 `auth/*`、`health`、静态资源外全部要求登录。
分页：`?limit=`（默认 20，最大 100）`&offset=`。

### 3.1 账号

| 方法 | 路径 | 请求 | 说明 |
|---|---|---|---|
| GET | `/api/auth/status` | – | `{initialized, user\|null, allowRegistration}` |
| POST | `/api/auth/setup` | `{username,password}` | 首次初始化管理员（已有用户则 409） |
| POST | `/api/auth/register` | `{username,password}` | 需 `allowRegistration` |
| POST | `/api/auth/login` | `{username,password}` | 设置 cookie；同一 IP 5 分钟内失败 12 次返回 429 |
| POST | `/api/auth/logout` | – | 清 cookie |
| POST | `/api/auth/password` | `{password}` | 修改当前账号密码 |

密码用 `crypto.scryptSync` + 随机 salt，格式 `scrypt$<saltHex>$<hashHex>`。

### 3.2 书源

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/sources` | – | `{items:[{id,name,kind,builtin,enabled,lang,capabilities,note,bookCount}]}` |
| POST | `/api/sources/import` | `{kind:'legado'\|'opds', payload}` | `{imported:[{id,name}], failed:[{name,error}]}` |
| PATCH | `/api/sources/:id` | `{enabled?,name?}` | 更新后的源 |
| DELETE | `/api/sources/:id` | – | `{ok}`（内置源不可删，只能禁用） |
| POST | `/api/sources/:id/test` | – | `{ok, message, sample?}` |
| GET | `/api/sources/:id/raw` | – | 原始书源 JSON（legado） |

书源项多了 `subscriptionId` 字段（来自订阅的源带这个值，前端据此打「订阅」徽章）。

### 3.2.1 书源订阅

LunaTV 式做法：把整份书源配置放在一个 URL 上（明文 JSON / base58 / base64），订阅后自动更新。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/subscriptions` | `{items:[{id,name,url,autoUpdate,lastCheck,lastStatus,lastError,sourceCount}]}` |
| POST | `/api/subscriptions` | `{url,name?,autoUpdate?}`，创建后立即同步 → `{subscription, imported, failed}` |
| POST | `/api/subscriptions/:id/refresh` | 重新同步；失败返回 400 且**保留旧源** |
| POST | `/api/subscriptions/:id/test` | 只抓取+解码不写库 → `{ok,format,count,sample}` |
| POST | `/api/subscriptions/test` | `{url}`，未保存地址试抓 |
| PATCH | `/api/subscriptions/:id` | `{name?,autoUpdate?}` |
| DELETE | `/api/subscriptions/:id` | 连带删除它导入的源 |

- 服务端每 30 分钟扫一次，`auto_update=1` 且超过 6 小时未检查的订阅会自动同步。
- 同步语义是「整份替换」，但**同一 `bookSourceUrl` 的源沿用原 id**（新站点的 id 由
  `sha1(bookSourceUrl)` 派生，形如 `legado-<订阅短 id>-<hash10>`），所以订阅刷新不会让书架断链；
  早期随机 id 也会按 URL 匹配沿用。
- 源消失时：书架里挂在该源上的书会被标 `broken:true`（见 3.5 书架接口），不会静默丢数据。

### 3.3 搜索与发现

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/search?q=&sources=all\|id,id&limit=` | `{query, tookMs, groups:[Group]}` |
| GET | `/api/explore?sources=all\|id,id` | `{groups:[Group]}` 各源推荐/最新 |
| GET | `/api/search/stream?q=&sources=&limit=` | SSE：`start` → 每个源一条 `group` → `done`，每 15s 一行 `: ping` 心跳；客户端断开即停止推送 |
| GET | `/api/settings` | `{allowRegistration, version}` |
| PUT | `/api/settings` | `{allowRegistration}`，仅管理员 |

`Group = { sourceId, sourceName, sourceKind, error:null|string, items:[BookCard] }`

```ts
BookCard = {
  id: string,        // 稳定 ID：`${sourceId}~${base64url(key)}`
  sourceId: string,
  key: string,       // 源内标识
  title: string,
  author: string,
  cover: string|null,
  format: 'epub'|'txt'|'stream',
  size: number|null,       // 字节，未知为 null
  summary: string|null,
  url: string|null,        // 源站原始链接
  lang: string|null
}
```

### 3.4 书籍与阅读

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/api/book/:id` | `{book: Book, inShelf, progress}` |
| GET | `/api/book/:id/chapter/:idx` | `{index,title,html,prev,next,total}`（stream 源） |
| GET | `/api/book/:id/file` | 二进制原文件（epub/txt，file 源） |
| POST | `/api/book/:id/cache` | `{cached, size}` 服务端落盘 |

```ts
Book = {
  id, sourceId, sourceName, title, author, cover, summary, lang, format,
  url, totalChapters,
  mode: 'stream'|'file',
  chapters: [{ index, title, key }],   // stream 源必填；file 源可为空（前端解析）
  fileUrl: string|null,                // mode==='file' 时直接可用
  cached: boolean
}
```

规则：
- `format='epub'|'txt'` → `mode='file'`，前端拿原始文件自己解析排版；下载失败会依次尝试 `downloads` 里的候选地址。
- `format='stream'` → `mode='stream'`，前端按章拉 `/chapter/:idx`，服务端抓取、净化、缓存（每本保留最近 120 章）。
- 正文字数下限按语种：中文 8 字（五言绝句只有 20 字），其它 40 字。
- 章节抓取失败返回 502 并带 `error.code='SOURCE_FAILED'`，前端显示重试。

### 3.5 书架与进度

| 方法 | 路径 | 请求 |
|---|---|---|
| GET | `/api/shelf` | – → `{items:[BookCard & {bookId, addedAt, progress, chapterTitle, totalChapters, pinned, broken}]}` |
| POST | `/api/shelf` | `{id}`（BookCard.id）→ `{bookId}` |
| DELETE | `/api/shelf/:bookId` | – |
| PATCH | `/api/shelf/:bookId` | `{pinned?}` |
| POST | `/api/shelf/upload?name=<文件名>` | raw body 二进制 → `{bookId}` |
| POST | `/api/progress` | `{bookId, chapter, ratio, locator?}` |
| GET | `/api/progress/:bookId` | – |
| GET | `/api/prefs` / `PUT /api/prefs` | 阅读排版偏好 |

### 3.5.1 管理后台（仅 admin）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/overview` | 站点设置 + 统计 + 版本 + 数据目录 |
| PUT | `/api/admin/site` | `{siteName?,announcement?,allowRegistration?,searchCacheTtlHours?}` |
| GET | `/api/admin/users` | 用户列表（含书架本数与最后阅读时间） |
| POST | `/api/admin/users` | `{username,password,role}` |
| PATCH | `/api/admin/users/:id` | `{role?,password?}`（改密会踢掉该用户会话） |
| DELETE | `/api/admin/users/:id` | 不能删自己，至少保留一个管理员 |
| POST | `/api/admin/users/:id/logout` | 强制下线 |
| GET | `/api/admin/export` | 下载 JSON 备份（站点设置/订阅/自建源/书架/进度/偏好） |
| POST | `/api/admin/import` | `{payload}` 导入备份 |
| POST | `/api/admin/reset` | `{confirm:'RESET'}` 清空当前用户的书架/进度/自建源/订阅与缓存文件 |
| GET | `/api/site` | 公开：`{siteName,announcement,allowRegistration}` |

### 3.6 杂项

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/img?url=` | 图片代理（仅 http/https，禁内网，带缓存与 `Cache-Control`） |
| GET | `/api/book/:id/refresh` | 强制刷新目录 |
| GET | `/api/health` | `{ok:true, version, uptime}`（公开） |
| GET | `/api/stats` | `{sources, shelf, cachedBytes, users}` |

## 4. 书源适配器接口

每个 `server/sources/<id>.js` 导出：

```js
export const meta = {
  id: 'gutenberg',                    // 唯一，小写
  name: 'Project Gutenberg',
  kind: 'builtin',
  lang: 'en',                         // 'zh' | 'en' | 'multi'
  capabilities: ['search','detail','chapter','file','explore'],
  note: '公版书，EPUB/TXT 直链',
  enabledByDefault: true,             // 可选：false 表示首次入库默认停用（受反爬限制的源）
};

export async function search({ q, limit, ctx })  // → [BookCard(不含 id)]
export async function detail({ key, ctx })       // → Book(不含 id/sourceId)
export async function chapter({ key, chapterKey, ctx }) // stream 源必须实现
export async function explore({ limit, ctx })    // 可选：书城列表
```

`ctx` 由 `server/sources/index.js` 提供：

```js
ctx.fetch(url, {
  method = 'GET', headers = {}, body = null,
  as = 'text',            // 'text' | 'bytes'
  charset = null,         // 'gbk' 等，null 时看响应头/meta 自动判定
  timeoutMs = 20000,
  referer = null,
}) → { status, ok, url, headers, text?, bytes?, json? }
ctx.log(level, message)   // 写服务端日志（会带上书源 id）
ctx.limit                 // 单次请求上限（默认 12）
```

约束：**超时 ≤ 20s、单次搜索最多 limit 条、抓取有并发上限（3）与 250ms 最小间隔**；
Node 内置 fetch 在部分跨境线路会稳定失败，`ctx.fetch` 已内置「node:https + IPv4」兜底通道，适配器无需关心；
不得绕过登录/付费/防盗链；403/验证码一律返回可读错误而不是抛栈。
返回的 HTML 一律经 `ctx.clean(html)` → 纯文本安全 HTML（服务端已消毒）。

## 5. Legado 书源引擎（`server/sources/legado.js`）

支持阅读 3.0 书源 JSON 的核心规则子集：

- `searchUrl` + `ruleSearch{bookList,name,author,kind,intro,coverUrl,bookUrl,lastChapter,wordCount}`
- `ruleBookInfo{name,author,intro,coverUrl,tocUrl}`
- `ruleToc{chapterList,chapterName,chapterUrl}`
- `ruleContent{content}`
- 规则语法：`@css:` 默认 CSS，`@json:` JSONPath，`@regex:` 正则，`&&` 串联、`||` 兜底、`{{}}` 变量（`$.page`/`$.keyword`）、`{{baseUrl}}` 等
- 请求头、`charset`、POST 搜索、`{{key}}` 编码

不支持的字段（JS 规则等）在测试接口里明确报「不支持」。

## 6. 前端规范

- 视觉：深色「夜读」为主，暖白文字 + 琥珀强调色 `--accent:#e8b06a`；亮色主题可切换。
- 断点：手机（<720）底部 Tab 导航；桌面（≥720）左侧侧栏。
- 触控目标 ≥ 44px；所有列表骨架屏（skeleton），错误有重试。
- 阅读页：整页沉浸，点中间区域呼出顶栏/底栏；进度条可拖动；`← →` 翻章，`Esc` 退出。
- 状态全部走 `/api`，不做本地假数据；`localStorage` 只放 UI 偏好（不存书内容）。
- 首次进入未初始化 → 引导创建管理员账号。

## 7. 本地联调开关

- `LUNARREAD_ALLOW_LOCAL=1`：允许抓取 localhost/内网地址，用于给书源写本地 fixture（默认关闭，避免 SSRF）。
- `LUNARREAD_DEBUG=1`：打印请求日志和书源调试日志。
- 空库冒烟：`node scripts/smoke.mjs http://127.0.0.1:7788 <用户名> <密码>`。

## 8. 验收

```bash
npm start                # http://127.0.0.1:7788
curl -s localhost:7788/api/health
```

必须通过：初始化账号 → 搜索「红楼梦」「pride and prejudice」有结果 → 打开详情 → 阅读一章 →
加书架 → 退出重登进度还在 → 手机宽度 375px 布局不破 → Docker 构建成功。
