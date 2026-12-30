/**
 * 阅读 3.0（Legado）书源 → LunarRead 适配器
 * ==========================================================================
 * 用法：
 *   const adapter = createLegadoAdapter(spec);       // spec 就是一份阅读 3.0 书源 JSON
 *   await adapter.search({ q, limit, ctx });         // → BookCard[]
 *   await adapter.detail({ key, ctx });              // → Book（format:'stream'）
 *   await adapter.chapter({ key, chapterKey, ctx }); // → { title, html }
 *   await adapter.test({ ctx });                     // → { ok, message, sample }
 *
 * 支持的字段
 *   bookSourceName / bookSourceUrl / bookSourceLanguage / bookSourceGroup
 *   searchUrl（可带 {{key}} {{keyword}} {{page}} {{baseUrl}}）、httpMethod
 *   searchUrl 的 ','+JSON body 写法（阅读的 POST 搜索惯例）：
 *     "/api/search,{\"key\":\"{{key}}\",\"page\":1}"
 *   header（JSON 字符串或 { 键: 值 } 对象，容忍注释/单引号/尾逗号）
 *   ruleSearch{bookList,name,author,kind,intro,coverUrl,bookUrl,lastChapter,wordCount}
 *   ruleBookInfo{name,author,intro,coverUrl,tocUrl}
 *   ruleToc{chapterList,chapterName,chapterUrl}
 *   ruleContent{content}
 *   exploreUrl（只支持静态 "分类::链接" 或单个链接的写法）
 *
 * 不支持（会通过 test() 返回「不支持」而不是抛英文栈）
 *   <js> 规则、@js:、{{}} 里的运算与方法调用、翻页目录 nextTocUrl 里的动态规则、
 *   登录/付费站点（需要 cookie 的站点请在 header 里自行带上）
 *
 * 设计约束
 *   - 所有网络访问都走 ctx.fetch（限速/超时/编码统一在 lib/fetch.js）
 *   - 不读写全局状态：同一个 spec 可以并发构造多个适配器
 *   - 相对地址一律补全为绝对地址，作为 BookCard.key / chapter key
 */

import { parse as parseHtml } from 'node-html-parser';
import {
  checkUnsupported,
  cleanText,
  evalHtml,
  evalList,
  evalString,
  isRuleError,
  parseDocument,
  renderTemplate,
  resolveUrl,
  validateRule,
} from './rules.js';

const TIMEOUT_MS = 20000;
const UNSUPPORTED_TAGS = /<\/?\s*(js|xpath)[\s>]/i;

/* ============================ 工具 ============================ */

function slugOf(value) {
  return String(value || '')
    .replace(/^https?:\/\//i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 40) || 'legado';
}

function hostOf(value) {
  try {
    return new URL(String(value)).hostname.replace(/^www\./, '');
  } catch {
    return String(value || '').trim();
  }
}

/** 宽松 JSON 解析：容忍 //、/* *\/ 注释、单引号、裸键、尾逗号 */
export function parseLooseJson(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  const text = String(raw).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    /* 继续放宽 */
  }
  const cleaned = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/([\s{,[])\/\/[^\n]*/g, '$1') // 行内 // 注释（不会误伤 "https://…"）
    .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*)'/g, '"$1"')
    .replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function parseHeader(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [String(key), String(value)]));
  }
  const text = String(raw).trim();
  if (!text) return {};
  const parsed = parseLooseJson(text);
  if (parsed && typeof parsed === 'object') {
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [String(key), String(value)]));
  }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const hit = /^\s*([\w-]+)\s*[:=]\s*(.+?)\s*$/.exec(line);
    if (hit) out[hit[1]] = hit[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function stripHash(url) {
  return String(url || '').split('#')[0];
}

/* ============================ 主工厂 ============================ */

export function createLegadoAdapter(spec) {
  const bookSource = spec && typeof spec === 'object' ? spec : {};
  const name = String(bookSource.bookSourceName || '').trim() || hostOf(bookSource.bookSourceUrl) || '未命名书源';
  const baseUrl = String(bookSource.bookSourceUrl || '').trim();
  const lang = ['zh', 'en', 'multi'].includes(bookSource.bookSourceLanguage) ? bookSource.bookSourceLanguage : 'zh';
  const headers = parseHeader(bookSource.header);
  const charset = bookSource.charset || bookSource.searchCharset || bookSource.bookSourceCharset || null;

  const rules = {
    search: bookSource.ruleSearch || {},
    bookInfo: bookSource.ruleBookInfo || {},
    toc: bookSource.ruleToc || {},
    content: bookSource.ruleContent || {},
  };

  const meta = {
    id: slugOf(bookSource.bookSourceUrl || name),
    name,
    kind: 'legado',
    lang,
    capabilities: [
      'search',
      'detail',
      ...(rules.content.content ? ['chapter'] : []),
      ...(bookSource.exploreUrl ? ['explore'] : []),
    ],
    note: `阅读3.0 书源 · ${bookSource.bookSourceUrl || '未填写站点地址'}`,
  };

  /* ------------------------- 抓取 ------------------------- */

  async function request(ctx, url, { method = 'GET', body = null } = {}) {
    if (!ctx || typeof ctx.fetch !== 'function') throw new Error('缺少抓取上下文 ctx.fetch');
    const extra = body ? { 'content-type': body.trim().startsWith('{') || body.trim().startsWith('[') ? 'application/json' : 'application/x-www-form-urlencoded' } : {};
    const response = await ctx.fetch(url, {
      method,
      body,
      headers: { ...headers, ...extra },
      charset,
      timeoutMs: TIMEOUT_MS,
      referer: baseUrl || null,
    });
    if (!response.ok) {
      const hint = response.status === 403 ? '站点拒绝访问（403）' : response.status === 404 ? '页面不存在（404）' : `请求失败（HTTP ${response.status}）`;
      const error = new Error(`${hint}：${url}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  /** 页面 → 求值上下文（HTML 根节点 或 JSON 值） */
  function scopeOf(response, keyword, page) {
    const text = response.text || '';
    const vars = {
      key: encodeURIComponent(keyword ?? ''),
      keyword: keyword ?? '',
      page: page || 1,
      pageIndex: (page || 1) - 1,
    };
    const ctx = { baseUrl: response.url || baseUrl, vars };
    const wantsJson = typeof response.json !== 'undefined';
    const bodyLooksJson = /^\s*[{[]/.test(text);
    const contentIsJson = /json/i.test(response.contentType || '');
    if (wantsJson || contentIsJson || bodyLooksJson) {
      const value = typeof response.json !== 'undefined' ? response.json : safeJson(text);
      if (value !== undefined) {
        ctx.data = value;
        return { input: value, ctx };
      }
    }
    return { input: parseDocument(text), ctx };
  }

  function safeJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  /* ------------------------- 搜索 ------------------------- */

  function searchVars(keyword, page) {
    return {
      key: encodeURIComponent(keyword),
      keyword,
      page,
      pageIndex: page - 1,
      baseUrl,
    };
  }

  /** 解析 searchUrl：支持 ','+JSON body 的 POST 写法 */
  function splitSearchTemplate(raw) {
    const text = String(raw || '').trim();
    const at = text.indexOf(',{');
    if (at > 0) return { url: text.slice(0, at).trim(), body: text.slice(at + 1).trim() };
    return { url: text, body: null };
  }

  function buildSearch({ keyword, page }) {
    const template = splitSearchTemplate(bookSource.searchUrl);
    if (!template.url) {
      return { error: new Error('书源没有配置 searchUrl') };
    }
    const vars = searchVars(keyword, page);
    const renderedUrl = renderTemplate(template.url, { baseUrl, vars });
    if (isRuleError(renderedUrl)) return { error: new Error(renderedUrl.reason) };
    const renderedBody = template.body ? renderTemplate(template.body, { baseUrl, vars }) : null;
    if (isRuleError(renderedBody)) return { error: new Error(renderedBody.reason) };

    const method = String(bookSource.httpMethod || (renderedBody ? 'POST' : 'GET')).toUpperCase();
    return {
      url: resolveUrl(renderedUrl, baseUrl),
      method,
      body: renderedBody,
    };
  }

  function readCard(item, pageUrl, ctx, limit) {
    const pick = (rule) => (rule ? evalString(rule, item, ctx) : '');
    const bookHref = pick(rules.search.bookUrl);
    const title = pick(rules.search.name);
    if (!bookHref && !title) return null;

    const absoluteBook = bookHref ? resolveUrl(bookHref, pageUrl) : '';
    const key = absoluteBook || `title:${title}`;
    const coverRaw = pick(rules.search.coverUrl);
    const format = !rules.content.content && /\.(epub)(\?|$)/i.test(absoluteBook) ? 'epub'
      : !rules.content.content && /\.txt(\?|$)/i.test(absoluteBook) ? 'txt'
        : 'stream';

    const card = {
      key,
      title: title || '未命名',
      author: pick(rules.search.author),
      cover: coverRaw ? resolveUrl(coverRaw, pageUrl) : null,
      format,
      size: null,
      summary: pick(rules.search.intro) || null,
      url: absoluteBook || null,
      lang: lang === 'multi' ? null : lang,
    };
    const kind = pick(rules.search.kind);
    if (kind) card.kind = kind;
    const lastChapter = pick(rules.search.lastChapter);
    if (lastChapter) card.lastChapter = lastChapter;
    const wordCount = pick(rules.search.wordCount);
    if (wordCount) card.wordCount = wordCount;
    return card;
  }

  async function search({ q, limit = 12, ctx } = {}) {
    const keyword = String(q ?? '').trim();
    if (!keyword) throw new Error('搜索关键词为空');

    const built = buildSearch({ keyword, page: 1 });
    if (built.error) throw built.error;

    const response = await request(ctx, built.url, { method: built.method, body: built.body });
    const scope = scopeOf(response, keyword, 1);
    const listRule = rules.search.bookList || '';
    const items = evalList(listRule, scope.input, scope.ctx);
    if (items.length === 0) {
      ctx?.log?.('warn', `搜索「${keyword}」没有匹配到条目，bookList 规则可能需要调整`);
      return [];
    }

    const cards = [];
    const seen = new Set();
    for (const item of items) {
      if (cards.length >= Math.max(1, limit)) break;
      const card = readCard(item, response.url, scope.ctx, limit);
      if (!card || seen.has(card.key)) continue;
      seen.add(card.key);
      cards.push(card);
    }
    return cards;
  }

  /* ------------------------- 详情 + 目录 ------------------------- */

  function pickTitleFromPage(root) {
    const heading = root.querySelector('h1');
    if (heading) {
      const text = cleanText(heading.text);
      if (text) return text;
    }
    const og = root.querySelector('meta[property="og:title"]');
    if (og) {
      const text = cleanText(og.getAttribute('content'));
      if (text) return text;
    }
    const title = root.querySelector('title');
    if (title) {
      const text = cleanText(title.text);
      if (text) return text.split(/[-_|–—]\s*/).filter(Boolean)[0] || text;
    }
    return '';
  }

  function readChapters(input, ctx) {
    const listRule = rules.toc.chapterList;
    if (!listRule) return [];
    const items = evalList(listRule, input, ctx);
    const chapters = [];
    for (const item of items) {
      const title = evalString(rules.toc.chapterName || 'tag.a@text', item, ctx);
      const href = evalString(rules.toc.chapterUrl || 'tag.a@attr:href', item, ctx);
      const key = href ? resolveUrl(href, ctx.baseUrl) : '';
      if (!title && !key) continue;
      chapters.push({
        index: chapters.length,
        title: title || key || `第 ${chapters.length + 1} 章`,
        key: key || title,
      });
    }
    return chapters;
  }

  async function detail({ key, ctx } = {}) {
    const bookUrl = resolveUrl(key, baseUrl);
    if (!bookUrl) throw new Error('缺少书籍地址（bookUrl）');

    const response = await request(ctx, bookUrl, {});
    const scope = scopeOf(response, '', 1);
    const input = scope.input;

    const coverRaw = evalString(rules.bookInfo.coverUrl, input, scope.ctx);
    let title = evalString(rules.bookInfo.name, input, scope.ctx);
    if (!title && scope.ctx.data === undefined) title = pickTitleFromPage(input);
    if (!title) title = cleanText(String(key || '').split('/').filter(Boolean).pop() || '未命名');

    // 目录页：tocUrl 为空时用书籍页
    const tocRaw = evalString(rules.bookInfo.tocUrl, input, scope.ctx);
    const tocUrl = tocRaw ? resolveUrl(tocRaw, response.url) : response.url;
    let tocInput = input;
    let tocCtx = scope.ctx;
    if (tocUrl && stripHash(tocUrl) !== stripHash(response.url)) {
      const tocResponse = await request(ctx, tocUrl, {});
      const tocScope = scopeOf(tocResponse, '', 1);
      tocInput = tocScope.input;
      tocCtx = tocScope.ctx;
    }

    const chapters = readChapters(tocInput, tocCtx);

    return {
      title,
      author: evalString(rules.bookInfo.author, input, scope.ctx),
      cover: coverRaw ? resolveUrl(coverRaw, response.url) : null,
      summary: evalString(rules.bookInfo.intro, input, scope.ctx) || null,
      lang: lang === 'multi' ? null : lang,
      format: 'stream',
      mode: 'stream',
      url: response.url || bookUrl,
      tocUrl: tocUrl || null,
      totalChapters: chapters.length,
      chapters,
      fileUrl: null,
      cached: false,
    };
  }

  /* ------------------------- 正文 ------------------------- */

  function cleanChapterHtml(rawHtml) {
    if (!rawHtml) return '';
    const root = parseHtml(`<div id="lr-chapter">${rawHtml}</div>`, { comment: false });
    const box = root.querySelector('#lr-chapter') || root;
    for (const node of box.querySelectorAll('script,style,noscript,iframe,object,embed,form,input,button,select,textarea,link,meta')) {
      node.remove();
    }
    // 去掉内联事件与 javascript: 链接（其余标签/属性保留，交给上层净化）
    for (const node of box.querySelectorAll('*')) {
      const attrs = node.attributes || {};
      for (const attrName of Object.keys(attrs)) {
        const drop = /^on/i.test(attrName) || (/^href$/i.test(attrName) && /^\s*javascript:/i.test(String(attrs[attrName] || '')));
        if (!drop) continue;
        if (typeof node.removeAttribute === 'function') node.removeAttribute(attrName);
        else delete node.attributes[attrName];
      }
    }
    return box.innerHTML.trim();
  }

  function readChapterTitle(payload, ctx) {
    if (payload.data !== undefined) return '';
    const doc = payload.input;
    for (const selector of ['h1', 'h2', '.chapter-title', '.title', 'title']) {
      const node = doc.querySelector(selector);
      const text = cleanText(node?.text);
      if (text) return text.length > 120 ? text.slice(0, 120) : text;
    }
    return '';
  }

  async function chapter({ chapterKey, key, ctx } = {}) {
    const target = String(chapterKey || key || '').trim();
    if (!target) throw new Error('缺少章节地址');
    const url = resolveUrl(target, baseUrl);
    if (!/^https?:\/\//i.test(url)) throw new Error('这章的地址不是可抓取的链接');

    const response = await request(ctx, url, {});
    const scope = scopeOf(response, '', 1);
    const payload = { input: scope.input, data: scope.ctx.data };

    let html = rules.content.content ? evalHtml(rules.content.content, scope.input, scope.ctx) : '';
    if (isRuleError(html)) throw new Error(html.reason);
    html = cleanChapterHtml(html);

    if (cleanText(html).length < 2) {
      throw new Error('没有抓到正文，ruleContent.content 可能需要调整（或页面被反爬）');
    }
    return { title: readChapterTitle(payload, scope.ctx), html };
  }

  /* ------------------------- 书城/推荐（可选） ------------------------- */

  function exploreTargets() {
    const raw = String(bookSource.exploreUrl || '').trim();
    if (!raw) return [];
    if (!raw.includes('::')) return [{ name, url: raw.replace(/\{\{[^}]*\}\}/g, '1') }];
    return raw
      .split(/\r?\n/)
      .map((line) => line.split('::'))
      .filter((parts) => {
        if (parts.length < 2) return false;
        const target = parts[1].trim();
        return /^https?:\/\//i.test(target) || target.startsWith('/');
      })
      .slice(0, 3)
      .map((parts) => ({ name: parts[0].trim(), url: parts[1].trim().replace(/\{\{[^}]*\}\}/g, '1') }));
  }

  async function explore({ limit = 12, ctx } = {}) {
    const targets = exploreTargets();
    if (targets.length === 0) return [];
    const cards = [];
    const seen = new Set();
    for (const target of targets) {
      if (cards.length >= Math.max(1, limit)) break;
      const url = resolveUrl(target.url, baseUrl);
      let response;
      try {
        response = await request(ctx, url, {});
      } catch (error) {
        ctx?.log?.('warn', `书城推荐失败：${error.message}`);
        continue;
      }
      const scope = scopeOf(response, '', 1);
      for (const item of evalList(rules.search.bookList || '', scope.input, scope.ctx)) {
        if (cards.length >= Math.max(1, limit)) break;
        const card = readCard(item, response.url, scope.ctx, limit);
        if (!card || seen.has(card.key)) continue;
        seen.add(card.key);
        if (target.name && target.name !== name) card.summary = card.summary || `分类：${target.name}`;
        cards.push(card);
      }
    }
    return cards;
  }

  /* ------------------------- 自检 ------------------------- */

  /** 收集 spec 里不支持的规则（用于 test 接口明确提示，而不是静默返回空） */
  function unsupportedRules() {
    const problems = [];
    const push = (field, rule) => {
      const text = String(rule || '');
      if (!text) return;
      if (UNSUPPORTED_TAGS.test(text)) {
        problems.push(`${field} 使用了 JS/XPath 规则`);
        return;
      }
      const error = validateRule(text);
      if (error) problems.push(`${field}：${error.reason}`);
    };

    const template = String(bookSource.searchUrl || '');
    if (template) {
      const check = checkUnsupported(template);
      if (check) problems.push(`searchUrl：${check.reason}`);
    }
    for (const [field, rule] of Object.entries(rules.search)) push(`ruleSearch.${field}`, rule);
    for (const [field, rule] of Object.entries(rules.bookInfo)) push(`ruleBookInfo.${field}`, rule);
    for (const [field, rule] of Object.entries(rules.toc)) push(`ruleToc.${field}`, rule);
    for (const [field, rule] of Object.entries(rules.content)) push(`ruleContent.${field}`, rule);
    return [...new Set(problems)];
  }

  async function test({ ctx, q } = {}) {
    const problems = unsupportedRules();
    if (problems.length > 0) {
      return { ok: false, message: `书源使用了不支持的规则：${problems.slice(0, 3).join('；')}`, sample: null };
    }
    if (!ctx) {
      return { ok: true, message: '规则语法检查通过（未联网）', sample: null };
    }
    const keyword = String(q || bookSource.testKeyword || (lang === 'zh' ? '小说' : 'the')).trim();
    try {
      const cards = await search({ q: keyword, limit: 3, ctx });
      if (cards.length === 0) {
        return { ok: false, message: `搜索「${keyword}」没有结果，请检查 searchUrl 与 ruleSearch.bookList`, sample: null };
      }
      return {
        ok: true,
        message: `搜索「${keyword}」返回 ${cards.length} 条，首条：${cards[0].title}`,
        sample: cards[0],
      };
    } catch (error) {
      return { ok: false, message: String(error?.message || error), sample: null };
    }
  }

  return {
    meta,
    search,
    detail,
    chapter,
    explore,
    test,
    rules,
    raw: bookSource,
  };
}

/** 把工厂产物转成 CONTRACT 第 4 节的函数式书源模块（index.js 直接挂载用） */
export function toSourceModule(adapter) {
  return {
    meta: adapter.meta,
    search: adapter.search,
    detail: adapter.detail,
    chapter: adapter.chapter,
    explore: adapter.explore,
    test: adapter.test,
  };
}
