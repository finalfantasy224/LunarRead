/**
 * 中国哲学书电子化计划（ctext.org）书源适配器 —— 先秦/两汉典籍公版全文。
 *
 * 站点结构（2026-12 实测）：
 *   书目检索  https://ctext.org/searchbooks.pl?if=gb&searchu=论语   → <a href="/analects">论语</a>
 *   书籍页    https://ctext.org/analects                            → 章节目录（/analects/xue-er 等）
 *   单章正文  https://ctext.org/analects/xue-er                     → 正文在 td.ctext / div.ctext
 *   ?if=gb 取简体，页面声明 charset=utf-8。
 *
 * 反爬说明（重要）：ctext.org 会对非浏览器客户端返回 Cloudflare Turnstile 人机验证页，
 * 并在页面上明确声明不授权自动化抓取。因此本适配器：
 *   1. 识别到验证页就抛中文可读错误，绝不尝试绕过（对齐 CONTRACT §4「不得绕过登录/付费/防盗链」）；
 *   2. 检索优先走站点公开的官方 JSON 接口（api.ctext.org/searchtexts，无需授权）；
 *   3. 正文仅在用户自行配置正版订阅 key（环境变量 CTEXT_API_KEY）时走官方 gettext 接口，
 *      否则退回网页抓取，抓不到就报错 —— 不用任何“假 key”去解锁受保护的正文。
 */
import { parse } from 'node-html-parser';

const BASE = 'https://ctext.org';
const API = 'https://api.ctext.org';
const MIN_CHAPTER_CHARS = 200; // 少于此字数视为没抓到正文（验证页/导航页/结构改版）
const REQUEST_TIMEOUT_MS = 15000;
const HTML_ACCEPT = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8';
const JSON_ACCEPT = 'application/json;q=0.9,*/*;q=0.8';

export const meta = {
  id: 'ctext',
  name: '中国哲学书电子化计划',
  kind: 'builtin',
  lang: 'zh',
  capabilities: ['search', 'detail', 'chapter', 'explore'],
  // 站点正文页有 Cloudflare Turnstile 反爬，默认停用；用户在书源页手动启用后才参与聚合
  enabledByDefault: false,
  note: '先秦/两汉典籍公版全文（ctext.org）。搜索走站点官方公开接口，可用；'
    + '正文页有 Cloudflare Turnstile 反爬保护，需自备正版订阅 CTEXT_API_KEY 才能抓正文。'
    + '未配置时详情/正文会返回「本站有反爬保护，请在设置里配置 CTEXT_API_KEY 后重试」。',
};

/** 站点反爬验证页的特征（Cloudflare Turnstile + 其自定义 cbcf.pl 回调） */
const CHALLENGE_MARKERS = [
  'Checking the security of your connection',
  'challenges.cloudflare.com/turnstile',
  'cf-turnstile',
  '/cbcf.pl',
  'Attention scrapers',
];

/** 兜底书单：全部经 api.ctext.org/gettextinfo 逐个验证存在（urn = ctp:<key>） */
const EXPLORE_FALLBACK = [
  { key: 'analects', title: '論語' },
  { key: 'mengzi', title: '孟子' },
  { key: 'zhuangzi', title: '莊子' },
  { key: 'dao-de-jing', title: '道德經' },
  { key: 'mozi', title: '墨子' },
  { key: 'hanfeizi', title: '韓非子' },
  { key: 'xunzi', title: '荀子' },
  { key: 'shiji', title: '史記' },
  { key: 'liji', title: '禮記' },
  { key: 'book-of-poetry', title: '詩經' },
  { key: 'book-of-changes', title: '周易' },
  { key: 'guo-yu', title: '國語' },
  { key: 'lv-shi-chun-qiu', title: '呂氏春秋' },
  { key: 'liezi', title: '列子' },
  { key: 'gui-gu-zi', title: '鬼谷子' },
  { key: 'xiao-jing', title: '孝經' },
  { key: 'art-of-war', title: '孫子兵法' },
];

/* ------------------------------------------------------------------ 通用工具 */

function fail(message) {
  return new Error(message);
}

function isChallenge(html) {
  const text = String(html || '');
  return CHALLENGE_MARKERS.some((marker) => text.includes(marker));
}

function challengeError(label) {
  return fail(
    `本站有反爬保护（Cloudflare Turnstile），${label}被拦截，无法自动抓取。`
      + '请在设置里配置 CTEXT_API_KEY 后重试，或改用其它书源。',
  );
}

/** 把站内链接/urn 统一成 key（如 'analects'、'si-shu-zhang-ju-ji-zhu/lun-yu-ji-zhu'） */
function normalizeKey(raw) {
  let key = String(raw ?? '').trim();
  if (!key) return '';
  if (/^https?:\/\//i.test(key) || key.startsWith('//')) {
    try {
      const url = new URL(key.startsWith('//') ? `https:${key}` : key);
      if (!/(^|\.)ctext\.org$/i.test(url.hostname)) return '';
      key = url.pathname;
    } catch {
      return '';
    }
  }
  key = key.split(/[?#]/)[0].replace(/^ctp:/i, '').replace(/^\/+|\/+$/g, '');
  if (!key) return '';
  if (/\.(pl|php|html?|xml|json)$/i.test(key)) return '';
  if (!/^[\p{L}\p{N}_\-./]+$/u.test(key)) return ''; // 排除 work: / dictionary: 等带冒号的 urn
  return key;
}

function slugTitle(path) {
  const tail = String(path || '').split('/').pop() || '';
  return tail.replace(/[-_]+/g, ' ').trim();
}

/** 章节/书名去噪：折叠空白、去掉项目符号与「书名·」前缀，保留原文标题 */
function cleanTitle(raw, bookTitle = '') {
  let title = String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return '';
  title = title.replace(/^[·•‧∙>»\-–—|]+/, '').trim();
  title = title.replace(/[»›]+$/, '').trim();
  if (bookTitle) {
    const head = String(bookTitle).trim();
    if (head && title.startsWith(head)) {
      const rest = title.slice(head.length).replace(/^[·•:：\-–\s]+/, '').trim();
      if (rest) title = rest;
    }
  }
  return title;
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/gi, '&');
}

function escapeText(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 递归取文本，块级标签与 <br> 换行（ctext 正文一段一行） */
function textWithBreaks(node) {
  let out = '';
  for (const child of node?.childNodes || []) {
    if (child.nodeType === 3) {
      out += decodeEntities(child.text ?? child.rawText ?? '');
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = String(child.rawTagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
    if (tag === 'br') {
      out += '\n';
      continue;
    }
    out += textWithBreaks(child);
    if (['p', 'div', 'td', 'tr', 'li', 'blockquote', 'h1', 'h2', 'h3'].includes(tag)) out += '\n';
  }
  return out;
}

function plainLength(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, '').length;
}

function toParagraphs(rawText) {
  return String(rawText || '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeText(line)}</p>`)
    .join('');
}

function makeCard({ key, title, cover = null, summary = null, author = '' }) {
  return {
    key,
    title,
    author,
    cover,
    format: 'stream',
    size: null,
    summary,
    url: `${BASE}/${key}`,
    lang: 'zh',
  };
}

function timeoutOf(ctx) {
  return Number(ctx?.timeoutMs) || REQUEST_TIMEOUT_MS;
}

function limitOf(limit, ctx, fallback = 12) {
  const value = Number(limit) || Number(ctx?.limit) || fallback;
  return Math.max(1, Math.min(Math.trunc(value), 100));
}

/* ------------------------------------------------------------------ 抓取封装 */

function networkError(label, error) {
  const message = String(error?.message || error || '');
  if (/超时|timeout/i.test(message)) return fail(`访问 ctext.org ${label}超时，请稍后重试`);
  return fail(`无法连接 ctext.org（${label}）：${message || '网络错误'}`);
}

async function fetchPage(ctx, url, label) {
  if (typeof ctx?.fetch !== 'function') throw fail('书源上下文缺失，无法抓取网页');
  let res;
  try {
    res = await ctx.fetch(url, { timeoutMs: timeoutOf(ctx), headers: { accept: HTML_ACCEPT } });
  } catch (error) {
    throw networkError(label, error);
  }
  if (res?.status === 403) throw fail(`ctext.org 拒绝访问（403）：${label}被反爬拦截`);
  if (!res?.ok) throw fail(`ctext.org ${label}请求失败（HTTP ${res?.status ?? '未知'}）`);
  const html = String(res.text || '');
  if (!html.trim()) throw fail(`ctext.org ${label}返回了空内容`);
  if (isChallenge(html)) throw challengeError(label);
  return html;
}

async function fetchJson(ctx, url, label) {
  if (typeof ctx?.fetch !== 'function') throw fail('书源上下文缺失，无法访问接口');
  let res;
  try {
    res = await ctx.fetch(url, {
      as: 'json',
      timeoutMs: timeoutOf(ctx),
      headers: { accept: JSON_ACCEPT },
    });
  } catch (error) {
    throw networkError(label, error);
  }
  if (!res?.ok) throw fail(`ctext.org ${label}接口请求失败（HTTP ${res?.status ?? '未知'}）`);
  const data = res.json;
  if (!data || typeof data !== 'object') throw fail(`ctext.org ${label}接口返回内容无法解析`);
  return data;
}

/** 内容区：优先正文容器，避免把导航/页脚当正文 */
function contentScope(root) {
  return root?.querySelector('#content3')
    || root?.querySelector('#content')
    || root?.querySelector('body')
    || root;
}

function pageTitle(root) {
  const raw = root?.querySelector('title')?.text || '';
  return cleanTitle(
    decodeEntities(raw)
      .replace(/\s*[-–—|]\s*(中國哲學書電子化計劃|中国哲学书电子化计划|Chinese Text Project).*/i, '')
      .replace(/Chinese Text Project.*/i, ''),
  );
}

/** 主标题：正文区或 #content 的一级标题（章节页是篇名，书目页是书名） */
function mainHeading(root) {
  for (const selector of ['#content h1', '#content h2', 'h1', 'h2', '.title', '.ctexttitle']) {
    const text = cleanTitle(decodeEntities(root?.querySelector(selector)?.text || ''));
    if (text && text.length <= 40) return text;
  }
  return '';
}

/* ------------------------------------------------------------------ 检索 */

/** 官方公开检索接口：只返回 { title, urn }，无需授权，站点推荐的正规取数方式 */
async function searchViaApi(keyword, max, ctx) {
  const url = `${API}/searchtexts?title=${encodeURIComponent(keyword)}`;
  const data = await fetchJson(ctx, url, '书目检索');
  if (Array.isArray(data.books)) {
    const seen = new Set();
    const cards = [];
    for (const book of data.books) {
      const key = normalizeKey(book?.urn);
      if (!key || seen.has(key)) continue;
      const title = cleanTitle(decodeEntities(book?.title || ''));
      if (!title) continue;
      seen.add(key);
      cards.push(makeCard({ key, title }));
      if (cards.length >= max) break;
    }
    return cards;
  }
  if (data.error) return [];
  throw fail('ctext.org 书目检索接口返回结构异常');
}

/** 网页书目检索（简体标题）：searchbooks.pl?if=gb&searchu=… */
async function searchViaBooksPage(keyword, max, ctx) {
  const url = `${BASE}/searchbooks.pl?if=gb&searchu=${encodeURIComponent(keyword)}`;
  const root = parse(await fetchPage(ctx, url, '书目检索页'), { comment: false });
  const scope = contentScope(root);
  const seen = new Set();
  const cards = [];
  for (const anchor of scope.querySelectorAll('a')) {
    const key = normalizeKey(anchor.getAttribute('href'));
    if (!key || seen.has(key)) continue;
    const title = cleanTitle(decodeEntities(anchor.text || ''));
    if (!title || title.length > 40) continue;
    seen.add(key);
    cards.push(makeCard({ key, title }));
    if (cards.length >= max) break;
  }
  if (!cards.length) {
    const body = decodeEntities(scope.text || '');
    if (/没有找到|未能找到|No .*results|did not match/i.test(body)) return [];
  }
  return cards;
}

export async function search({ q, limit, ctx }) {
  const keyword = String(q ?? '').trim();
  if (!keyword) return [];
  const max = limitOf(limit, ctx);

  // 1) 官方公开接口（现在唯一稳定可达的检索路径）
  try {
    const cards = await searchViaApi(keyword, max, ctx);
    if (cards.length) return cards;
  } catch (error) {
    ctx?.log?.('warn', `检索接口不可用，回退书目页：${error?.message || error}`);
  }

  // 2) 书目页解析（站点解除反爬后生效，标题为站内简体）
  const cards = await searchViaBooksPage(keyword, max, ctx);
  return cards.slice(0, max);
}

/* ------------------------------------------------------------------ 详情 */

/** 书目页的章节链接：href 必须落在 /<bookKey>/ 之下，保持站内顺序 */
function collectChapters(scope, bookKey, bookTitle) {
  const prefix = `${bookKey}/`;
  const seen = new Set();
  const chapters = [];
  for (const anchor of scope.querySelectorAll('a')) {
    const key = normalizeKey(anchor.getAttribute('href'));
    if (!key || !key.startsWith(prefix) || key === bookKey) continue;
    if (seen.has(key)) continue;
    const raw = decodeEntities(anchor.text || anchor.getAttribute('title') || '');
    const title = cleanTitle(raw, bookTitle) || slugTitle(key);
    if (!title) continue;
    seen.add(key);
    chapters.push({ index: chapters.length, title, key });
  }
  return chapters;
}

export async function detail({ key, ctx }) {
  const bookKey = normalizeKey(key);
  if (!bookKey) throw fail('书籍标识无效，无法打开详情');

  const url = `${BASE}/${bookKey}?if=gb`;
  const html = await fetchPage(ctx, url, '书籍页');
  const root = parse(html, { comment: false });
  const scope = contentScope(root);
  const title = mainHeading(root) || pageTitle(root) || slugTitle(bookKey);

  const chapters = collectChapters(scope, bookKey, title);
  if (!chapters.length) {
    // 单页典籍（整篇就在书目页里）：页面本身带 .ctext 正文，就当成唯一一章
    const inline = pickContentNode(scope);
    if (inline && plainLength(textWithBreaks(inline)) >= MIN_CHAPTER_CHARS) {
      chapters.push({ index: 0, title, key: bookKey });
    } else {
      throw fail(`没有在 ctext.org 的《${title}》页面解析出章节列表（站点结构可能已变化）`);
    }
  }

  return {
    title,
    author: '', // ctext 书目页不标注作者，留空比瞎猜准确
    cover: null,
    summary: null,
    lang: 'zh',
    format: 'stream',
    url,
    totalChapters: chapters.length,
    chapters,
  };
}

/* ------------------------------------------------------------------ 正文 */

/** chapterKey 可能是 'analects/xue-er'、'/analects/xue-er' 或完整链接 */
function chapterPath(bookKey, chapterKey) {
  const raw = String(chapterKey ?? '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) return normalizeKey(raw);
  const path = normalizeKey(raw);
  if (!path) return '';
  if (!bookKey) return path;
  if (path === bookKey) return bookKey; // 单页典籍：正文就在书目页
  if (path.startsWith(`${bookKey}/`)) return path;
  return normalizeKey(`${bookKey}/${path}`);
}

/** 订阅用户：官方 gettext 接口返回纯段落数组 */
async function chapterViaApi(path, apiKeyValue, ctx) {
  const url = `${API}/gettext?urn=${encodeURIComponent(`ctp:${path}`)}&apikey=${encodeURIComponent(apiKeyValue)}`;
  const data = await fetchJson(ctx, url, '正文');
  if (data.error) {
    const code = String(data.error.code || '');
    if (code === 'ERR_REQUIRES_AUTHENTICATION') throw fail('ctext.org 正文接口需要有效的订阅 API key，请检查 CTEXT_API_KEY');
    throw fail(`ctext.org 正文接口返回错误：${code || '未知错误'}`);
  }
  const lines = Array.isArray(data.fulltext) ? data.fulltext : [];
  const html = toParagraphs(lines.map((line) => decodeEntities(String(line ?? ''))).join('\n'));
  return { title: cleanTitle(data.title || '') || slugTitle(path), html };
}

/** 正文容器：td.ctext / div.ctext（取文本最多的那个，避开标题区） */
function pickContentNode(scope) {
  let best = null;
  let bestLength = 0;
  for (const selector of ['td.ctext', 'div.ctext', '.ctext', 'div#content3 > p']) {
    for (const node of scope.querySelectorAll(selector)) {
      const length = plainLength(textWithBreaks(node));
      if (length > bestLength) {
        bestLength = length;
        best = node;
      }
    }
  }
  return bestLength > 0 ? best : null;
}

async function chapterViaPage(path, ctx) {
  const url = `${BASE}/${path}?if=gb`;
  const root = parse(await fetchPage(ctx, url, '章节页'), { comment: false });
  const scope = contentScope(root);
  const node = pickContentNode(scope);
  const html = node ? toParagraphs(textWithBreaks(node)) : '';
  return { title: mainHeading(root) || pageTitle(root) || slugTitle(path), html };
}

export async function chapter({ key, chapterKey, ctx }) {
  const bookKey = normalizeKey(key);
  const path = chapterPath(bookKey, chapterKey);
  if (!path) throw fail('章节标识无效，无法读取正文');

  let result = null;
  const apiKeyValue = String(process.env.CTEXT_API_KEY || '').trim();
  if (apiKeyValue) {
    try {
      result = await chapterViaApi(path, apiKeyValue, ctx);
    } catch (error) {
      ctx?.log?.('warn', `订阅接口取正文失败，改用网页：${error?.message || error}`);
    }
  }
  if (!result) result = await chapterViaPage(path, ctx);

  const length = plainLength(result.html);
  if (length < MIN_CHAPTER_CHARS) {
    throw fail(`这一章只抓到 ${length} 个字的正文（少于 ${MIN_CHAPTER_CHARS} 字），可能抓到了导航或验证页`);
  }
  return { title: result.title, html: result.html };
}

/* ------------------------------------------------------------------ 书城 */

/** 先秦两汉书单：https://ctext.org/pre-qin-and-han */
async function exploreFromPage(max, ctx) {
  const url = `${BASE}/pre-qin-and-han?if=gb`;
  const root = parse(await fetchPage(ctx, url, '书单页'), { comment: false });
  const scope = contentScope(root);
  const seen = new Set();
  const cards = [];
  for (const anchor of scope.querySelectorAll('a')) {
    const key = normalizeKey(anchor.getAttribute('href'));
    if (!key || key.includes('/') || seen.has(key)) continue; // 只要书目（单段路径），不要章节
    const title = cleanTitle(decodeEntities(anchor.text || ''));
    if (!title || title.length > 40) continue;
    seen.add(key);
    cards.push(makeCard({ key, title }));
    if (cards.length >= max) break;
  }
  return cards;
}

export async function explore({ limit, ctx }) {
  const max = limitOf(limit, ctx);
  try {
    const cards = await exploreFromPage(max, ctx);
    if (cards.length) return cards;
  } catch (error) {
    ctx?.log?.('warn', `书单页不可用，改用兜底书单：${error?.message || error}`);
  }
  return EXPLORE_FALLBACK.slice(0, max).map((item) => makeCard(item));
}
