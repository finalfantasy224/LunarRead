# 导入 Legado（阅读 3.0）书源

月读实现了阅读 3.0 书源规则的一个可用子集。你可以把现成的书源 JSON（单条对象或数组）整段贴进
「书源」页 →「导入书源」，也可以自己写一条。

> 书源由你自行添加和选择，内容合规与版权责任由添加者承担。月读不提供盗版书源，也不会绕过登录、
> 付费墙或验证码。

## 支持什么

| 字段 | 说明 |
|---|---|
| `bookSourceName` | 书源名称（展示用） |
| `bookSourceUrl` | 站点根地址，用于补全相对链接 |
| `searchUrl` | 搜索地址，`{{key}}` 会被替换成 URL 编码后的关键词，`{{page}}` 为页码 |
| `ruleSearch.bookList` | 搜索结果的列表选择器 |
| `ruleSearch.name/author/bookUrl/coverUrl/intro/kind` | 各字段规则（`bookUrl` 必须是能点进详情页的链接） |
| `ruleBookInfo.name/author/intro/coverUrl/tocUrl` | 详情页字段；`tocUrl` 留空则目录取详情页本身 |
| `ruleToc.chapterList/chapterName/chapterUrl` | 目录页规则 |
| `ruleContent.content` | 正文规则 |

规则语法：

- `@css:` 前缀可省略，默认就是 CSS 选择器；`@json:` JSONPath；`@regex:` 正则取第一个分组
- `@attr:href` / `@text` / `@ownText` 取属性或文本
- 多级串联 `A@B`、拼接 `A&&B`、兜底 `A||B`
- `{{key}}`、`{{baseUrl}}`、`{{$.x}}` 模板变量

**不支持**：`<js>` 内联脚本规则、`<js>` 拼接的正则、需要登录态/Cookie 的站点。导入时会逐条校验，
失败的条目在弹窗里给出原因。

## 一个能直接跑通的例子

下面这条源指向一个公开的示例站点结构（`https://example.org`），把地址与选择器换成你自己的即可：

```json
{
  "bookSourceName": "示例书源",
  "bookSourceUrl": "https://example.org",
  "bookSourceLanguage": "zh",
  "searchUrl": "https://example.org/search?q={{key}}",
  "ruleSearch": {
    "bookList": ".book-item",
    "name": ".book-name",
    "author": ".book-author",
    "bookUrl": ".book-name@href",
    "coverUrl": "img@src",
    "intro": ".book-intro"
  },
  "ruleBookInfo": {
    "name": "h1.title",
    "author": ".author",
    "intro": ".intro",
    "coverUrl": "img.cover@src",
    "tocUrl": ""
  },
  "ruleToc": {
    "chapterList": ".chapter-list a",
    "chapterName": "@text",
    "chapterUrl": "@href"
  },
  "ruleContent": {
    "content": "#content"
  }
}
```

调试建议：

1. 先在书源页点「测试」，能搜到东西才算通；
2. 打开一本，看目录条数与正文是否正常；
3. 失败时把 `LUNARREAD_DEBUG=1` 打开看服务端日志，那里会打印具体是哪条规则没命中；
4. 本地站点可以临时用 `LUNARREAD_ALLOW_LOCAL=1 npm start` 允许抓取 127.0.0.1。

## OPDS 目录

除了 Legado 书源，也可以在「导入书源」里选 OPDS，填入目录地址（例如自建 Calibre-Web 的
`/opds`、或任何标准 OPDS 1.2 / 2.0 服务）。月读会解析 Atom 条目并支持一层分页。
